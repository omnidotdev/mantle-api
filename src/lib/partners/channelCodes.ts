/**
 * Giving a partner their code, and making it live on the program's sales
 * channel. Etsy has no coupon API, so an Etsy code waits as a coupon to
 * create (`referral_code.etsy_coupon_pending`) until the owner confirms it
 * exists in Etsy, and nothing that carries the code goes out before then.
 * A Halo code waits the same way until Mantle creates Halo discounts itself.
 * A referral link's code (a program with a link site and no Etsy shop) lives
 * in Mantle alone, so it is live at once and there is nothing to turn off
 * elsewhere. A channel with a coupon API plugs in at
 * {@link CHANNEL_CODE_CREATORS}: it creates the code there and the code is
 * live at once
 */

import { sql } from "drizzle-orm";

import { codeUnavailableReason } from "./codes";
import { linkCodeRefusal } from "./links";
import { PartnerLedgerError } from "./store";

import type { dbPool } from "lib/db/db";
import type { CodeQuery } from "./codes";
import type { ProgramChannels } from "./links";

type Db = typeof dbPool;

export type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/** A code: uppercase letters and digits, up to 20 */
const CODE = /^[A-Z0-9]{1,20}$/;

const refuse = (message: string, code: string): never => {
  throw new PartnerLedgerError(message, code);
};

/** Letters and digits of a name, uppercased, accents dropped */
const codePart = (value: string) =>
  value
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "");

/**
 * Codes to try for someone, best first: their first name, then with their
 * last initial, then their full name, then their first name numbered. From
 * the email's name when theirs has no usable letters
 */
export const codeCandidates = (name: string, email: string): string[] => {
  const words = name.split(/\s+/).map(codePart).filter(Boolean);
  const first = words[0] ?? codePart(email.split("@")[0] ?? "");
  const last = words.length > 1 ? (words[words.length - 1] ?? "") : "";
  const base = (first || "PARTNER").slice(0, 18);

  const candidates = [
    base,
    last ? `${base}${last[0]}` : null,
    last ? `${first}${last}`.slice(0, 20) : null,
    ...Array.from({ length: 98 }, (_, i) => `${base}${i + 2}`),
  ].filter((c): c is string => !!c && CODE.test(c));

  return [...new Set(candidates)];
};

/** A code a person asked for, uppercased; refused when unusable */
export const askedCode = (code: string | null | undefined): string | null => {
  if (code === undefined || code === null || code.trim() === "") return null;
  const upper = code.trim().toUpperCase();

  return CODE.test(upper)
    ? upper
    : refuse(
        "A code is 1 to 20 letters and digits, e.g. AUDREY.",
        "INVALID_CODE",
      );
};

/**
 * A statement written with positional parameters ($1, $2, ...), as codes.ts
 * shares them, bound as drizzle parameters
 */
const bindPositional = (text: string, values: readonly unknown[]) => {
  const parts = text.split(/\$(\d+)/);
  let query = sql.raw(parts[0] ?? "");
  for (let i = 1; i < parts.length; i += 2)
    query = sql`${query}${values[Number(parts[i]) - 1]}${sql.raw(parts[i + 1] ?? "")}`;

  return query;
};

/** The sales channel a program's codes live on, as far as Mantle knows */
export type CodeChannel = "etsy" | "halo" | "link" | "none";

/**
 * A program's channel: Etsy when it names an Etsy shop, else Halo when it
 * names a Halo store, else a referral link when it has a link site
 * (lib/partners/codes reads stored codes the same way, see codeChannelSql)
 */
export const programChannel = (program: {
  etsy_shop?: unknown;
  halo_store_id?: unknown;
  link_site?: unknown;
}): CodeChannel => {
  if (typeof program.etsy_shop === "string" && program.etsy_shop.trim())
    return "etsy";
  if (typeof program.halo_store_id === "string" && program.halo_store_id)
    return "halo";
  if (typeof program.link_site === "string" && program.link_site.trim())
    return "link";

  return "none";
};

/**
 * How a code becomes live on a channel: `manual` when the owner creates it
 * there by hand and confirms (Etsy, no coupon API; Halo, until Mantle creates
 * its discounts), `live` when there is nothing to create (a referral link's
 * code works as soon as Mantle holds it). A channel with a
 * coupon API adds a creator that makes the code there and answers `live`
 */
const CHANNEL_CODE_CREATORS: Record<
  CodeChannel,
  (code: string) => Promise<"manual" | "live">
> = {
  etsy: async () => "manual",
  halo: async () => "manual",
  link: async () => "live",
  none: async () => "live",
};

/** A partner's code, and whether it still has to be created on its channel */
export interface PartnerCode {
  code: string;
  /** Not live on the channel yet: the owner creates it there and confirms */
  pending: boolean;
  /** Made now, not the partner's existing code */
  created: boolean;
}

/** Store a new code, left pending where the owner creates it by hand */
const insertCode = async (
  tx: Tx,
  input: {
    organizationId: string;
    partnerId: string;
    code: string;
    channel: CodeChannel;
  },
): Promise<{ pending: boolean }> => {
  const pending =
    (await CHANNEL_CODE_CREATORS[input.channel](input.code)) === "manual";
  // A program on no channel keeps the column's default
  const channel = input.channel === "none" ? "etsy" : input.channel;
  await tx.execute(
    sql`INSERT INTO referral_code (organization_id, partner_id, code, channel, etsy_coupon_pending)
        VALUES (${input.organizationId}, ${input.partnerId}, ${input.code}, ${channel}, ${pending})`,
  );

  return { pending };
};

/** Runs codes.ts statements inside a transaction */
export const queryIn =
  (tx: Tx): CodeQuery =>
  async (text, values) =>
    (await tx.execute(bindPositional(text, values))).rows as Record<
      string,
      unknown
    >[];

/**
 * Give a partner another code beside the ones they have, which keep working.
 * Refused when any partner holds or earned with it
 */
export const addPartnerCode = async (
  tx: Tx,
  input: {
    organizationId: string;
    partnerId: string;
    code: string;
    channel: CodeChannel;
  },
): Promise<{ pending: boolean }> => {
  const reason = await codeUnavailableReason(
    queryIn(tx),
    input.organizationId,
    input.code,
    input.partnerId,
  );
  if (reason) refuse(reason, "CODE_TAKEN");

  return insertCode(tx, input);
};

/**
 * The partner's current code (the newest one live, else the newest pending), else a new one: the code asked
 * for, or the first free one named after them. A new code on a channel with
 * no coupon API is left pending for the owner to create there. On a program
 * whose partners share a referral link, a code the link cannot carry is
 * refused, held or asked for, and never made. Run inside the caller's
 * transaction
 */
export const ensurePartnerCode = async (
  tx: Tx,
  input: {
    organizationId: string;
    partnerId: string;
    name: string;
    email: string;
    channel: CodeChannel;
    /** The program's partner link facts, for codes its referral link must carry */
    program: ProgramChannels;
    /** The code to give them, already normalized (see askedCode) */
    code?: string | null;
  },
): Promise<PartnerCode> => {
  const refuseForLink = (code: string) => {
    const reason = linkCodeRefusal(input.program, code);
    if (reason) refuse(reason, "INVALID_CODE");
  };

  const [held] = (
    await tx.execute(
      sql`SELECT code, etsy_coupon_pending FROM referral_code
           WHERE partner_id = ${input.partnerId} AND active
           ORDER BY etsy_coupon_pending, created_at DESC LIMIT 1`,
    )
  ).rows as Array<{ code: string; etsy_coupon_pending: boolean }>;
  if (held) refuseForLink(held.code);
  if (held)
    return {
      code: held.code,
      pending: held.etsy_coupon_pending,
      created: false,
    };

  const query = queryIn(tx);

  if (input.code) refuseForLink(input.code);

  let code: string | null = null;
  const candidates = input.code
    ? [input.code]
    : codeCandidates(input.name, input.email).filter(
        (candidate) => !linkCodeRefusal(input.program, candidate),
      );
  for (const candidate of candidates) {
    const reason = await codeUnavailableReason(
      query,
      input.organizationId,
      candidate,
      input.partnerId,
    );
    if (!reason) {
      code = candidate;
      break;
    }
    if (input.code) return refuse(reason, "CODE_TAKEN");
  }
  if (!code)
    return refuse(
      "No code named after them is free. Choose a code for them.",
      "CODE_TAKEN",
    );

  const { pending } = await insertCode(tx, { ...input, code });

  return { code, pending, created: true };
};
