import { ROOT_CONTEXT, SpanKind, SpanStatusCode, context, metrics, propagation, trace, type Context, type Link } from "@opentelemetry/api";

/*
 * W3C trace context over Kafka headers: producers inject `traceparent`,
 * consumers continue the trace (inbox: one span per event, child of the
 * producer) or link to it (stream batches: one span, links to up to MAX_LINKS
 * messages). No-ops when no OpenTelemetry SDK is registered.
 */
const tracer = trace.getTracer("@uber-clone/kafka");
const meter = metrics.getMeter("@uber-clone/kafka");
const consumed = meter.createCounter("messaging.consumer.messages", { description: "Consumed messages by group, topic and outcome" });
const retries = meter.createCounter("messaging.consumer.retries", { description: "Failed attempts by group and topic" });
const processDuration = meter.createHistogram("messaging.process.duration", { unit: "ms", description: "Time to apply one event or batch" });
const published = meter.createCounter("outbox.events.published", { description: "Outbox relay sends by schema and outcome" });
const MAX_LINKS = 32;

type Headers = Record<string, string | Buffer | (string | Buffer)[] | undefined> | undefined;

/** The active trace context as Kafka headers (empty when nothing is traced). */
export function traceHeaders(parent: Context = context.active()): Record<string, string> {
  const carrier: Record<string, string> = {};
  propagation.inject(parent, carrier);
  return carrier;
}

export function contextFromHeaders(headers: Headers): Context {
  const carrier: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers ?? {})) {
    const first = Array.isArray(value) ? value[0] : value;
    if (first !== undefined) carrier[name] = first.toString();
  }
  return propagation.extract(ROOT_CONTEXT, carrier);
}

export function contextFromTraceparent(traceparent: unknown): Context {
  return typeof traceparent === "string" ? propagation.extract(ROOT_CONTEXT, { traceparent }) : ROOT_CONTEXT;
}

async function inSpan<T>(name: string, kind: SpanKind, parent: Context, attributes: Record<string, string | number>, links: Link[], work: () => Promise<T>): Promise<T> {
  return tracer.startActiveSpan(name, { kind, attributes, links }, parent, async (span) => {
    try {
      return await work();
    } catch (error) {
      span.recordException(error as Error);
      span.setStatus({ code: SpanStatusCode.ERROR });
      throw error;
    } finally {
      span.end();
    }
  });
}

/** One consumed event: continues the producer's trace; every DB/HTTP/outbox call inside is a child. */
export async function consumeEvent<T>(group: string, topic: string, headers: Headers, work: () => Promise<T>): Promise<T> {
  const started = performance.now();
  return inSpan(`process ${topic}`, SpanKind.CONSUMER, contextFromHeaders(headers), { "messaging.system": "kafka", "messaging.destination.name": topic, "messaging.consumer.group.name": group }, [], work).finally(() =>
    processDuration.record(performance.now() - started, { group, topic }),
  );
}

/** One stream batch: a new root span linked to (a bounded sample of) the producers' traces. */
export async function consumeBatch<T>(group: string, topic: string, headers: Headers[], work: () => Promise<T>): Promise<T> {
  const started = performance.now();
  const links: Link[] = [];
  for (const entry of headers.slice(0, MAX_LINKS)) {
    const spanContext = trace.getSpanContext(contextFromHeaders(entry));
    if (spanContext) links.push({ context: spanContext });
  }
  return inSpan(`process ${topic}`, SpanKind.CONSUMER, ROOT_CONTEXT, { "messaging.system": "kafka", "messaging.destination.name": topic, "messaging.consumer.group.name": group, "messaging.batch.message_count": headers.length }, links, work).finally(() =>
    processDuration.record(performance.now() - started, { group, topic }),
  );
}

/** A relay send: child of the request that wrote the outbox row (async continuation). */
export async function publishEvent<T>(topic: string, traceparent: unknown, work: (headers: Record<string, string>) => Promise<T>): Promise<T> {
  return inSpan(`publish ${topic}`, SpanKind.PRODUCER, contextFromTraceparent(traceparent), { "messaging.system": "kafka", "messaging.destination.name": topic }, [], () => work(traceHeaders()));
}

export const countConsumed = (group: string, topic: string, outcome: string, count = 1) => consumed.add(count, { group, topic, outcome });
export const countRetry = (group: string, topic: string) => retries.add(1, { group, topic });
export const countPublished = (schema: string, outcome: "ok" | "retry" | "poison") => published.add(1, { schema, outcome });
