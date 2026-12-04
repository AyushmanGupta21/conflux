import { createHash, randomBytes } from "node:crypto";
import { SignJWT, errors as joseErrors, exportJWK, generateKeyPair, importJWK, jwtVerify, type JWK } from "jose";
import { ApiError } from "../errors";

/**
 * CONFLUX access tokens (docs/plans/phase3-backend-plan.md §5, security.md #14).
 * Short-lived ES256 JWTs minted by the API after an OIDC sign-in. They carry only
 * identifiers (`sub`, `sid`, `did`); authority is re-derived from the database.
 */
export const TOKEN_ISSUER = "conflux-api";

export interface AccessClaims {
  userId: string;
  sessionId: string;
  deviceId: string;
}

export interface TokenSigner {
  sign(claims: AccessClaims): Promise<{ token: string; expiresIn: number }>;
  verify(token: string): Promise<AccessClaims>;
}

type SigningKey = Awaited<ReturnType<typeof generateKeyPair>>["privateKey"];

export async function createTokenSigner(options: {
  audience: string;
  ttlSeconds: number;
  /** ES256 private JWK (JSON). When absent a process-local key is generated (development only). */
  privateJwk?: string | undefined;
}): Promise<TokenSigner> {
  let privateKey: SigningKey;
  let publicKey: SigningKey;
  let kid: string;
  if (options.privateJwk) {
    const jwk = JSON.parse(options.privateJwk) as JWK;
    if (jwk.kty !== "EC" || jwk.crv !== "P-256" || !jwk.d) throw new Error("AUTH_SIGNING_JWK must be an EC P-256 private key");
    privateKey = (await importJWK(jwk, "ES256")) as SigningKey;
    const { d: _d, ...publicJwk } = jwk;
    publicKey = (await importJWK(publicJwk, "ES256")) as SigningKey;
    kid = jwk.kid ?? thumbprint(publicJwk);
  } else {
    const pair = await generateKeyPair("ES256", { extractable: true });
    privateKey = pair.privateKey;
    publicKey = pair.publicKey;
    kid = thumbprint(await exportJWK(pair.publicKey));
  }

  return {
    async sign(claims) {
      const token = await new SignJWT({ sid: claims.sessionId, did: claims.deviceId })
        .setProtectedHeader({ alg: "ES256", kid, typ: "at+jwt" })
        .setIssuer(TOKEN_ISSUER)
        .setAudience(options.audience)
        .setSubject(claims.userId)
        .setIssuedAt()
        .setJti(randomBytes(12).toString("base64url"))
        .setExpirationTime(`${options.ttlSeconds}s`)
        .sign(privateKey);
      return { token, expiresIn: options.ttlSeconds };
    },
    async verify(token) {
      try {
        const { payload } = await jwtVerify(token, publicKey, {
          issuer: TOKEN_ISSUER,
          audience: options.audience,
          algorithms: ["ES256"],
          typ: "at+jwt",
          clockTolerance: 5,
        });
        const sid = payload["sid"];
        const did = payload["did"];
        if (typeof payload.sub !== "string" || typeof sid !== "string" || typeof did !== "string") {
          throw new ApiError("AUTH_REQUIRED");
        }
        return { userId: payload.sub, sessionId: sid, deviceId: did };
      } catch (error) {
        if (error instanceof ApiError) throw error;
        if (error instanceof joseErrors.JWTExpired) throw new ApiError("AUTH_EXPIRED");
        throw new ApiError("AUTH_REQUIRED", "The access token is invalid.");
      }
    },
  };
}

function thumbprint(jwk: JWK): string {
  return createHash("sha256").update(JSON.stringify([jwk.crv, jwk.x, jwk.y])).digest("base64url").slice(0, 16);
}

/** Opaque 256-bit refresh token; only its hash is stored (security.md #14). */
export function newRefreshToken(): { token: string; hash: string } {
  const token = randomBytes(32).toString("base64url");
  return { token, hash: hashToken(token) };
}

export function hashToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}
