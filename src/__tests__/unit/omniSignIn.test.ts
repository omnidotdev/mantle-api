import { beforeEach, describe, expect, test } from "bun:test";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { http, HttpResponse } from "msw";

import { omniSignInOf } from "lib/partners/omniSignIn";
import { EMAIL_PROVEN_CLAIM } from "lib/partners/partnerEmail";
import { mswServer } from "test/setup/mswServer";

const ISSUER = "https://id.example.com";

/** A stand-in identity provider: its keys, and the token it answers with */
describe("Omni sign-in token exchange", () => {
  let idToken: string;
  let form: URLSearchParams;
  let sign: (claims: object, audience?: string, iss?: string) => Promise<string>;

  beforeEach(async () => {
    const { publicKey, privateKey } = await generateKeyPair("EdDSA");
    const jwk = { ...(await exportJWK(publicKey)), kid: "k", alg: "EdDSA" };
    mswServer.use(
      http.get(`${ISSUER}/jwks`, () => HttpResponse.json({ keys: [jwk] })),
      http.post(`${ISSUER}/oauth2/token`, async ({ request }) => {
        form = new URLSearchParams(await request.text());
        return form.get("code") === "good"
          ? HttpResponse.json({ id_token: idToken })
          : HttpResponse.json({ error: "invalid_grant" }, { status: 400 });
      }),
    );
    sign = (claims, audience = "client", iss = ISSUER) =>
      new SignJWT({ nonce: "n", email: "Ann@Example.com", ...claims })
        .setProtectedHeader({ alg: "EdDSA", kid: "k" })
        .setIssuer(iss)
        .setAudience(audience)
        .setIssuedAt()
        .setExpirationTime("5m")
        .sign(privateKey);
  });

  const identify = (code = "good") =>
    omniSignInOf({ clientId: "client", jwksUrl: `${ISSUER}/jwks` })!.identify({
      code,
      verifier: "v",
      nonce: "n",
      redirectUri: "https://partners.example.com/callback",
    });

  test("returns a proven email, with the verifier sent", async () => {
    idToken = await sign({ [EMAIL_PROVEN_CLAIM]: true });
    expect(await identify()).toEqual({ email: "ann@example.com" });
    expect(form.get("code_verifier")).toBe("v");
  });

  test("never trusts an email that isn't proven", async () => {
    idToken = await sign({ email_verified: true });
    expect(await identify()).toEqual({ email: null });
  });

  test("refuses another app's, issuer's or request's token", async () => {
    const proven = { [EMAIL_PROVEN_CLAIM]: true };
    for (const [token, why] of [
      [await sign(proven, "another-client"), "aud"],
      [await sign(proven, "client", "https://evil.example"), "iss"],
      [await sign({ ...proven, nonce: "other" }), "nonce"],
    ] as const) {
      idToken = token;
      await expect(identify()).rejects.toThrow(why);
    }
    await expect(identify("bad")).rejects.toThrow("400");
  });

  test("is off without a client", () => {
    expect(omniSignInOf({ clientId: "", jwksUrl: `${ISSUER}/jwks` })).toBeNull();
  });
});
