// Adds the Faz 3-4 local-development secrets that are missing from the ignored
// root .env, without printing any value:
//   - INTERNAL_TOKEN_PRIVATE_JWK / INTERNAL_TOKEN_PUBLIC_JWK (Ed25519, gateway -> services)
//   - MARKETPLACE_SERVICE_* and REALTIME_SERVICE_* JWK pairs (Ed25519 service identities)
//   - IDENTITY_DATABASE_URL / DRIVER_DATABASE_URL / RIDE_DATABASE_URL / PRICING_DATABASE_URL /
//     PAYMENT_DATABASE_URL / LOCATION_DATABASE_URL / DISPATCH_DATABASE_URL
//     (own login per service, random password,
//     same host and database as DATABASE_URL); then run `npm run db:logins`
//   - GRAFANA_ADMIN_PASSWORD (Faz 6B ops profile)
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

for (const prefix of ["INTERNAL_TOKEN", "MARKETPLACE_SERVICE", "REALTIME_SERVICE"]) {
  const [privateName, publicName] = [`${prefix}_PRIVATE_JWK`, `${prefix}_PUBLIC_JWK`];
  if (missing(privateName) !== missing(publicName)) {
    throw new Error(`Only one ${prefix} key is set; remove it or add its pair`);
  }
  if (!missing(privateName)) continue;
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  add(privateName, JSON.stringify(privateKey.export({ format: "jwk" })));
  add(publicName, JSON.stringify(publicKey.export({ format: "jwk" })));
}

for (const [name, login] of [
  ["IDENTITY_DATABASE_URL", "uber_identity_svc"],
  ["DRIVER_DATABASE_URL", "uber_driver_svc"],
  ["RIDE_DATABASE_URL", "uber_rides_svc"],
  ["PRICING_DATABASE_URL", "uber_pricing_svc"],
  ["PAYMENT_DATABASE_URL", "uber_payments_svc"],
  ["LOCATION_DATABASE_URL", "uber_location_svc"],
  ["DISPATCH_DATABASE_URL", "uber_dispatch_svc"],
]) {
  if (!missing(name)) continue;
  if (missing("DATABASE_URL")) throw new Error("DATABASE_URL must be set first");
  const url = new URL(values.get("DATABASE_URL"));
  url.username = login;
  url.password = randomBytes(24).toString("hex");
  add(name, url.toString());
}

// Grafana admin login of the ops profile (user "admin").
if (missing("GRAFANA_ADMIN_PASSWORD")) add("GRAFANA_ADMIN_PASSWORD", randomBytes(18).toString("base64url"));

if (lines.length > 0) {
  appendFileSync(file, `${text.endsWith("\n") ? "" : "\n"}${lines.join("\n")}\n`);
}
console.log(JSON.stringify({ file, added: lines.map((line) => line.split("=")[0]) }));
