import { describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { CachedClient, DeadlineError, FileCache, PermanentLLMError, ReplayMissError, RetryingClient, extractJson, listPriceUsd } from "../src/index.ts";
import { childEnv } from "../src/claude-cli.ts";
import type { LLMClient, LLMRequest, LLMResponse } from "../src/index.ts";

class FakeLive implements LLMClient {
  readonly name = "fake";
  calls = 0;
  concurrent = 0;
  maxConcurrent = 0;
  async complete(req: LLMRequest): Promise<LLMResponse> {
    this.calls++;
    this.concurrent++;
    this.maxConcurrent = Math.max(this.maxConcurrent, this.concurrent);
    await new Promise((r) => setTimeout(r, 5));
    this.concurrent--;
    return { text: `echo:${req.prompt}`, model: req.model, backend: this.name, usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 }, costUsd: 0.001, latencyMs: 5, cached: false, cacheKey: "" };
  }
}

const req = (prompt: string): LLMRequest => ({ model: "m", system: "s", prompt, purpose: "test" });

describe("CachedClient", () => {
  it("serves repeated calls from cache and replays offline", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "llm-"));
    const live = new FakeLive();
    const c = new CachedClient(live, new FileCache(dir));
    expect((await c.complete(req("a"))).cached).toBe(false);
    expect((await c.complete(req("a"))).cached).toBe(true);
    expect(live.calls).toBe(1);
    const replay = new CachedClient(null, new FileCache(dir));
    expect((await replay.complete(req("a"))).text).toBe("echo:a");
    await expect(replay.complete(req("b"))).rejects.toBeInstanceOf(ReplayMissError);
  });

  it("never runs more than 4 live calls at once", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "llm-"));
    const live = new FakeLive();
    const c = new CachedClient(live, new FileCache(dir), { concurrency: 4 });
    await Promise.all(Array.from({ length: 20 }, (_, i) => c.complete(req(String(i)))));
    expect(live.maxConcurrent).toBeLessThanOrEqual(4);
    expect(c.stats.live).toBe(20);
  });
});

describe("extractJson", () => {
  it("handles fences and prose", () => {
    expect(extractJson('Sure:\n```json\n{"a":1}\n```')).toEqual({ a: 1 });
    expect(extractJson('{"a":{"b":2}}')).toEqual({ a: { b: 2 } });
    expect(() => extractJson("nothing")).toThrow();
  });
});

describe("RetryingClient (bounded retries, full jitter, deadline)", () => {
  const ok = (req: LLMRequest): LLMResponse => ({ text: "ok", model: req.model, backend: "t", usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }, costUsd: 0, latencyMs: 0, cached: false, cacheKey: "k" });
  const req: LLMRequest = { model: "claude-haiku-5-5", system: "s", prompt: "p", purpose: "t" };
  it("retries a transient failure and stops after the attempt budget", async () => {
    let n = 0;
    const sleeps: number[] = [];
    const flaky: LLMClient = { name: "f", complete: async (r) => (++n < 3 ? Promise.reject(new Error("exit 1")) : ok(r)) };
    const c = new RetryingClient(flaky, { attempts: 3, sleep: async (ms) => void sleeps.push(ms), random: () => 0.5 });
    expect((await c.complete(req)).text).toBe("ok");
    expect(sleeps).toEqual([500, 1000]); // full jitter: random * min(cap, base * 2^i)
    n = -10;
    await expect(new RetryingClient(flaky, { attempts: 2, sleep: async () => {} }).complete(req)).rejects.toThrow(/exit 1/);
  });
  it("never retries a replay miss and gives up at the deadline", async () => {
    let n = 0;
    const miss: LLMClient = { name: "m", complete: async () => (n++, Promise.reject(new ReplayMissError("k", "t"))) };
    await expect(new RetryingClient(miss, { sleep: async () => {} }).complete(req)).rejects.toBeInstanceOf(ReplayMissError);
    expect(n).toBe(1);
    let m = 0;
    const down: LLMClient = { name: "d", complete: async () => (m++, Promise.reject(new Error("down"))) };
    await expect(new RetryingClient(down, { attempts: 10, deadlineMs: 0, sleep: async () => {} }).complete(req)).rejects.toThrow(/down/);
    expect(m).toBe(1);
  });
  it("deadline only checked before sleeping (review 2026-12): a try still running at the deadline is cut off", async () => {
    let n = 0;
    const hung: LLMClient = { name: "h", complete: () => (n++, new Promise<LLMResponse>(() => {})) };
    const t0 = Date.now();
    await expect(new RetryingClient(hung, { attempts: 3, deadlineMs: 50 }).complete(req)).rejects.toBeInstanceOf(DeadlineError);
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(n).toBe(1);
  });
  it("a permanent error (logged out, refusal) is not retried", async () => {
    let n = 0;
    const out: LLMClient = { name: "o", complete: async () => (n++, Promise.reject(new PermanentLLMError("claude-cli error: not logged in"))) };
    await expect(new RetryingClient(out, { attempts: 3, sleep: async () => {} }).complete(req)).rejects.toThrow(/not logged in/);
    expect(n).toBe(1);
  });
});

describe("claude-cli subprocess environment", () => {
  it("passes only the allow-listed variables (no API key, no database URL, no QBO secret)", () => {
    const env = childEnv({ PATH: "/bin", HOME: "/h", ANTHROPIC_API_KEY: "sk-x", DATABASE_URL: "postgres://x", QBO_CLIENT_SECRET: "s" });
    expect(env).toEqual({ PATH: "/bin", HOME: "/h" });
  });
});

describe("list price", () => {
  it("an unknown model is an error, not a silent $0", () => {
    expect(() => listPriceUsd("claude-unknown", { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 })).toThrow(/no list price/);
  });
});
