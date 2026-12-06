import { appendFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { context, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { resourceFromAttributes } from "@opentelemetry/resources";
import type { ReadableSpan, SpanExporter } from "@opentelemetry/sdk-trace-base";
import { BasicTracerProvider, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-base";

/** One JSON object per finished span (trace id, parent, name, timing, attributes, status): grep- and jq-friendly. */
export class JsonlSpanExporter implements SpanExporter {
  constructor(private readonly file: string) {
    mkdirSync(path.dirname(file), { recursive: true });
  }
  export(spans: ReadableSpan[], done: (r: { code: number }) => void): void {
    for (const s of spans) {
      const ctx = s.spanContext();
      const ns = (t: [number, number]) => t[0] * 1e9 + t[1];
      appendFileSync(this.file, JSON.stringify({
        traceId: ctx.traceId, spanId: ctx.spanId, parentSpanId: s.parentSpanContext?.spanId ?? null, name: s.name, kind: s.kind,
        startUnixNano: ns(s.startTime), durationMs: Math.round((ns(s.endTime) - ns(s.startTime)) / 1e4) / 100,
        attributes: s.attributes, status: s.status, events: s.events.map((e) => ({ name: e.name, attributes: e.attributes })),
        resource: s.resource.attributes,
      }) + "\n");
    }
    done({ code: 0 });
  }
  async shutdown(): Promise<void> {}
}

/** Register a global tracer provider writing to `file` (IPA_TRACE_FILE). Returns a flush/shutdown function. */
export function startTracing(file: string, service = "invoice-posting-agent"): () => Promise<void> {
  const cm = new AsyncLocalStorageContextManager();
  cm.enable();
  context.setGlobalContextManager(cm);
  const provider = new BasicTracerProvider({ resource: resourceFromAttributes({ "service.name": service }), spanProcessors: [new SimpleSpanProcessor(new JsonlSpanExporter(file))] });
  trace.setGlobalTracerProvider(provider);
  return async () => {
    await provider.shutdown();
    trace.disable();
    context.disable();
  };
}

/** Run `fn` inside a span (no-op without a provider). */
export async function inSpan<T>(name: string, attributes: Record<string, string | number | boolean>, fn: () => Promise<T>): Promise<T> {
  return trace.getTracer("ipa.posting").startActiveSpan(name, { attributes }, async (span) => {
    try {
      return await fn();
    } catch (e) {
      span.recordException(e as Error);
      span.setStatus({ code: 2, message: (e as Error).message.slice(0, 200) });
      throw e;
    } finally {
      span.end();
    }
  });
}
