/**
 * Signing a partner in to their dashboard with their Omni account: the
 * authorization code flow with PKCE. The dashboard keeps the request's secrets
 * in an httpOnly cookie, trades the code on the server, and only ever learns
 * which email address the person has proven to be theirs
 */

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

import { createRemoteJWKSet, jwtVerify } from "jose";

import {
  AUTH_ISSUER,
  AUTH_JWKS_URL,
  PARTNER_SIGN_IN_CLIENT_ID,
} from "lib/config/env.config";
import { EMAIL_PROVEN_CLAIM, comparableEmail } from "./partnerEmail";

/** Long enough to create an account on the way */
export const LOGIN_MINUTES = 30;
const TIMEOUT_MS = 10_000;
const LOGIN = /^([\w-]{43})\.([\w-]{43})\.([\w-]{43})$/;

export interface OmniIdentity {
  /** Null until the person has proven it is theirs */
  email: string | null;
}

export interface OmniSignIn {
  clientId: string;
  issuer: string;
  /** Trade a code for who signed in; throws when the answer cannot be trusted */
  identify: (input: {
    code: string;
    verifier: string;
    nonce: string;
    redirectUri: string;
  }) => Promise<OmniIdentity>;
}

const token = () => randomBytes(32).toString("base64url");
const s256 = (value: string) =>
  createHash("sha256").update(value).digest("base64url");
const callbackOf = (host: string) => `https://${host}/callback`;

/** Start a sign-in: where to send the person, and what their browser keeps */
export const startOmniSignIn = (
  { clientId, issuer }: OmniSignIn,
  host: string,
): { url: string; cookie: string } => {
  const [state, nonce, verifier] = [token(), token(), token()];
  const query = new URLSearchParams({
    client_id: clientId,
    response_type: "code",
    redirect_uri: callbackOf(host),
    state,
    nonce,
    code_challenge: s256(verifier),
    code_challenge_method: "S256",
  });

  return {
    url: `${issuer}/partner/sign-in?${query}`,
    cookie: `${state}.${nonce}.${verifier}`,
  };
};

/**
 * Finish a sign-in, or null when the answer does not belong to the request
 * this browser started
 */
export const finishOmniSignIn = async (
  omni: OmniSignIn,
  host: string,
  params: URLSearchParams,
  cookie: string | null,
): Promise<OmniIdentity | null> => {
  const [, state, nonce, verifier] = LOGIN.exec(cookie ?? "") ?? [];
  const code = params.get("code");
  if (!state || !nonce || !verifier || !code || code.length > 1024) return null;

  const given = Buffer.from(s256(params.get("state") ?? ""));
  if (!timingSafeEqual(given, Buffer.from(s256(state)))) return null;
  // RFC 9207: the answer names who gave it
  const iss = params.get("iss");
  if (iss !== null && iss !== omni.issuer) return null;

  return omni.identify({
    code,
    verifier,
    nonce,
    redirectUri: callbackOf(host),
  });
};

/** Sign-in with the configured identity provider, or null when it is off */
export const omniSignInOf = ({
  clientId = PARTNER_SIGN_IN_CLIENT_ID,
  jwksUrl = AUTH_JWKS_URL,
  issuer = AUTH_ISSUER,
}: {
  clientId?: string;
  jwksUrl?: string;
  issuer?: string;
} = {}): OmniSignIn | null => {
  if (!clientId || !jwksUrl) return null;

  const base = (issuer ?? new URL(jwksUrl).origin).replace(/\/$/, "");
  const keys = createRemoteJWKSet(new URL(jwksUrl));

  return {
    clientId,
    issuer: base,
    identify: async ({ code, verifier, nonce, redirectUri }) => {
      const res = await fetch(`${base}/oauth2/token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          client_id: clientId,
          code,
          code_verifier: verifier,
          redirect_uri: redirectUri,
        }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (!res.ok) throw new Error(`Token exchange answered ${res.status}`);

      const { id_token: idToken } = (await res.json()) as {
        id_token?: unknown;
      };
      if (typeof idToken !== "string") throw new Error("No ID token returned");
      const { payload } = await jwtVerify(idToken, keys, {
        issuer: base,
        audience: clientId,
      });
      if (payload.nonce !== nonce) throw new Error("ID token nonce mismatch");

      return {
        email:
          payload[EMAIL_PROVEN_CLAIM] === true
            ? comparableEmail(payload.email)
            : null,
      };
    },
  };
};
