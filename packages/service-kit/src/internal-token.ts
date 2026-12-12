import { createPrivateKey, randomUUID, sign as signBytes } from "node:crypto";

import { importJWK, jwtVerify, type JWK } from "jose";
import { z } from "zod";

import { ConfigError } from "./env.ts";

/*
 * Gateway -> service authentication (docs/spec/03 §10.1). The gateway verifies
 * the Clerk session, resolves the local user with the identity service and signs
 * a short-lived EdDSA token for exactly one audience. Services hold only the
 * public key, so they cannot mint tokens, and they never trust identity headers
 * such as X-User-Id.
 */

export const INTERNAL_TOKEN_HEADER = "x-internal-token";
/**
 * A second gateway token for one named downstream call, bound to the same user:
 * the ride service passes it to routing-pricing to read that user's quote, so a
 * service never holds a signing key of its own.
 */
export const DELEGATED_TOKEN_HEADER = "x-delegated-token";

/** Issuer of user-bound tokens. Services that call other services sign with their own key and name. */
export const GATEWAY_ISSUER = "api-gateway";
const ALG = "EdDSA";
const TYPE = "internal+jwt";
const TTL_SECONDS = 30;

export type ServiceAudience = "identity" | "driver" | "ride" | "routing-pricing" | "payment" | "marketplace" | "realtime";
/**
 * user: a gateway call on behalf of a user. The others are narrow service
 * permissions (workload identity): each verifier accepts a fixed issuer.
 */
export type InternalScope =
  | "user"
  | "users:resolve"
  | "drivers:resolve"
  | "quotes:read"
  | "rides:dispatch"
  | "rides:participant"
  | "routes:matrix"
  | "location:ingest"
  | "realtime:connect";
export type TokenIssuer = typeof GATEWAY_ISSUER | "marketplace" | "realtime";

const SCOPES = [
  "user",
  "users:resolve",
  "drivers:resolve",
  "quotes:read",
  "rides:dispatch",
  "rides:participant",
  "routes:matrix",
  "location:ingest",
  "realtime:connect",
] as const;

export interface InternalClaims {
  audience: ServiceAudience;
  scope: InternalScope;
  clerkSubject: string;
  /** Local identity.users id. Absent only on the users:resolve call and service calls without a user. */
  userId?: string;
  /** Fleet driver id, resolved by the gateway for driver routes (immutable per user). */
  driverId?: string;
  requestId: string;
}

const PayloadSchema = z.object({
  scope: z.enum(SCOPES),
  csub: z.string().min(1).max(255),
  uid: z.uuid().optional(),
  did: z.uuid().optional(),
  rid: z.string().min(1).max(128),
});

function parseJwk(json: string, kind: "private" | "public"): JWK {
  let jwk: JWK;
  try {
    jwk = JSON.parse(json) as JWK;
  } catch {
    throw new ConfigError(`The internal token ${kind} key is not a JSON Web Key`);
  }
  if (jwk.kty !== "OKP" || jwk.crv !== "Ed25519") {
    throw new ConfigError(`The internal token ${kind} key must be an Ed25519 JWK`);
  }
  if (kind === "public" && "d" in jwk) {
    throw new ConfigError("A service must receive the public internal token key, never the private one");
  }
  if (kind === "private" && !jwk.d) throw new ConfigError("The internal token private key has no private part");
  return jwk;
}

const HEADER = Buffer.from(JSON.stringify({ alg: ALG, typ: TYPE })).toString("base64url");

/**
 * Signs with node:crypto directly: Ed25519 signing is a few microseconds of synchronous work, while the
 * WebCrypto path (jose SignJWT) pays an async crypto job and promise chain per token. The gateway signs
 * one token per request, so this sat on its hot path. Verification stays on jose.
 */
export async function createInternalTokenSigner(privateJwkJson: string, issuer: TokenIssuer = GATEWAY_ISSUER) {
  const key = createPrivateKey({ key: parseJwk(privateJwkJson, "private") as Record<string, string>, format: "jwk" });
  return (claims: InternalClaims): string => {
    const iat = Math.floor(Date.now() / 1000);
    const payload = Buffer.from(
      JSON.stringify({
        scope: claims.scope,
        csub: claims.clerkSubject,
        uid: claims.userId,
        did: claims.driverId,
        rid: claims.requestId,
        iss: issuer,
        aud: claims.audience,
        // EdDSA signatures are deterministic: without a unique id, two tokens with the same claims in one
        // second would be identical (a single-use realtime ticket would then look reused).
        jti: randomUUID(),
        iat,
        exp: iat + TTL_SECONDS,
      }),
    ).toString("base64url");
    const input = `${HEADER}.${payload}`;
    return `${input}.${signBytes(null, Buffer.from(input), key).toString("base64url")}`;
  };
}

/** Verifies tokens of one issuer (its public key) for this service's audience. */
export async function createInternalTokenVerifier(publicJwkJson: string, audience: ServiceAudience, issuer: TokenIssuer = GATEWAY_ISSUER) {
  const key = await importJWK(parseJwk(publicJwkJson, "public"), ALG);
  return async (token: string): Promise<InternalClaims | null> => {
    try {
      const { payload } = await jwtVerify(token, key, {
        issuer,
        audience,
        algorithms: [ALG],
        typ: TYPE,
        maxTokenAge: `${TTL_SECONDS + 5}s`,
        clockTolerance: 5,
      });
      const claims = PayloadSchema.safeParse(payload);
      if (!claims.success) return null;
      return {
        audience,
        scope: claims.data.scope,
        clerkSubject: claims.data.csub,
        userId: claims.data.uid,
        // Present only on driver-bound tokens.
        ...(claims.data.did ? { driverId: claims.data.did } : {}),
        requestId: claims.data.rid,
      };
    } catch {
      return null;
    }
  };
}

export type InternalTokenSigner = Awaited<ReturnType<typeof createInternalTokenSigner>>;
export type InternalTokenVerifier = Awaited<ReturnType<typeof createInternalTokenVerifier>>;
