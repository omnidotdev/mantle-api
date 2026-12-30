/**
 * A partner's guide as a file, with its version: the day it was made and a
 * short code taken from the guide's own content, like 2026-12-30-35a870. Two
 * copies with the same code are the same guide whatever their day, and any
 * change to what it says or how it looks gives a new one. Nothing is stored
 */

import { createHash } from "node:crypto";

import { buildGuide, guideFileName, loadGuideFacts } from "./guide";
import { guidePdf } from "./guidePdf";

import type { dbPool } from "lib/db/db";
import type { GuideFacts } from "./guide";

/** Raise when the PDF's design changes, so new copies get a new code */
const DESIGN = 1;

/** The day stays out of the code: another day is not a new guide */
const contentCode = (facts: GuideFacts, dashboardUrl: string | null) =>
  createHash("sha256")
    .update(
      JSON.stringify([
        DESIGN,
        facts.accent,
        facts.logo,
        buildGuide(facts, dashboardUrl),
      ]),
    )
    .digest("hex")
    .slice(0, 6);

/** Make a partner's guide, or null when they are gone */
export const guideDownload = async (
  db: typeof dbPool,
  partnerId: string,
  dashboardUrl: string | null,
): Promise<{ pdf: Uint8Array; fileName: string; signed: boolean } | null> => {
  const facts = await loadGuideFacts(db, partnerId);
  if (!facts) return null;
  const version = `${facts.madeOn}-${contentCode(facts, dashboardUrl)}`;

  return {
    pdf: await guidePdf(buildGuide(facts, dashboardUrl, version), facts),
    fileName: guideFileName(facts, version),
    signed: facts.agreement !== "to_sign",
  };
};
