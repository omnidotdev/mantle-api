/**
 * A partner's guide as a file, with its version: a short code taken from the
 * guide's own content. Two copies with the same code are the same guide, and
 * any change to what it says or how it looks gives a new one, even on the
 * same day. Nothing is stored
 */

import { createHash } from "node:crypto";

import { buildGuide, guideFileName, loadGuideFacts } from "./guide";
import { guidePdf } from "./guidePdf";

import type { dbPool } from "lib/db/db";
import type { GuideFacts } from "./guide";

/** Raise when the PDF's design changes, so new copies get a new code */
const DESIGN = 1;

/** The day is left out: another day is not a new guide */
const guideVersion = (facts: GuideFacts, dashboardUrl: string | null) =>
  createHash("sha256")
    .update(
      JSON.stringify([
        DESIGN,
        facts.accent,
        facts.logo,
        buildGuide({ ...facts, madeOn: "2000-01-01" }, dashboardUrl),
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
  const version = guideVersion(facts, dashboardUrl);

  return {
    pdf: await guidePdf(buildGuide(facts, dashboardUrl, version), facts),
    fileName: guideFileName(facts, version),
    signed: facts.agreement !== "to_sign",
  };
};
