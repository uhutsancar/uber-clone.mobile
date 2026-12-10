// `npm run stripe:webhook-secret`: asks the Stripe CLI (sandbox profile, test-mode
// key from the STRIPE_SECRET_KEY secret file) for its local-listener signing secret
// and appends STRIPE_WEBHOOK_SECRET to the ignored root .env when it is missing.
// The value is never printed; an existing line is never changed, only compared.
// Usage: node infra/scripts/stripe-webhook-secret.mjs [path/to/.env]
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";

const file = process.argv[2] ?? ".env";
const name = "STRIPE_WEBHOOK_SECRET";
const digest = (value) => createHash("sha256").update(value).digest("hex");

const text = readFileSync(file, "utf8");
const existing = text
  .split(/\r?\n/)
  .map((line) => line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)$/))
  .find((match) => match?.[1] === name)?.[2]
  ?.replace(/^'(.*)'$/, "$1")
  .replace(/^"(.*)"$/, "$1");
if (existing === "") throw new Error(`${file} has an empty ${name} line; this script never edits existing lines`);

const cli = spawnSync(
  "docker",
  ["compose", "--profile", "sandbox", "run", "--rm", "--no-deps", "stripe-cli", "listen", "--print-secret"],
  { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
);
const secret = cli.stdout?.trim() ?? "";
if (cli.status !== 0 || !/^whsec_[A-Za-z0-9]+$/.test(secret)) {
  // stderr carries the CLI's own error text (never the key: it is read from a file).
  console.error(cli.stderr?.trim().split("\n").slice(-3).join("\n") || "stripe listen --print-secret failed");
  throw new Error("The Stripe CLI did not return a webhook signing secret (is STRIPE_SECRET_KEY an sk_test_/rk_test_ key?)");
}

if (existing) {
  const same = digest(existing) === digest(secret);
  console.log(JSON.stringify({ file, added: [], [name]: same ? "matches the CLI listener" : "differs from the CLI listener (left unchanged)" }));
  process.exit(same ? 0 : 1);
}
appendFileSync(file, `${text.endsWith("\n") || text.length === 0 ? "" : "\n"}${name}='${secret}'\n`);
console.log(JSON.stringify({ file, added: [name] }));
