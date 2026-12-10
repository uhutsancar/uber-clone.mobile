// Adds the Faz 3-4 local-development secrets that are missing from the ignored
// root .env, without printing any value:
//   - INTERNAL_TOKEN_PRIVATE_JWK / INTERNAL_TOKEN_PUBLIC_JWK (Ed25519, gateway -> services)
//   - IDENTITY_DATABASE_URL / DRIVER_DATABASE_URL / RIDE_DATABASE_URL / PRICING_DATABASE_URL /
//     PAYMENT_DATABASE_URL
//     (own login per service, random password,
//     same host and database as DATABASE_URL); then run `npm run db:logins`
// Only generated secret values are written: no comments or empty placeholders
// (names live in .env.example). Existing lines are never changed or removed. Usage: node infra/scripts/dev-secrets.mjs [path/to/.env]
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";

const file = process.argv[2] ?? ".env";
const text = readFileSync(file, "utf8");
const values = new Map(
  text
    .split(/\r?\n/)
    .map((line) => line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)$/))
    .filter(Boolean)
    .map(([, name, value]) => [name, value.replace(/^'(.*)'$/, "$1").replace(/^"(.*)"$/, "$1")]),
);
const missing = (name) => !values.get(name);
const lines = [];
const add = (name, value) => {
  lines.push(`${name}='${value}'`);
  values.set(name, value);
};

if (missing("INTERNAL_TOKEN_PRIVATE_JWK") !== missing("INTERNAL_TOKEN_PUBLIC_JWK")) {
  throw new Error("Only one internal token key is set; remove it or add its pair");
}
if (missing("INTERNAL_TOKEN_PRIVATE_JWK")) {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  add("INTERNAL_TOKEN_PRIVATE_JWK", JSON.stringify(privateKey.export({ format: "jwk" })));
  add("INTERNAL_TOKEN_PUBLIC_JWK", JSON.stringify(publicKey.export({ format: "jwk" })));
}

for (const [name, login] of [
  ["IDENTITY_DATABASE_URL", "uber_identity_svc"],
  ["DRIVER_DATABASE_URL", "uber_driver_svc"],
  ["RIDE_DATABASE_URL", "uber_rides_svc"],
  ["PRICING_DATABASE_URL", "uber_pricing_svc"],
  ["PAYMENT_DATABASE_URL", "uber_payments_svc"],
]) {
  if (!missing(name)) continue;
  if (missing("DATABASE_URL")) throw new Error("DATABASE_URL must be set first");
  const url = new URL(values.get("DATABASE_URL"));
  url.username = login;
  url.password = randomBytes(24).toString("hex");
  add(name, url.toString());
}

if (lines.length > 0) {
  appendFileSync(file, `${text.endsWith("\n") ? "" : "\n"}${lines.join("\n")}\n`);
}
console.log(JSON.stringify({ file, added: lines.map((line) => line.split("=")[0]) }));
