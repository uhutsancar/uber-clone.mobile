import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { test } from "node:test";

import { SignJWT, importJWK } from "jose";

import { ConfigError, createInternalTokenSigner, createInternalTokenVerifier } from "../src/index.ts";

function keyPair() {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  return {
    privateJwk: JSON.stringify(privateKey.export({ format: "jwk" })),
    publicJwk: JSON.stringify(publicKey.export({ format: "jwk" })),
  };
}

const USER = "0190f5d2-7b9a-7cc1-9f43-5e2d4a6b8c01";
const DRIVER = "0190f5d2-7b9a-7cc1-9f43-5e2d4a6b8c0d";

const claims = {
  audience: "driver" as const,
  scope: "user" as const,
  clerkSubject: "user_abc",
  userId: "0190f5d2-7b9a-7cc1-9f43-5e2d4a6b8c01",
  requestId: "req-12345678",
};

test("a token verifies only for its audience and signing key", async () => {
  const keys = keyPair();
  const sign = await createInternalTokenSigner(keys.privateJwk);
  const token = sign(claims);

  assert.deepEqual(await (await createInternalTokenVerifier(keys.publicJwk, "driver"))(token), claims);
  assert.equal(await (await createInternalTokenVerifier(keys.publicJwk, "identity"))(token), null);
  assert.equal(await (await createInternalTokenVerifier(keyPair().publicJwk, "driver"))(token), null);
  assert.equal(await (await createInternalTokenVerifier(keys.publicJwk, "driver"))(`${token}x`), null);
});

test("while a key is rotated, tokens of the old and the new key verify", async () => {
  const [current, next, other] = [keyPair(), keyPair(), keyPair()];
  const set = JSON.stringify({ keys: [JSON.parse(next.publicJwk), JSON.parse(current.publicJwk)] });
  const verify = await createInternalTokenVerifier(set, "driver");
  for (const signer of [current, next]) {
    assert.deepEqual(await verify((await createInternalTokenSigner(signer.privateJwk))(claims)), claims);
  }
  assert.equal(await verify((await createInternalTokenSigner(other.privateJwk))(claims)), null);
  await assert.rejects(createInternalTokenVerifier('{"keys":[]}', "driver"), ConfigError);
});

test("expired, unsigned or foreign-issuer tokens are rejected", async () => {
  const keys = keyPair();
  const verify = await createInternalTokenVerifier(keys.publicJwk, "driver");
  const key = await importJWK(JSON.parse(keys.privateJwk), "EdDSA");
  const base = { scope: "user", csub: "user_abc", uid: claims.userId, rid: "req-12345678" };

  const expired = await new SignJWT(base)
    .setProtectedHeader({ alg: "EdDSA", typ: "internal+jwt" })
    .setIssuer("api-gateway")
    .setAudience("driver")
    .setIssuedAt(Math.floor(Date.now() / 1000) - 120)
    .setExpirationTime(Math.floor(Date.now() / 1000) - 60)
    .sign(key);
  const foreign = await new SignJWT(base)
    .setProtectedHeader({ alg: "EdDSA", typ: "internal+jwt" })
    .setIssuer("someone-else")
    .setAudience("driver")
    .setIssuedAt()
    .setExpirationTime("30s")
    .sign(key);
  const unsigned = `${Buffer.from(JSON.stringify({ alg: "none", typ: "internal+jwt" })).toString("base64url")}.${Buffer.from(
    JSON.stringify({ ...base, iss: "api-gateway", aud: "driver", exp: Math.floor(Date.now() / 1000) + 30 }),
  ).toString("base64url")}.`;

  for (const token of [expired, foreign, unsigned]) assert.equal(await verify(token), null);
});

test("a service refuses to be configured with the private key", async () => {
  const keys = keyPair();
  await assert.rejects(createInternalTokenVerifier(keys.privateJwk, "driver"), ConfigError);
  await assert.rejects(createInternalTokenSigner(keys.publicJwk), ConfigError);
});

test("an unmounted optional secret file reads as unset; a required one fails", async () => {
  const { readSecret, requireSecret } = await import("../src/index.ts");
  const env = { OPTIONAL_FILE: "/run/secrets/does-not-exist" };
  assert.equal(readSecret(env, "OPTIONAL"), undefined);
  assert.throws(() => requireSecret(env, "OPTIONAL"), ConfigError);
});

test("service identities: each verifier accepts one issuer, and the driver id is signed in", async () => {
  const gateway = keyPair();
  const marketplace = keyPair();
  const signGateway = await createInternalTokenSigner(gateway.privateJwk);
  const signMarketplace = await createInternalTokenSigner(marketplace.privateJwk, "marketplace");
  const rideFromMarketplace = await createInternalTokenVerifier(marketplace.publicJwk, "ride", "marketplace");
  const rideFromGateway = await createInternalTokenVerifier(gateway.publicJwk, "ride");

  const dispatch = signMarketplace({ audience: "ride", scope: "rides:dispatch", clerkSubject: "service:marketplace", requestId: "req-12345678" });
  assert.equal((await rideFromMarketplace(dispatch))?.scope, "rides:dispatch");
  assert.equal(await rideFromGateway(dispatch), null, "a marketplace token is not a gateway token");

  const user = signGateway({ audience: "ride", scope: "user", clerkSubject: "user_abc", userId: USER, driverId: DRIVER, requestId: "req-12345678" });
  assert.equal(await rideFromMarketplace(user), null);
  assert.deepEqual(await rideFromGateway(user), {
    audience: "ride",
    scope: "user",
    clerkSubject: "user_abc",
    userId: USER,
    driverId: DRIVER,
    requestId: "req-12345678",
  });
});

test("two tokens with the same claims in the same second are distinct (single-use tickets)", async () => {
  const keys = keyPair();
  const sign = await createInternalTokenSigner(keys.privateJwk);
  const ticket = { ...claims, audience: "realtime" as const, scope: "realtime:connect" as const };
  const [first, second] = await Promise.all([sign(ticket), sign(ticket)]);
  assert.notEqual(first, second);
  const verify = await createInternalTokenVerifier(keys.publicJwk, "realtime");
  assert.deepEqual(await verify(first), ticket);
  assert.deepEqual(await verify(second), ticket);
});
