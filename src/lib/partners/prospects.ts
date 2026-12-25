/**
 * Partner prospects: contacts tagged `partner prospect`, invited by a Herald
 * campaign the owner writes and sends in Herald like any other. Mantle only
 * gets it ready: a "Partner prospects" contact view (that tag), its Herald
 * audience, and a "Partner invite" template in Herald with the program's
 * deal filled in. Nothing is ever sent from here
 */

import { sql } from "drizzle-orm";

import { heraldCredentials } from "lib/emailCampaigns";
import { ensureTemplate, outreachAudience } from "lib/herald/client";
import { workspaceDay } from "lib/time/workspaceTimeZone";
import { RULE_IN_FORCE_ORDER, formatWholeMoney, rateText } from "./agreement";
import {
  brandName,
  inviteEmail,
  inviteTemplate,
  missingWelcomeBlanks,
} from "./emails";
import { PartnerLedgerError, toCents } from "./store";

import type { dbPool } from "lib/db/db";
import type { Rule } from "./agreement";

type Db = typeof dbPool;

/** The tag that marks a contact as a partner prospect */
const PROSPECT_TAG = "partner prospect";

const PROSPECT_VIEW_NAME = "Partner prospects";

const INVITE_TEMPLATE_NAME = "Partner invite";

/** Herald's merge tag for each contact's first name */
const FIRST_NAME_TAG = "{{firstName}}";

const refuse = (message: string, code: string): never => {
  throw new PartnerLedgerError(message, code);
};

const rowsOf = async (db: Db, query: ReturnType<typeof sql>) =>
  (await db.execute(query)).rows as Record<string, unknown>[];

export interface PreparedInvite {
  /** The "Partner prospects" contact view */
  savedViewId: string;
  /** The Herald audience that reads it */
  audienceId: string;
  /** The "Partner invite" template in Herald */
  templateId: string;
  /** Whether the template was made just now (an existing one is kept as edited) */
  templateCreated: boolean;
}

interface PrepareDeps {
  ensureAudience?: typeof outreachAudience;
  ensureInviteTemplate?: typeof ensureTemplate;
}

/**
 * Get the workspace ready to invite its partner prospects from Herald: the
 * contact view, its audience, and the invite template. The caller has
 * checked the owner is an owner or admin with Partners on. Refused without a
 * Herald connection or an active program, and when the invite (the link
 * invite or the shop invite, by program) has a blank the program cannot
 * fill. Sends nothing
 */
export const preparePartnerInvite = async (
  db: Db,
  input: { organizationId: string; senderName?: string | null },
  {
    ensureAudience = outreachAudience,
    ensureInviteTemplate = ensureTemplate,
  }: PrepareDeps = {},
): Promise<PreparedInvite> => {
  const { organizationId } = input;

  const credentials = await heraldCredentials(db, organizationId);
  if (!credentials)
    return refuse(
      "Connect Herald to invite partner prospects.",
      "HERALD_NOT_CONNECTED",
    );

  // The default rule in force on the workspace's day, in its time zone
  const today = await workspaceDay(db, organizationId);
  const [program] = await rowsOf(
    db,
    sql`SELECT prog.name, prog.buyer_discount_percent, prog.minimum_payout,
               prog.hold_days, prog.currency, prog.etsy_shop, prog.link_site,
               prog.halo_store_id::text AS halo_store_id,
               prog.recurring_months, s.company_name,
               (SELECT jsonb_build_object('rate', r.rate, 'levels', r.levels)
                  FROM commission_rule r
                 WHERE r.program_id = prog.id AND r.partner_id IS NULL
                 ORDER BY ${RULE_IN_FORCE_ORDER(sql`${today}::date`)} LIMIT 1) AS rule
          FROM partner_program prog
          LEFT JOIN organization_settings s ON s.organization_id = prog.organization_id
         WHERE prog.organization_id = ${organizationId} AND prog.status = 'active'
         ORDER BY prog.created_at, prog.id LIMIT 1`,
  );
  if (!program)
    return refuse(
      "Start a partner program before inviting prospects.",
      "NO_PROGRAM",
    );

  const brand =
    (typeof program.company_name === "string" &&
      brandName(program.company_name)) ||
    String(program.name);
  // Without recurring months only the first invoice earns, and the link invite says so
  const recurringMonths =
    program.recurring_months == null ? null : Number(program.recurring_months);
  const shareChannel = {
    etsyShop: typeof program.etsy_shop === "string" ? program.etsy_shop : null,
    haloStoreId:
      typeof program.halo_store_id === "string" ? program.halo_store_id : null,
    linkSite: typeof program.link_site === "string" ? program.link_site : null,
    recurringMonths,
  };
  const values = {
    "[NAME]": FIRST_NAME_TAG,
    "[BRAND]": brand,
    "[DISCOUNT]":
      program.buyer_discount_percent == null
        ? null
        : `${Number(program.buyer_discount_percent)}%`,
    "[RATE]": rateText(program.rule as Rule),
    "[MONTHS]": recurringMonths == null ? null : String(recurringMonths),
    "[MINIMUM]": formatWholeMoney(
      toCents(String(program.minimum_payout ?? "0")),
      String(program.currency ?? "USD"),
    ),
    "[HOLD DAYS]":
      program.hold_days == null ? null : String(Number(program.hold_days)),
    "[SENDER]": input.senderName?.trim() || brand,
  } as const;

  // The same check dispatch makes on the welcome: no invite with a blank left
  const missing = missingWelcomeBlanks(inviteTemplate(shareChannel), values);
  if (missing.length)
    return refuse(
      `The invite still has blanks with nothing to fill them (${missing.join(", ")}). Add the missing details to the program.`,
      "INVITE_INCOMPLETE",
    );

  // The view of contacts tagged as prospects, made the first time
  const [view] = await rowsOf(
    db,
    sql`INSERT INTO saved_view (organization_id, entity, name, filters)
        VALUES (${organizationId}, 'person', ${PROSPECT_VIEW_NAME},
                ${JSON.stringify({ tag: PROSPECT_TAG })}::jsonb)
        ON CONFLICT (organization_id, entity, name)
          DO UPDATE SET updated_at = saved_view.updated_at
        RETURNING id`,
  );
  const savedViewId = String(view?.id);

  const audience = await ensureAudience(credentials.apiKey, {
    viewId: savedViewId,
    name: PROSPECT_VIEW_NAME,
  });

  const email = inviteEmail(shareChannel, values);
  const template = await ensureInviteTemplate(credentials.apiKey, {
    name: INVITE_TEMPLATE_NAME,
    ...email,
  });

  return {
    savedViewId,
    audienceId: audience.id,
    templateId: template.id,
    templateCreated: template.created,
  };
};
