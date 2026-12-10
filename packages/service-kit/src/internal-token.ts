import { SignJWT, importJWK, jwtVerify, type JWK } from "jose";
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

const ISSUER = "api-gateway";
const ALG = "EdDSA";
const TYPE = "internal+jwt";
const TTL_SECONDS = 30;

export type ServiceAudience = "identity" | "driver" | "ride" | "routing-pricing" | "payment";
export type InternalScope = "user" | "users:resolve" | "quotes:read";

export interface InternalClaims {
  audience: ServiceAudience;
  scope: InternalScope;
  clerkSubject: string;
  /** Local identity.users id. Absent only on the users:resolve call. */
  userId?: string;
  requestId: string;
}

const PayloadSchema = z.object({
  scope: z.enum(["user", "users:resolve", "quotes:read"]),
  csub: z.string().min(1).max(255),
  uid: z.uuid().optional(),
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

export async function createInternalTokenSigner(privateJwkJson: string) {
  const key = await importJWK(parseJwk(privateJwkJson, "private"), ALG);
  return (claims: InternalClaims): Promise<string> =>
    new SignJWT({ scope: claims.scope, csub: claims.clerkSubject, uid: claims.userId, rid: claims.requestId })
      .setProtectedHeader({ alg: ALG, typ: TYPE })
      .setIssuer(ISSUER)
      .setAudience(claims.audience)
      .setIssuedAt()
      .setExpirationTime(`${TTL_SECONDS}s`)
      .sign(key);
}

export async function createInternalTokenVerifier(publicJwkJson: string, audience: ServiceAudience) {
  const key = await importJWK(parseJwk(publicJwkJson, "public"), ALG);
  return async (token: string): Promise<InternalClaims | null> => {
    try {
      const { payload } = await jwtVerify(token, key, {
        issuer: ISSUER,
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
        requestId: claims.data.rid,
      };
    } catch {
      return null;
    }
  };
}

export type InternalTokenSigner = Awaited<ReturnType<typeof createInternalTokenSigner>>;
export type InternalTokenVerifier = Awaited<ReturnType<typeof createInternalTokenVerifier>>;
