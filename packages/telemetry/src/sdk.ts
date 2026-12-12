import { context, logs, metrics, propagation, trace, type Span } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { CompositePropagator, W3CBaggagePropagator, W3CTraceContextPropagator } from "@opentelemetry/core";
import { OTLPLogExporter } from "@opentelemetry/exporter-logs-otlp-http";
import { OTLPMetricExporter } from "@opentelemetry/exporter-metrics-otlp-http";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { registerInstrumentations } from "@opentelemetry/instrumentation";
import { HttpInstrumentation } from "@opentelemetry/instrumentation-http";
import { IORedisInstrumentation } from "@opentelemetry/instrumentation-ioredis";
import { PgInstrumentation } from "@opentelemetry/instrumentation-pg";
import { PinoInstrumentation } from "@opentelemetry/instrumentation-pino";
import { RuntimeNodeInstrumentation } from "@opentelemetry/instrumentation-runtime-node";
import { UndiciInstrumentation } from "@opentelemetry/instrumentation-undici";
import { resourceFromAttributes } from "@opentelemetry/resources";
import { BatchLogRecordProcessor, LoggerProvider } from "@opentelemetry/sdk-logs";
import { AggregationType, InstrumentType, MeterProvider, PeriodicExportingMetricReader } from "@opentelemetry/sdk-metrics";
import { BatchSpanProcessor, ParentBasedSampler, TraceIdRatioBasedSampler, TracerProvider } from "@opentelemetry/sdk-trace";

/** Seconds; covers 1 ms internal hops up to the 15 s request timeout. */
const LATENCY_BUCKETS = [0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.075, 0.1, 0.15, 0.25, 0.5, 0.75, 1, 2.5, 5, 10, 15];
const PROBES = /^\/(healthz|readyz)(\?|$)/;
export const SHUTDOWN = Symbol.for("uber-clone.telemetry.shutdown");

/**
 * Query strings can carry coordinates (nearby search) or provider keys, and the
 * client address is personal data: none of them go into spans (docs/spec/06 §15).
 */
function redact(span: Span) {
  span.setAttribute("url.query", "[redacted]");
  span.setAttribute("client.address", "[redacted]");
}
function redactOutgoing(span: Span, request: { origin: string; path: string }) {
  span.setAttribute("url.full", `${request.origin}${request.path.split("?")[0]}`);
  span.setAttribute("url.query", "[redacted]");
}

/**
 * OpenTelemetry for one Node service or worker: W3C trace context, traces,
 * metrics and JSON logs (pino) over OTLP/HTTP to the collector. Off unless
 * OTEL_EXPORTER_OTLP_ENDPOINT is set (tests, local scripts). Telemetry never
 * fails a request: exporters drop data when the collector is down.
 */
export function startTelemetry(env: Record<string, string | undefined> = process.env) {
  const endpoint = env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim().replace(/\/$/, "");
  if (!endpoint) return false;
  const resource = resourceFromAttributes({
    "service.name": env.OTEL_SERVICE_NAME?.trim() || "unknown-service",
    "service.version": env.SERVICE_VERSION?.trim() || "dev",
    "deployment.environment.name": env.DEPLOYMENT_ENVIRONMENT?.trim() || "local",
    "cloud.region": env.REGION?.trim() || "local",
  });
  const ratio = Math.min(1, Math.max(0, Number(env.OTEL_TRACES_SAMPLER_ARG ?? "1") || 0));

  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
  propagation.setGlobalPropagator(new CompositePropagator({ propagators: [new W3CTraceContextPropagator(), new W3CBaggagePropagator()] }));

  const tracerProvider = new TracerProvider({
    resource,
    // Root traces sampled by ratio; a sampled upstream (traceparent) is always followed.
    sampler: new ParentBasedSampler({ root: new TraceIdRatioBasedSampler(ratio) }),
    spanProcessors: [new BatchSpanProcessor({ exporter: new OTLPTraceExporter({ url: `${endpoint}/v1/traces` }), maxQueueSize: 4_096, maxExportBatchSize: 512 })],
  });
  trace.setGlobalTracerProvider(tracerProvider);

  const meterProvider = new MeterProvider({
    resource,
    readers: [new PeriodicExportingMetricReader({ exporter: new OTLPMetricExporter({ url: `${endpoint}/v1/metrics` }), exportIntervalMillis: 10_000 })],
    views: [
      {
        instrumentType: InstrumentType.HISTOGRAM,
        instrumentName: "http.*.request.duration",
        aggregation: { type: AggregationType.EXPLICIT_BUCKET_HISTOGRAM, options: { boundaries: LATENCY_BUCKETS } },
      },
    ],
  });
  metrics.setGlobalMeterProvider(meterProvider);

  const loggerProvider = new LoggerProvider({ resource, processors: [new BatchLogRecordProcessor({ exporter: new OTLPLogExporter({ url: `${endpoint}/v1/logs` }) })] });
  logs.setGlobalLoggerProvider(loggerProvider);

  registerInstrumentations({
    instrumentations: [
      new HttpInstrumentation({
        ignoreIncomingRequestHook: (request) => PROBES.test(request.url ?? ""),
        requestHook: (span, request) => {
          if ("headers" in request && !("setHeader" in request)) redact(span);
        },
      }),
      new UndiciInstrumentation({ requestHook: redactOutgoing }),
      // Only inside a traced operation: no spans for relay polling or pool health queries.
      new PgInstrumentation({ requireParentSpan: true, enhancedDatabaseReporting: false }),
      // The command name only: arguments carry coordinates and ids.
      new IORedisInstrumentation({ requireParentSpan: true, dbStatementSerializer: (command) => command }),
      new PinoInstrumentation(),
      new RuntimeNodeInstrumentation({ monitoringPrecision: 5_000 }),
    ],
  });

  (globalThis as Record<symbol, unknown>)[SHUTDOWN] = async () => {
    await Promise.allSettled([tracerProvider.shutdown(), meterProvider.shutdown(), loggerProvider.shutdown()]);
  };
  return true;
}
