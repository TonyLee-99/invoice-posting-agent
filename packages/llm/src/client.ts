import path from "node:path";
import { fileURLToPath } from "node:url";
import { appendFileSync, mkdirSync } from "node:fs";
import type { LLMClient, LLMRequest, LLMResponse } from "./types.ts";
import { PermanentLLMError, ReplayMissError } from "./types.ts";
import { FileCache, cacheKey } from "./cache.ts";
import { ClaudeCliClient } from "./claude-cli.ts";
import { AnthropicClient } from "./anthropic.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(here, "../../..");
export const DEFAULT_CACHE_DIR = path.join(REPO_ROOT, "cache", "replay", "llm");

/** Limits concurrent live calls (at most 4 concurrent `claude -p`). */
class Semaphore {
  private active = 0;
  private readonly waiters: (() => void)[] = [];
  constructor(private readonly max: number) {}
  async run<T>(fn: () => Promise<T>): Promise<T> {
    while (this.active >= this.max) await new Promise<void>((r) => this.waiters.push(r));
    this.active++;
    try {
      return await fn();
    } finally {
      this.active--;
      this.waiters.shift()?.();
    }
  }
}

export interface CallStats {
  live: number;
  cached: number;
  costUsd: number;
}

/** Cache-first wrapper. With no live backend it is the deterministic replay backend. */
export class CachedClient implements LLMClient {
  readonly name: string;
  readonly stats: CallStats = { live: 0, cached: 0, costUsd: 0 };
  private readonly sem: Semaphore;

  constructor(
    private readonly live: LLMClient | null,
    private readonly cache: FileCache,
    private readonly opts: { concurrency?: number; callLog?: string } = {},
  ) {
    this.name = live ? `cached(${live.name})` : "replay";
    this.sem = new Semaphore(opts.concurrency ?? 4);
  }

  async complete(req: LLMRequest): Promise<LLMResponse> {
    const key = cacheKey(req);
    const hit = this.cache.get(key);
    if (hit) {
      this.stats.cached++;
      return { ...hit, cached: true };
    }
    if (!this.live) throw new ReplayMissError(key, req.purpose);
    const live = this.live;
    const resp = await this.sem.run(() => live.complete(req));
    this.cache.put(key, resp, req);
    this.stats.live++;
    this.stats.costUsd += resp.costUsd;
    if (this.opts.callLog) {
      mkdirSync(path.dirname(this.opts.callLog), { recursive: true });
      appendFileSync(this.opts.callLog, JSON.stringify({ ts: new Date().toISOString(), purpose: req.purpose, model: req.model, backend: resp.backend, costUsd: resp.costUsd, latencyMs: resp.latencyMs, usage: resp.usage }) + "\n");
    }
    return resp;
  }
}

export interface RetryOptions {
  /** Total tries per request, including the first. */
  attempts?: number;
  /** Give up once this much time has passed since the first try, even with tries left. */
  deadlineMs?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  now?: () => number;
}

/**
 * Bounded retries with full-jitter exponential backoff and a total deadline that also cuts off a running try. Each try
 * is bounded by the backend's own timeout (claude-cli kills the subprocess). Replay misses and permanent errors
 * (logged out, refusal, unparseable output) are never retried.
 */
export class RetryingClient implements LLMClient {
  readonly name: string;
  retries = 0;
  constructor(private readonly inner: LLMClient, private readonly o: RetryOptions = {}) {
    this.name = inner.name;
  }

  async complete(req: LLMRequest): Promise<LLMResponse> {
    const attempts = this.o.attempts ?? 3;
    const deadline = Date.now() + (this.o.deadlineMs ?? 300_000);
    const sleep = this.o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    const random = this.o.random ?? Math.random;
    const now = this.o.now ?? Date.now;
    for (let i = 1; ; i++) {
      try {
        return await withDeadline(this.inner.complete(req), deadline - now(), this.o.deadlineMs ?? 300_000);
      } catch (e) {
        if (e instanceof ReplayMissError || e instanceof PermanentLLMError || e instanceof DeadlineError || i >= attempts) throw e;
        const cap = Math.min(this.o.maxDelayMs ?? 10_000, (this.o.baseDelayMs ?? 1_000) * 2 ** (i - 1));
        const delay = Math.round(random() * cap);
        if (now() + delay >= deadline) throw e;
        this.retries++;
        await sleep(delay);
      }
    }
  }
}

export class DeadlineError extends Error {}

/** The total deadline holds end to end: a try still running when it passes is abandoned (its backend timeout kills it). */
function withDeadline<T>(p: Promise<T>, leftMs: number, totalMs: number): Promise<T> {
  if (leftMs <= 0) return p; // only the first try of a zero deadline; retries are never started past it
  let t: NodeJS.Timeout;
  return Promise.race([p, new Promise<never>((_, rej) => (t = setTimeout(() => rej(new DeadlineError(`LLM deadline of ${totalMs} ms passed`)), leftMs)))]).finally(() => clearTimeout(t));
}

export type BackendName = "replay" | "claude-cli" | "anthropic" | "auto";

/**
 * replay: cache only, a miss is an error (CI). claude-cli: subscription subprocess. anthropic: only with a key.
 * auto: anthropic if ANTHROPIC_API_KEY is set, else claude-cli.
 */
export function createClient(backend: BackendName, opts: { cacheDir?: string; callLog?: string; concurrency?: number } = {}): CachedClient {
  const cache = new FileCache(opts.cacheDir ?? DEFAULT_CACHE_DIR);
  let live: LLMClient | null = null;
  // "auto" only picks the API backend when explicitly allowed, so a key present for another purpose is never spent by accident.
  if (backend === "anthropic" || (backend === "auto" && process.env.ANTHROPIC_API_KEY && process.env.IPA_ALLOW_ANTHROPIC === "1")) {
    if (!process.env.ANTHROPIC_API_KEY) throw new Error("anthropic backend requires ANTHROPIC_API_KEY");
    live = new AnthropicClient();
  } else if (backend === "claude-cli" || backend === "auto") {
    live = new ClaudeCliClient();
  }
  if (live) live = new RetryingClient(live);
  return new CachedClient(live, cache, { concurrency: Math.min(opts.concurrency ?? 4, 4), ...(opts.callLog ? { callLog: opts.callLog } : {}) });
}
