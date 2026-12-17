// `npm run core:up`: builds and starts the core services on the owner's machine.
// Some secrets are optional locally and each service turns its feature off
// without them (identity: Clerk webhook answers 503; gateway: verifies with
// CLERK_JWT_KEY; routing-pricing: quotes answer 503). Compose still needs every
// secret's variable to exist, so a missing optional one is passed as empty to
// the compose process only: .env is never written, no value printed.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

const OPTIONAL = ["CLERK_WEBHOOK_SIGNING_SECRET", "CLERK_SECRET_KEY", "GOOGLE_ROUTES_API_KEY"];

const defined = new Set(
  readFileSync(".env", "utf8")
    .split(/\r?\n/)
    .map((line) => line.match(/^\s*([A-Z0-9_]+)\s*=\s*\S/)?.[1])
    .filter(Boolean),
);
const env = { ...process.env };
const off = OPTIONAL.filter((name) => !defined.has(name) && !process.env[name]);
for (const name of off) env[name] = "";
if (off.length > 0) console.log(`Optional secrets not set (features off): ${off.join(", ")}`);

const compose = (...args) => spawnSync("docker", ["compose", "--profile", "core", ...args], { stdio: "inherit", env }).status ?? 1;

let status = compose("up", "-d", "--build", "ride", "payment", "marketplace", "analytics", "admin");
if (status === 0) status = compose("up", "-d", "--build", "--wait", "api-gateway", "identity", "driver", "routing-pricing", "realtime");
process.exit(status);
