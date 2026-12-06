import { appendFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import type { Link } from "@opentelemetry/api";
import { context, propagation, trace } from "@opentelemetry/api";
import { W3CTraceContextPropagator } from "@opentelemetry/core";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { resourceFromAttributes } from "@opentelemetry/resources";
import type { ReadableSpan, SpanExporter } from "@opentelemetry/sdk-trace-base";
import { BasicTracerProvider, BatchSpanProcessor } from "@opentelemetry/sdk-trace-base";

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
        attributes: s.attributes, status: s.status, events: s.events.map((e) => ({ name: e.name, attributes: e.attributes })), links: s.links.map((l) => ({ traceId: l.context.traceId, spanId: l.context.spanId })),
        resource: s.resource.attributes,
      }) + "\n");
    }
    done({ code: 0 });
  }
  async shutdown(): Promise<void> {}
}

/**
 * Register a global tracer provider writing to `file` (IPA_TRACE_FILE); every process (API, worker, reconciler) calls
 * this at start. Spans are batched off the request path; the returned function flushes and shuts down.
 */
export function startTracing(file: string, service = "invoice-posting-agent"): () => Promise<void> {
  const cm = new AsyncLocalStorageContextManager();
  cm.enable();
  context.setGlobalContextManager(cm);
  const provider = new BasicTracerProvider({ resource: resourceFromAttributes({ "service.name": service }), spanProcessors: [new BatchSpanProcessor(new JsonlSpanExporter(file), { scheduledDelayMillis: 1000 })] });
  trace.setGlobalTracerProvider(provider);
  propagation.setGlobalPropagator(new W3CTraceContextPropagator());
  return async () => {
    await provider.shutdown();
    trace.disable();
    propagation.disable();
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

/** W3C traceparent of the active span (null without tracing), to store with work another process picks up. */
export function currentTraceparent(): string | null {
  const carrier: Record<string, string> = {};
  propagation.inject(context.active(), carrier);
  return carrier.traceparent ?? null;
}

/** Span links back to a stored traceparent. */
export function linkFrom(traceparent: string | null | undefined): Link[] {
  if (!traceparent) return [];
  const ctx = trace.getSpanContext(propagation.extract(context.active(), { traceparent }));
  return ctx ? [{ context: ctx }] : [];
}
