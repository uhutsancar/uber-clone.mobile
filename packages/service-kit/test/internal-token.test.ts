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
  const token = await sign(claims);

  assert.deepEqual(await (await createInternalTokenVerifier(keys.publicJwk, "driver"))(token), claims);
  assert.equal(await (await createInternalTokenVerifier(keys.publicJwk, "identity"))(token), null);
  assert.equal(await (await createInternalTokenVerifier(keyPair().publicJwk, "driver"))(token), null);
  assert.equal(await (await createInternalTokenVerifier(keys.publicJwk, "driver"))(`${token}x`), null);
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
