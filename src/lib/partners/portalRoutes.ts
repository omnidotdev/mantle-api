/**
 * Partner dashboards on each company's own address, e.g.
 * partners.example.com. A request whose host is a dashboard's is answered
 * here in full, so the API is never reachable on those addresses, and every
 * other request passes through untouched. Which hosts serve which program is
 * set by the operator (PARTNER_PORTALS), never by a workspace, so nobody can
 * claim an address that isn't theirs
 */

import { createHash, timingSafeEqual } from "node:crypto";

import { sql } from "drizzle-orm";
import { Elysia } from "elysia";

import {
  PARTNER_PORTALS,
  PARTNER_PORTALS_SOURCE_KEY,
} from "lib/config/env.config";
import { dbPool } from "lib/db/db";
import describeError from "lib/logging/describeError";
import { requestCodeChange } from "./codeRequests";
import { brandName } from "./emails";
import { buildGuide, guidePageLink, loadGuideFacts } from "./guide";
import { guidePdf } from "./guidePdf";
import {
  LOGIN_MINUTES,
  finishOmniSignIn,
  omniSignInOf,
  startOmniSignIn,
} from "./omniSignIn";
import {
  SESSION_DAYS,
  loadPortal,
  requestSignInCode,
  sessionPartner,
  signInWithCode,
  signInWithProvenEmail,
  signOutPartner,
} from "./portal";
import {
  COPY_SCRIPT,
  codePage,
  dashboardPage,
  messagePage,
  noPartnerPage,
  omniSignInPage,
  signInPage,
} from "./portalPages";
import { PartnerLedgerError } from "./store";

import type { OmniIdentity, OmniSignIn } from "./omniSignIn";
import type { PortalBrand } from "./portalPages";

const COOKIE = "__Host-partner";
/** Holds an Omni sign-in's secrets while the person is away signing in */
const LOGIN_COOKIE = "__Host-partner-login";
const SIGN_IN_FAILED = "Signing in didn't work. Try again.";
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
/** Largest form a dashboard takes */
const MAX_BODY = 4096;

/** `host=programId` pairs; anything malformed is skipped */
export const parsePortals = (value: string | undefined): Map<string, string> =>
  new Map(
    (value ?? "").split(",").flatMap((pair) => {
      const [host, id] = pair.split("=").map((s) => s.trim().toLowerCase());
      return host && id && UUID.test(id) ? [[host, id] as const] : [];
    }),
  );

/** The address of a program's dashboard, or null when it has none */
export const portalUrlOf = (
  programId: string,
  portals = parsePortals(PARTNER_PORTALS),
): string | null => {
  for (const [host, id] of portals)
    if (id === programId) return `https://${host}`;
  return null;
};

const sha256 = (value: string) => createHash("sha256").update(value).digest();

const HEADERS = {
  "Cache-Control": "no-store",
  "Content-Security-Policy": `default-src 'none'; style-src 'unsafe-inline'; img-src data:; script-src 'sha256-${sha256(COPY_SCRIPT).toString("base64")}'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'`,
  "Referrer-Policy": "same-origin",
  "Strict-Transport-Security": "max-age=31536000",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "X-Robots-Tag": "noindex",
};

const html = (body: string, status = 200, headers = {}) =>
  new Response(body, {
    status,
    headers: {
      ...HEADERS,
      "Content-Type": "text/html; charset=utf-8",
      ...headers,
    },
  });

const redirect = (to: string, headers = {}) =>
  new Response(null, {
    status: 303,
    headers: { ...HEADERS, Location: to, ...headers },
  });

const cookie = (value: string, maxAge: number, name = COOKIE) => ({
  "Set-Cookie": `${name}=${value}; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Lax`,
});

const cookieOf = (request: Request, name: string) =>
  request.headers
    .get("cookie")
    ?.split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${name}=`))
    ?.slice(name.length + 1) || null;

const loadBrand = async (
  db: typeof dbPool,
  programId: string,
): Promise<PortalBrand | null> => {
  const [row] = (
    await db.execute(
      sql`SELECT prog.name, prog.guide_accent, prog.guide_logo,
                 prog.partner_sender_email, s.company_name, s.email, s.privacy_url
            FROM partner_program prog
            LEFT JOIN organization_settings s ON s.organization_id = prog.organization_id
           WHERE prog.id = ${programId}`,
    )
  ).rows as Record<string, string | null>[];
  if (!row) return null;

  const privacy = row.privacy_url?.trim();
  return {
    name: row.company_name ? brandName(row.company_name) : (row.name ?? ""),
    accent: row.guide_accent ?? "#1f2937",
    logo: row.guide_logo ?? null,
    email: row.partner_sender_email ?? row.email ?? null,
    privacyUrl: privacy
      ? /^https?:\/\//.test(privacy)
        ? privacy
        : `https://${privacy}`
      : null,
  };
};

const defaultOmni = omniSignInOf();

type PortalRequestDeps = Parameters<typeof requestSignInCode>[3] & {
  /** Null signs partners in with an emailed code */
  omni?: OmniSignIn | null;
};

/** Answer one request to a dashboard's address */
export const handlePortal = async (
  request: Request,
  host: string,
  programId: string,
  db: typeof dbPool = dbPool,
  { omni = defaultOmni, ...deps }: PortalRequestDeps = {},
): Promise<Response> => {
  const url = new URL(request.url);
  const brand = await loadBrand(db, programId);
  if (!brand)
    return new Response("Not found", { status: 404, headers: HEADERS });

  const token = cookieOf(request, COOKIE);
  const signIn = omni ? omniSignInPage : signInPage;

  if (request.method === "POST") {
    // A form on another site cannot act for a signed-in partner
    if (request.headers.get("origin") !== `https://${host}`)
      return html(signIn(brand, "That didn't work. Try again."), 403);
    const body = await request.text();
    if (body.length > MAX_BODY)
      return html(signIn(brand, "That didn't work. Try again."), 413);
    const form = new URLSearchParams(body);
    const email = (form.get("email") ?? "").trim().slice(0, 254);

    switch (url.pathname) {
      case "/sign-in":
        // Not awaited, so the answer takes as long whether or not they exist
        requestSignInCode(db, programId, email, deps).catch((err) =>
          console.warn(
            `[partners] dashboard sign-in code failed (${describeError(err)})`,
          ),
        );
        return html(codePage(brand, email));
      case "/verify": {
        const session = await signInWithCode(
          db,
          programId,
          email,
          form.get("code") ?? "",
        );
        return session
          ? redirect("/", cookie(session, SESSION_DAYS * 86_400))
          : html(
              codePage(
                brand,
                email,
                "That code isn't right or has expired. Check it, or get a new one.",
              ),
              400,
            );
      }
      case "/sign-out":
        if (token) await signOutPartner(db, token);
        return redirect("/", cookie("", 0));
      case "/code": {
        const partnerId = await sessionPartner(db, programId, token);
        if (!partnerId) return redirect("/");
        try {
          await requestCodeChange(db, partnerId, form.get("code") ?? "");
          return redirect("/#code");
        } catch (err) {
          if (!(err instanceof PartnerLedgerError)) throw err;
          return dashboard(db, brand, host, partnerId, url, err.message);
        }
      }
      default:
        return html(
          messagePage(brand, "Not found", "That page isn't here."),
          404,
        );
    }
  }

  if (request.method !== "GET" && request.method !== "HEAD")
    return new Response(null, { status: 405, headers: HEADERS });

  const partnerId = await sessionPartner(db, programId, token);

  if (url.pathname === "/")
    return partnerId
      ? dashboard(db, brand, host, partnerId, url)
      : html(signIn(brand));

  // The emailed code stays reachable here while Omni sign-in is new
  if (url.pathname === "/email-code")
    return partnerId ? redirect("/") : html(signInPage(brand));

  if (omni && url.pathname === "/login") {
    const login = startOmniSignIn(omni, host);
    return redirect(
      login.url,
      cookie(login.cookie, LOGIN_MINUTES * 60, LOGIN_COOKIE),
    );
  }

  if (omni && url.pathname === "/callback") {
    const done = cookie("", 0, LOGIN_COOKIE);
    let person: OmniIdentity | null = null;
    try {
      person = await finishOmniSignIn(
        omni,
        host,
        url.searchParams,
        cookieOf(request, LOGIN_COOKIE),
      );
    } catch (err) {
      console.warn(
        `[partners] dashboard Omni sign-in failed (${describeError(err)})`,
      );
    }
    if (!person) return html(omniSignInPage(brand, SIGN_IN_FAILED), 400, done);

    const session =
      person.email &&
      (await signInWithProvenEmail(db, programId, person.email));
    if (!session) return html(noPartnerPage(brand, person.email), 403, done);

    const response = redirect("/", cookie(session, SESSION_DAYS * 86_400));
    response.headers.append("Set-Cookie", done["Set-Cookie"]);
    return response;
  }

  if (url.pathname === "/guide.pdf") {
    if (!partnerId) return redirect("/");
    const facts = await loadGuideFacts(db, partnerId);
    if (!facts) return redirect("/");
    const pdf = await guidePdf(buildGuide(facts, `https://${host}`), facts);
    return new Response(new Uint8Array(pdf), {
      headers: {
        ...HEADERS,
        "Content-Type": "application/pdf",
        "Content-Disposition": `attachment; filename="${facts.brand.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-partner-guide.pdf"`,
      },
    });
  }

  return html(messagePage(brand, "Not found", "That page isn't here."), 404);
};

const dashboard = async (
  db: typeof dbPool,
  brand: PortalBrand,
  host: string,
  partnerId: string,
  url: URL,
  codeError?: string,
): Promise<Response> => {
  const [facts, data] = await Promise.all([
    loadGuideFacts(db, partnerId),
    loadPortal(db, partnerId),
  ]);
  if (!facts || !data) return redirect("/", cookie("", 0));

  const wanted = url.searchParams.get("page")?.trim().slice(0, 500);
  return html(
    dashboardPage({
      brand,
      facts,
      guide: buildGuide(facts, `https://${host}`),
      data,
      builder: wanted
        ? {
            page: wanted,
            url: guidePageLink(facts.site, facts.param, facts.code, wanted),
          }
        : null,
      codeError,
    }),
    codeError ? 400 : 200,
  );
};

/** Mount the dashboards, and the list of their hosts the edge reads */
const partnerPortalRoutes = (
  portals = parsePortals(PARTNER_PORTALS),
  sourceKey = PARTNER_PORTALS_SOURCE_KEY,
) =>
  new Elysia({ name: "partner-portals" })
    .onRequest(async ({ request }) => {
      const host = (request.headers.get("host") ?? "")
        .toLowerCase()
        .replace(/:\d+$/, "");
      const programId = portals.get(host);
      if (!programId) return;

      try {
        return await handlePortal(request, host, programId);
      } catch (err) {
        console.error(
          `[partners] dashboard request failed (${describeError(err)})`,
        );
        return new Response("Something went wrong. Try again in a minute.", {
          status: 500,
          headers: HEADERS,
        });
      }
    })
    .get("/internal/partner-portals", ({ request, set }) => {
      const given = request.headers
        .get("authorization")
        ?.match(/^Bearer\s+(.+)$/i)?.[1];
      if (
        !sourceKey ||
        !given ||
        !timingSafeEqual(sha256(given), sha256(sourceKey))
      ) {
        set.status = 401;
        return { error: "unauthorized" };
      }
      return { hosts: [...portals.keys()].sort() };
    });

export default partnerPortalRoutes;
