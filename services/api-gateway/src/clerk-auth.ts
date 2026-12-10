import { verifyToken } from "@clerk/backend";

export interface ClerkAuthConfig {
  /** PEM public key of the instance (networkless verification). */
  jwtKey?: string;
  /** Alternative: the SDK fetches and caches the JWKS (key rotation) from the Backend API. */
  secretKey?: string;
  /** Frontend API URL of the instance; tokens of any other instance are rejected. */
  issuer: string;
  authorizedParties?: string[];
}

export type ClerkVerification = { ok: true; subject: string } | { ok: false; unavailable: boolean };
export type ClerkVerifier = (token: string) => Promise<ClerkVerification>;

// Key material could not be obtained or the server is misconfigured: not the caller's fault.
const UNAVAILABLE = new Set([
  "jwk-remote-failed-to-load",
  "jwk-remote-invalid",
  "jwk-remote-missing",
  "jwk-failed-to-resolve",
  "jwk-local-missing",
  "secret-key-invalid",
]);

/**
 * Official Clerk SDK verification: RS256 signature, exp/nbf/iat with 5 s skew,
 * issuer and, when configured, authorized parties. The token is never decoded
 * without verification and no identity is taken from the request body.
 */
export function createClerkVerifier(config: ClerkAuthConfig): ClerkVerifier {
  return async (token) => {
    if (token.length > 8192) return { ok: false, unavailable: false };
    let payload: { sub?: unknown };
    try {
      // Resolves to the verified payload and throws a TokenVerificationError
      // (with a `reason`) on any failure, including a non-session token category.
      payload = (await verifyToken(token, {
        jwtKey: config.jwtKey,
        secretKey: config.secretKey,
        issuer: config.issuer,
        authorizedParties: config.authorizedParties,
        clockSkewInMs: 5_000,
      })) as { sub?: unknown };
    } catch (error) {
      const reason = (error as { reason?: unknown }).reason;
      if (typeof reason !== "string") throw error;
      return { ok: false, unavailable: UNAVAILABLE.has(reason) };
    }
    const subject = payload.sub;
    return typeof subject === "string" && subject.length > 0 && subject.length <= 255
      ? { ok: true, subject }
      : { ok: false, unavailable: false };
  };
}
