import { describe, expect, test } from "bun:test";

import {
  createFormMessageReader,
  createFormSubmissionReader,
} from "lib/keystone/formSubmissions";

const respond =
  (status: number, body: unknown = {}, seen: Request[] = []) =>
  async (input: RequestInfo | URL, init?: RequestInit) => {
    seen.push(new Request(input, init));
    return new Response(JSON.stringify(body), { status });
  };

describe("reading a Keystone form submission", () => {
  test("asks for the workspace's submission with the service key, keeping only the sender's details", async () => {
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

  test("reads only the message with part=message, ignoring any sender details", async () => {
    const seen: Request[] = [];
    const read = createFormMessageReader({
      baseUrl: "http://keystone.test",
      serviceKey: "key-1",
      fetchImpl: respond(
        200,
        {
          submissionId: "sub-1",
          siteName: "Ada's Bakery",
          formName: "contact",
          submittedAt: "2026-12-16T12:00:00.000Z",
          message: "Hi",
          // never expected from Keystone in this mode, and never passed on
          contact: { email: "ada@example.com" },
        },
        seen,
      ) as typeof fetch,
    });

    const result = await read("org-1", "sub-1");

    expect(seen[0]?.url).toBe(
      "http://keystone.test/internal/organizations/org-1/form-submissions/sub-1?part=message",
    );
    expect(seen[0]?.headers.get("authorization")).toBe("Bearer key-1");
    expect(result).toEqual({
      status: "found",
      message: {
        siteName: "Ada's Bakery",
        formName: "contact",
        submittedAt: "2026-12-16T12:00:00.000Z",
        message: "Hi",
      },
    });
    expect(JSON.stringify(result)).not.toContain("ada@example.com");
  });

  test("the message read is gone on a 404 and throws on anything else", async () => {
    const reader = (status: number) =>
      createFormMessageReader({
        baseUrl: "http://keystone.test",
        serviceKey: "key-1",
        fetchImpl: respond(status) as typeof fetch,
      });

    expect(await reader(404)("org-1", "sub-1")).toEqual({ status: "gone" });
    await expect(reader(503)("org-1", "sub-1")).rejects.toThrow();
  });
});
