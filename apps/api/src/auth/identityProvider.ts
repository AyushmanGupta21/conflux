import * as client from "openid-client";
import { ApiError } from "../errors";

/**
 * The external identity provider (Keycloak locally, WorkOS in production) is used only
 * to prove who the user is at sign-in (plan §5). Everything after that is a CONFLUX
 * session. This is plain OIDC + PKCE, so swapping providers is configuration only.
 */
export interface VerifiedIdentity {
  issuer: string;
  subject: string;
  email: string | null;
  emailVerified: boolean;
  name: string | null;
}

export interface PublicAuthConfig {
  issuer: string;
  authorization_endpoint: string;
  end_session_endpoint: string | null;
  client_id: string;
  redirect_uri: string;
  scopes: string;
  code_challenge_method: "S256";
}

export interface IdentityProvider {
  publicConfig(): Promise<PublicAuthConfig>;
  /** Exchanges an authorization code (PKCE) and validates the id_token (iss, aud, exp, nonce). */
  exchangeCode(input: { code: string; codeVerifier: string; nonce: string; iss?: string | undefined }): Promise<VerifiedIdentity>;
}

export function createOidcProvider(options: {
  issuer: string;
  clientId: string;
  clientSecret?: string | undefined;
  redirectUri: string;
  scopes: string;
  /** Plain-http issuers are allowed only outside production (local Keycloak). */
  allowInsecure: boolean;
}): IdentityProvider {
  let configPromise: Promise<client.Configuration> | null = null;

  const configuration = (): Promise<client.Configuration> => {
    if (!configPromise) {
      const execute = options.allowInsecure ? [client.allowInsecureRequests] : [];
      const auth = options.clientSecret ? client.ClientSecretPost(options.clientSecret) : client.None();
      configPromise = client
        .discovery(new URL(options.issuer), options.clientId, undefined, auth, { execute })
        .catch((error: unknown) => {
          configPromise = null; // retry discovery on the next request
          throw error;
        });
    }
    return configPromise;
  };

  return {
    async publicConfig() {
      let config: client.Configuration;
      try {
        config = await configuration();
      } catch {
        throw new ApiError("SERVER_UNAVAILABLE", "The identity provider is unavailable.");
      }
      const meta = config.serverMetadata();
      if (!meta.authorization_endpoint) throw new ApiError("SERVER_UNAVAILABLE", "The identity provider is misconfigured.");
      if (!meta.code_challenge_methods_supported?.includes("S256")) {
        throw new ApiError("SERVER_UNAVAILABLE", "The identity provider does not support PKCE S256.");
      }
      return {
        issuer: meta.issuer,
        authorization_endpoint: meta.authorization_endpoint,
        end_session_endpoint: meta.end_session_endpoint ?? null,
        client_id: options.clientId,
        redirect_uri: options.redirectUri,
        scopes: options.scopes,
        code_challenge_method: "S256",
      };
    },

    async exchangeCode(input) {
      let config: client.Configuration;
      try {
        config = await configuration();
      } catch {
        throw new ApiError("SERVER_UNAVAILABLE", "The identity provider is unavailable.");
      }
      // Rebuild the callback URL the provider redirected to. `state` is checked by the
      // desktop (which created it); the server checks PKCE, nonce and the id_token.
      const callback = new URL(options.redirectUri);
      callback.searchParams.set("code", input.code);
      if (input.iss) callback.searchParams.set("iss", input.iss);
      try {
        const tokens = await client.authorizationCodeGrant(config, callback, {
          pkceCodeVerifier: input.codeVerifier,
          expectedNonce: input.nonce,
          idTokenExpected: true,
        });
        const claims = tokens.claims();
        if (!claims?.sub) throw new Error("id_token missing sub");
        return {
          issuer: claims.iss,
          subject: claims.sub,
          email: typeof claims["email"] === "string" ? claims["email"] : null,
          emailVerified: claims["email_verified"] === true,
          name: typeof claims["name"] === "string" ? claims["name"] : typeof claims["preferred_username"] === "string" ? claims["preferred_username"] : null,
        };
      } catch {
        // Invalid/expired/replayed code, wrong verifier or nonce, bad id_token — all the same to the client.
        throw new ApiError("AUTH_REQUIRED", "Sign-in could not be completed. Try again.");
      }
    },
  };
}
