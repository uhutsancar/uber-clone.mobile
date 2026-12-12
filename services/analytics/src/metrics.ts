import { metrics } from "@opentelemetry/api";

/**
 * Low-cardinality instruments only (docs/spec/06 §15): topic, result, group,
 * region and category. Cells, drivers and rides are never labels. Without a
 * registered SDK (tests) the OpenTelemetry API is a no-op.
 */
export function createAnalyticsMetrics() {
  const meter = metrics.getMeter("analytics");
  const events = meter.createCounter("analytics.events", { description: "Consumed events by topic and result" });
  const windows = meter.createCounter("analytics.windows", { description: "Window closes by result" });
  const windowDuration = meter.createHistogram("analytics.window.duration", { unit: "ms", description: "Time to aggregate and publish one window" });

  const state = {
    lastWindowEnd: 0,
    healthy: 0,
    lag: new Map<string, number>(),
    regions: new Map<string, { demand: number; supply: number; maxMultiplier: number; surgingCells: number }>(),
  };
  meter
    .createObservableGauge("analytics.window.delay", { unit: "s", description: "Seconds since the end of the last closed window" })
    .addCallback((result) => {
      if (state.lastWindowEnd > 0) result.observe((Date.now() - state.lastWindowEnd) / 1000);
    });
  meter.createObservableGauge("analytics.healthy", { description: "1 while aggregates are fresh and consumer lag is bounded" }).addCallback((result) => result.observe(state.healthy));
  meter.createObservableGauge("analytics.consumer.lag", { description: "Unprocessed messages per consumer group" }).addCallback((result) => {
    for (const [group, lag] of state.lag) result.observe(lag, { group });
  });
  meter.createObservableGauge("analytics.region.demand", { description: "Distinct searching rides in the last window" }).addCallback((result) => {
    for (const [key, value] of state.regions) result.observe(value.demand, labels(key));
  });
  meter.createObservableGauge("analytics.region.supply", { description: "Distinct matchable drivers in the last window" }).addCallback((result) => {
    for (const [key, value] of state.regions) result.observe(value.supply, labels(key));
  });
  meter.createObservableGauge("analytics.surge.max_multiplier", { description: "Highest published multiplier" }).addCallback((result) => {
    for (const [key, value] of state.regions) result.observe(value.maxMultiplier, labels(key));
  });
  meter.createObservableGauge("analytics.surge.cells", { description: "Cells with a multiplier above 1" }).addCallback((result) => {
    for (const [key, value] of state.regions) result.observe(value.surgingCells, labels(key));
  });

  return {
    event: (topic: string, result: string) => events.add(1, { topic, result }),
    window: (result: "closed" | "skipped" | "blocked_lag" | "locked", count = 1) => windows.add(count, { result }),
    windowTook: (ms: number) => windowDuration.record(ms),
    published(windowEnd: number, regions: typeof state.regions) {
      state.lastWindowEnd = windowEnd;
      state.regions = regions;
    },
    health(healthy: boolean, lag: Map<string, number>) {
      state.healthy = healthy ? 1 : 0;
      state.lag = lag;
    },
  };
}

const labels = (key: string) => {
  const [region, category] = key.split("|");
  return { region: region ?? "", category: category ?? "" };
};

export type AnalyticsMetrics = ReturnType<typeof createAnalyticsMetrics>;
