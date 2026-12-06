import { SpanKind, SpanStatusCode, trace } from "@opentelemetry/api";
import type { LLMClient, LLMRequest, LLMResponse } from "./types.ts";

/**
 * Wraps an LLM client in OpenTelemetry spans named and attributed per the GenAI semantic conventions
 * (gen_ai.operation.name, gen_ai.provider.name, gen_ai.request.model, gen_ai.usage.*). Cache hits are spans too,
 * marked ipa.cached = true, so a trace shows every model call the code made, replayed or live.
 * With no tracer provider registered the spans are no-ops.
 */
export class TracingClient implements LLMClient {
  readonly name: string;
  constructor(private readonly inner: LLMClient, private readonly tracerName = "ipa.llm") {
    this.name = inner.name;
  }

  async complete(req: LLMRequest): Promise<LLMResponse> {
    const tracer = trace.getTracer(this.tracerName);
    return tracer.startActiveSpan(`chat ${req.model}`, { kind: SpanKind.CLIENT, attributes: { "gen_ai.operation.name": "chat", "gen_ai.provider.name": "anthropic", "gen_ai.request.model": req.model, "ipa.purpose": req.purpose } }, async (span) => {
      try {
        const r = await this.inner.complete(req);
        span.setAttributes({
          "gen_ai.response.model": r.model, "gen_ai.usage.input_tokens": r.usage.inputTokens, "gen_ai.usage.output_tokens": r.usage.outputTokens,
          "ipa.backend": r.backend, "ipa.cached": r.cached, "ipa.cost_usd": r.costUsd, "ipa.latency_ms": r.latencyMs, "ipa.cache_key": r.cacheKey,
        });
        return r;
      } catch (e) {
        span.recordException(e as Error);
        span.setStatus({ code: SpanStatusCode.ERROR, message: (e as Error).message.slice(0, 200) });
        span.setAttribute("error.type", (e as Error).name);
        throw e;
      } finally {
        span.end();
      }
    });
  }
}
