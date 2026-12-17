import assert from "node:assert/strict";
import { createSign, generateKeyPairSync } from "node:crypto";
import { test } from "node:test";

import { createClerkVerifier } from "../src/index.ts";

const ISSUER = "https://clerk.unit.test";
const instanceKey = generateKeyPairSync("rsa", { modulusLength: 2048 });
const otherKey = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwtKey = instanceKey.publicKey.export({ type: "spki", format: "pem" }).toString();

const b64 = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");

// Clerk marks session tokens with this header category; verifyToken requires it.
const SESSION_CATEGORY = "cl_B7d4PD111AAA";

function token(
  claims: Record<string, unknown>,
  { key = instanceKey.privateKey, alg = "RS256", cat = SESSION_CATEGORY as string | undefined } = {},
) {
  const now = Math.floor(Date.now() / 1000);
  const body = `${b64({ alg, typ: "JWT", kid: "ins_test", cat })}.${b64({ iss: ISSUER, sub: "user_1", iat: now, nbf: now, exp: now + 60, ...claims })}`;
  if (alg === "none") return `${body}.`;
  return `${body}.${createSign("RSA-SHA256").update(body).sign(key).toString("base64url")}`;
}

const verify = createClerkVerifier({ jwtKey, issuer: ISSUER, authorizedParties: ["exp://app"] });

test("a valid session token yields its subject; an azp allow-list also requires a listed azp", async () => {
  const anyParty = createClerkVerifier({ jwtKey, issuer: ISSUER });
  assert.deepEqual(await anyParty(token({})), { ok: true, subject: "user_1", secondFactor: false });
  assert.deepEqual(await verify(token({ azp: "exp://app" })), { ok: true, subject: "user_1", secondFactor: false });
  assert.deepEqual(await verify(token({})), { ok: false, unavailable: false });
});

test("forged, foreign, expired, unsigned, non-session or wrong-party tokens are rejected as 401", async () => {
  const now = Math.floor(Date.now() / 1000);
  const rejected = [
    token({}, { key: otherKey.privateKey }),
    token({ iss: "https://other-instance.test" }),
    token({ exp: now - 30, iat: now - 90, nbf: now - 90 }),
    token({ nbf: now + 120 }),
    token({}, { alg: "none" }),
    token({ azp: "https://evil.example" }),
    token({ sub: "" }),
    token({}, { cat: undefined }),
    token({}, { cat: "cl_B7d4PD333AAA" }),
    "not-a-jwt",
  ];
  for (const candidate of rejected) assert.deepEqual(await verify(candidate), { ok: false, unavailable: false });
});

test("the second factor is read from the fva claim of the verified token", async () => {
  const anyParty = createClerkVerifier({ jwtKey, issuer: ISSUER });
  for (const [fva, expected] of [[[0, 3], true], [[0, -1], false], ["0,3", false], [undefined, false]] as const) {
    assert.deepEqual(await anyParty(token({ fva })), { ok: true, subject: "user_1", secondFactor: expected });
  }
});
