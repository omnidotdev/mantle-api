import { describe, expect, test } from "bun:test";

import { createFormSubmissionReader } from "lib/keystone/formSubmissions";

const respond =
  (status: number, body: unknown = {}, seen: Request[] = []) =>
  async (input: RequestInfo | URL, init?: RequestInit) => {
    seen.push(new Request(input, init));
    return new Response(JSON.stringify(body), { status });
  };

describe("reading a Keystone form submission", () => {
  test("asks for the workspace's submission with the service key", async () => {
    const seen: Request[] = [];
    const read = createFormSubmissionReader({
      baseUrl: "http://keystone.test",
      serviceKey: "key-1",
      fetchImpl: respond(
        200,
        {
          submissionId: "sub-1",
          siteId: "site-1",
          siteName: "Ada's Bakery",
          formName: "contact",
          submittedAt: "2026-12-16T12:00:00.000Z",
          contact: { email: "ada@example.com", message: "Hi", extra: "x" },
        },
        seen,
      ) as typeof fetch,
    });

    const result = await read("org-1", "sub-1");

    expect(seen[0]?.url).toBe(
      "http://keystone.test/internal/organizations/org-1/form-submissions/sub-1",
    );
    expect(seen[0]?.headers.get("authorization")).toBe("Bearer key-1");
    expect(result).toEqual({
      status: "found",
      submission: {
        submissionId: "sub-1",
        siteId: "site-1",
        siteName: "Ada's Bakery",
        formName: "contact",
        submittedAt: "2026-12-16T12:00:00.000Z",
        contact: {
          email: "ada@example.com",
          name: undefined,
          phone: undefined,
          company: undefined,
          message: "Hi",
        },
      },
    });
  });

  test("reads a 404 as gone and throws on anything else", async () => {
    const reader = (status: number) =>
      createFormSubmissionReader({
        baseUrl: "http://keystone.test",
        serviceKey: "key-1",
        fetchImpl: respond(status) as typeof fetch,
      });

    expect(await reader(404)("org-1", "sub-1")).toEqual({ status: "gone" });
    await expect(reader(503)("org-1", "sub-1")).rejects.toThrow("503");
    await expect(
      createFormSubmissionReader({ serviceKey: "" })("org-1", "sub-1"),
    ).rejects.toThrow("not set");
  });
});
