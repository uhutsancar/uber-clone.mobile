// Preloaded with `node --import @uber-clone/telemetry/register <service>/src/main.ts`, before
// any instrumented module (pg, ioredis, pino, http) is imported. The synchronous loader hook
// lets the instrumentations patch ES-module imports too.
import { register } from "import-in-the-middle/register-hooks.mjs";

import { startTelemetry } from "./sdk.ts";

if (process.env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim()) {
  register({ include: ["pg", "pg-pool", "ioredis", "pino", "undici"] });
  startTelemetry();
}
