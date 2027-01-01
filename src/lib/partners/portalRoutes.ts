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
  OMNI_PARTNERS_ORGANIZATION_ID,
  PARTNER_PORTALS,
  PARTNER_PORTALS_SOURCE_KEY,
} from "lib/config/env.config";
import { dbPool } from "lib/db/db";
import describeError from "lib/logging/describeError";
import { requestCodeChange } from "./codeRequests";
import { brandName } from "./emails";
import { buildGuide, guidePageLink, loadGuideFacts } from "./guide";
import { guideDownload } from "./guideVersion";
import {
  APPLY_PAYOUT_METHOD,
  JOIN_MINUTES,
  applyAsPartner,
  confirmInvite,
  inviteById,
  inviteForEmail,
  joinPass,
  joinPassEmail,
} from "./invites";
import { inProgramToo, loadOmniOffer } from "./omniOffer";
import {
  LOGIN_MINUTES,
  finishOmniSignIn,
  omniSignInOf,
  startOmniSignIn,
} from "./omniSignIn";
import {
  SESSION_DAYS,
  loadPortal,
  sessionPartner,
  signInWithProvenEmail,
  signOutPartner,
} from "./portal";
import {
  COPY_SCRIPT,
  dashboardPage,
  joinClosedPage,
  joinFormPage,
  joinIntroPage,
  joinSentPage,
  messagePage,
  noPartnerPage,
  omniOfferText,
  omniSignInPage,
  signInOffPage,
} from "./portalPages";
import { PartnerLedgerError } from "./store";

import type { OmniIdentity, OmniSignIn } from "./omniSignIn";
import type { PartnerOffer, PortalBrand } from "./portalPages";

const COOKIE = "__Host-partner";
/** Holds an Omni sign-in's secrets while the person is away signing in */
const LOGIN_COOKIE = "__Host-partner-login";
/** The invite a sign-in was started from */
const INVITE_COOKIE = "__Host-partner-invite";
/** The address proven for an invite, signed (joinPass) */
const JOIN_COOKIE = "__Host-partner-join";
const JOIN = /^\/join\/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/;
/** Stands in for an invite when someone applies without one */
const APPLY = "apply";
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

/** A redirect that sets more than one cookie */
const redirectWith = (to: string, cookies: { "Set-Cookie": string }[]) => {
  const response = redirect(to);
  for (const set of cookies)
    response.headers.append("Set-Cookie", set["Set-Cookie"]);
  return response;
};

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

interface PortalRequestDeps {
  /** Null when this deployment has no way to sign partners in */
  omni?: OmniSignIn | null;
  /** The workspace whose program takes applications here (Omni's own) */
  omniOrganizationId?: string | null;
  /** Where a program's dashboard is; tests pass their own */
  urlOf?: (programId: string) => string | null;
}

/** Answer one request to a dashboard's address */
export const handlePortal = async (
  request: Request,
  host: string,
  programId: string,
  db: typeof dbPool = dbPool,
  {
    omni = defaultOmni,
    omniOrganizationId = OMNI_PARTNERS_ORGANIZATION_ID,
    urlOf = portalUrlOf,
  }: PortalRequestDeps = {},
): Promise<Response> => {
  const url = new URL(request.url);
  const brand = await loadBrand(db, programId);
  if (!brand)
    return new Response("Not found", { status: 404, headers: HEADERS });

  /** The dashboard, with Omni's program offered on the other brands' */
  const openDashboard = async (partnerId: string, codeError?: string) => {
    const offer = await loadOmniOffer(db, omniOrganizationId);
    const home = offer && urlOf(offer.programId);
    const shown =
      offer &&
      home &&
      offer.programId !== programId &&
      !(await inProgramToo(db, partnerId, offer.programId));

    return dashboard(db, brand, host, partnerId, url, {
      codeError,
      offer: shown ? { ...offer, url: `${home}/apply` } : null,
    });
  };

  const token = cookieOf(request, COOKIE);
  const signIn = (shown: PortalBrand, error?: string) =>
    omni ? omniSignInPage(shown, error) : signInOffPage(shown);

  if (request.method === "POST") {
    // A form on another site cannot act for a signed-in partner
    if (request.headers.get("origin") !== `https://${host}`)
      return html(signIn(brand, "That didn't work. Try again."), 403);
    const body = await request.text();
    if (body.length > MAX_BODY)
      return html(signIn(brand, "That didn't work. Try again."), 413);
    const form = new URLSearchParams(body);

    const joining = omni && JOIN.exec(url.pathname)?.[1];
    if (joining) return join(db, brand, programId, joining, request, form);
    if (omni && url.pathname === "/apply")
      return apply(db, brand, programId, omniOrganizationId, request, form);

    switch (url.pathname) {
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
          return openDashboard(partnerId, err.message);
        }
      }
      default:
        return html(
          messagePage(
            brand,
            "We can't find that page",
            "It may have moved, or the link may have a typo.",
          ),
          404,
        );
    }
  }

  if (request.method !== "GET" && request.method !== "HEAD")
    return new Response(null, { status: 405, headers: HEADERS });

  const partnerId = await sessionPartner(db, programId, token);

  if (url.pathname === "/")
    return partnerId ? openDashboard(partnerId) : html(signIn(brand));

  if (omni && url.pathname === "/login") {
    const login = startOmniSignIn(omni, host);
    const invite = url.searchParams.get("invite");
    return redirectWith(login.url, [
      cookie(login.cookie, LOGIN_MINUTES * 60, LOGIN_COOKIE),
      invite && (invite === APPLY || UUID.test(invite))
        ? cookie(invite, LOGIN_MINUTES * 60, INVITE_COOKIE)
        : cookie("", 0, INVITE_COOKIE),
    ]);
  }

  const joining = omni && JOIN.exec(url.pathname)?.[1];
  if (joining) return join(db, brand, programId, joining, request);
  if (omni && url.pathname === "/apply")
    return partnerId
      ? redirect("/")
      : apply(db, brand, programId, omniOrganizationId, request);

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
    if (session)
      return redirectWith("/", [
        cookie(session, SESSION_DAYS * 86_400),
        done,
        cookie("", 0, INVITE_COOKIE),
      ]);

    // Invited, not a partner yet: on to their details. Signing in without
    // the link finds the invite by their address
    const from = cookieOf(request, INVITE_COOKIE);
    const invite =
      person.email &&
      ((from && UUID.test(from)
        ? await inviteById(db, programId, from)
        : null) ??
        (await inviteForEmail(db, programId, person.email)));
    if (!invite && person.email && from === APPLY)
      return redirectWith("/apply", [
        cookie(joinPass(APPLY, person.email), JOIN_MINUTES * 60, JOIN_COOKIE),
        done,
        cookie("", 0, INVITE_COOKIE),
      ]);
    if (!invite || !person.email)
      return html(noPartnerPage(brand, person.email), 403, done);

    return redirectWith(`/join/${invite.id}`, [
      cookie(joinPass(invite.id, person.email), JOIN_MINUTES * 60, JOIN_COOKIE),
      done,
      cookie("", 0, INVITE_COOKIE),
    ]);
  }

  if (url.pathname === "/guide.pdf") {
    if (!partnerId) return redirect("/");
    const guide = await guideDownload(db, partnerId, `https://${host}`);
    // The guide opens once they have signed
    if (!guide?.signed) return redirect("/");
    return new Response(new Uint8Array(guide.pdf), {
      headers: {
        ...HEADERS,
        "Content-Type": "application/pdf",
        "Content-Disposition": `attachment; filename="${guide.fileName}"`,
      },
    });
  }

  return html(
    messagePage(
      brand,
      "We can't find that page",
      "It may have moved, or the link may have a typo.",
    ),
    404,
  );
};

/** What was typed on a details form */
const detailsOf = (form: URLSearchParams) => ({
  name: form.get("name"),
  code: form.get("code"),
  eligible: form.get("eligible") === "yes",
  payable: form.get("payable") === "yes",
});

/** Applying to Omni's own program without an invite. No other takes them */
const apply = async (
  db: typeof dbPool,
  brand: PortalBrand,
  programId: string,
  omniOrganizationId: string | null | undefined,
  request: Request,
  form?: URLSearchParams,
): Promise<Response> => {
  const offer = await loadOmniOffer(db, omniOrganizationId);
  if (offer?.programId !== programId)
    return html(
      messagePage(
        brand,
        "We can't find that page",
        "It may have moved, or the link may have a typo.",
      ),
      404,
    );

  const email = joinPassEmail(cookieOf(request, JOIN_COOKIE), APPLY);
  if (!email) return html(joinIntroPage(brand, APPLY, omniOfferText(offer)));
  const waiting = await inviteForEmail(db, programId, email);
  if (waiting?.state === "sent") return html(joinSentPage(brand));

  const details = {
    inviteId: null,
    email,
    invited: true,
    payoutMethod: APPLY_PAYOUT_METHOD,
    name: form?.get("name") ?? "",
    code: form?.get("code") ?? "",
    channels: form?.get("channels") ?? "",
  };
  if (!form) return html(joinFormPage(brand, details));

  try {
    await applyAsPartner(db, programId, email, {
      ...detailsOf(form),
      channels: form.get("channels"),
    });
  } catch (err) {
    if (!(err instanceof PartnerLedgerError)) throw err;
    return html(joinFormPage(brand, { ...details, error: err.message }), 400);
  }
  return redirect("/apply");
};

/** An invite's page, and the details sent from it */
const join = async (
  db: typeof dbPool,
  brand: PortalBrand,
  programId: string,
  inviteId: string,
  request: Request,
  form?: URLSearchParams,
): Promise<Response> => {
  const invite = await inviteById(db, programId, inviteId);
  if (!invite || invite.state === "closed")
    return html(joinClosedPage(brand), 404);
  if (invite.state === "approved") return redirect("/");
  if (invite.state === "sent") return html(joinSentPage(brand));

  const email = joinPassEmail(cookieOf(request, JOIN_COOKIE), inviteId);
  if (!email) return html(joinIntroPage(brand, inviteId));

  const invited = email === invite.email;
  const details = {
    inviteId,
    email,
    invited,
    payoutMethod: invite.payoutMethod,
    // Who was invited is only shown to them
    name: form?.get("name") ?? (invited ? invite.name : ""),
    code: form?.get("code") ?? "",
  };
  if (!form) return html(joinFormPage(brand, details));

  try {
    await confirmInvite(db, programId, inviteId, email, detailsOf(form));
  } catch (err) {
    if (!(err instanceof PartnerLedgerError)) throw err;
    return html(joinFormPage(brand, { ...details, error: err.message }), 400);
  }
  return redirect(`/join/${inviteId}`, cookie("", 0, JOIN_COOKIE));
};

const dashboard = async (
  db: typeof dbPool,
  brand: PortalBrand,
  host: string,
  partnerId: string,
  url: URL,
  { codeError, offer }: { codeError?: string; offer?: PartnerOffer | null },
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
      offer,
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
