import { verifyToken } from "@clerk/backend";
import { ConfigError, readSecret, type Env } from "@uber-clone/service-kit";

export interface ClerkAuthConfig {
  /** PEM public key of the instance (networkless verification). */
  jwtKey?: string;
  /** Alternative: the SDK fetches and caches the JWKS (key rotation) from the Backend API. */
  secretKey?: string;
  /** Frontend API URL of the instance; tokens of any other instance are rejected. */
  issuer: string;
  authorizedParties?: string[];
}

export type ClerkVerification =
  | { ok: true; subject: string; secondFactor: boolean }
  | { ok: false; unavailable: boolean };
export type ClerkVerifier = (token: string) => Promise<ClerkVerification>;

/** null when no Clerk key is configured: callers fail closed with 503. */
export function loadClerkAuthConfig(env: Env): ClerkAuthConfig | null {
  // A PEM may arrive on one line with escaped newlines (env files, secrets stores).
  const jwtKey = readSecret(env, "CLERK_JWT_KEY")?.replaceAll("\\n", "\n");
  const secretKey = readSecret(env, "CLERK_SECRET_KEY");
  if (!jwtKey && !secretKey) return null;
  const issuer = env.CLERK_ISSUER?.trim();
  if (!issuer?.startsWith("https://")) {
    throw new ConfigError("CLERK_ISSUER must be the https Frontend API URL of the Clerk instance");
  }
  const parties = env.CLERK_AUTHORIZED_PARTIES?.split(",").map((party) => party.trim()).filter(Boolean);
  return { jwtKey, secretKey, issuer, authorizedParties: parties?.length ? parties : undefined };
}

// Key material could not be obtained or the server is misconfigured: not the caller's fault.
const UNAVAILABLE = new Set([
  "jwk-remote-failed-to-load",
  "jwk-remote-invalid",
  "jwk-remote-missing",
  "jwk-failed-to-resolve",
  "jwk-local-missing",
  "secret-key-invalid",
]);

/** Clerk's `fva` claim: minutes since the first and second factor were verified, -1 when never. */
function secondFactorVerified(claim: unknown): boolean {
  return Array.isArray(claim) && typeof claim[1] === "number" && claim[1] >= 0;
}

/**
 * Official Clerk SDK verification: RS256 signature, exp/nbf/iat with 5 s skew,
 * issuer and, when configured, authorized parties. The token is never decoded
 * without verification and no identity is taken from the request body.
 */
export function createClerkVerifier(config: ClerkAuthConfig): ClerkVerifier {
  return async (token) => {
    if (token.length > 8192) return { ok: false, unavailable: false };
    let payload: { sub?: unknown; fva?: unknown };
    try {
      // Throws a TokenVerificationError (with a `reason`) on any failure, including a non-session token category.
      payload = (await verifyToken(token, {
        jwtKey: config.jwtKey,
        secretKey: config.secretKey,
        issuer: config.issuer,
        authorizedParties: config.authorizedParties,
        clockSkewInMs: 5_000,
      })) as { sub?: unknown; fva?: unknown };
    } catch (error) {
      const reason = (error as { reason?: unknown }).reason;
      if (typeof reason !== "string") throw error;
      return { ok: false, unavailable: UNAVAILABLE.has(reason) };
    }
    const subject = payload.sub;
    return typeof subject === "string" && subject.length > 0 && subject.length <= 255
      ? { ok: true, subject, secondFactor: secondFactorVerified(payload.fva) }
      : { ok: false, unavailable: false };
  };
}
