import { describe, expect, test } from "bun:test";

import { signetOwnerOf } from "lib/signet/owner";

/**
 * Signet sends on behalf of the signed-in person: the access token's subject
 * (their Gatekeeper user id) and their email, read from userinfo when the
 * token carries none
 */
describe("signetOwnerOf", () => {
  const request = new Request("https://api.mantle.test/graphql", {
    headers: { authorization: "Bearer token-abc" },
  });

  test("uses the observer's id, email and name", async () => {
    expect(
      await signetOwnerOf(
        { id: "user-1", email: "owner@example.com", name: "Owner" },
        request,
        null,
      ),
    ).toEqual({ id: "user-1", email: "owner@example.com", name: "Owner" });
  });

  test("reads the email from userinfo with the caller's own token", async () => {
    const tokens: string[] = [];
    const owner = await signetOwnerOf({ id: "user-1" }, request, async (t) => {
      tokens.push(t);
      return { sub: "user-1", email: "owner@example.com", name: "Owner" };
    });

    expect(tokens).toEqual(["token-abc"]);
    expect(owner).toEqual({
      id: "user-1",
      email: "owner@example.com",
      name: "Owner",
    });
  });

  test("ignores userinfo for another subject", async () => {
    await expect(
      signetOwnerOf({ id: "user-1" }, request, async () => ({
        sub: "user-2",
        email: "someone@example.com",
      })),
    ).rejects.toMatchObject({ extensions: { code: "OWNER_NO_EMAIL" } });
  });

  test("refuses API keys and trusted services", async () => {
    for (const observer of [
      { id: "api_key:1", apiKeyId: "1", email: "x@example.com" },
      { id: "service:internal", email: "service@internal" },
      null,
    ])
      await expect(signetOwnerOf(observer, request, null)).rejects.toMatchObject(
        { extensions: { code: "FORBIDDEN" } },
      );
  });
});
