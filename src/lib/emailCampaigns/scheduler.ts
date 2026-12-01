import { dbPool } from "lib/db/db";
import {
  dueCampaigns,
  heraldCredentials,
  sendCampaignNow,
} from "lib/emailCampaigns";

/** How often scheduled campaigns are checked */
const INTERVAL_MS = 30 * 1000;

let running = false;

/** Send every scheduled campaign whose time has come; never throws */
export const sendDueCampaigns = async (db: typeof dbPool = dbPool) => {
  if (running) return;
  running = true;
  try {
    for (const campaign of await dueCampaigns(db)) {
      try {
        const credentials = await heraldCredentials(
          db,
          campaign.organizationId,
        );
        if (!credentials) {
          console.warn(
            `[campaigns] ${campaign.id}: no Herald connection, still scheduled`,
          );
          continue;
        }
        const outcome = await sendCampaignNow(db, credentials.apiKey, campaign);
        if (outcome) {
          // biome-ignore lint/suspicious/noConsole: scheduled send observability
          console.log(
            `[campaigns] ${campaign.id}: sent ${outcome.sent}, failed ${outcome.failed}`,
          );
        }
      } catch (err) {
        // Left scheduled, so the next pass retries the recipients still pending
        console.warn(
          `[campaigns] ${campaign.id}: scheduled send failed (${err instanceof Error ? err.message : "unknown error"})`,
        );
      }
    }
  } catch (err) {
    console.warn("[campaigns] could not list scheduled campaigns", err);
  } finally {
    running = false;
  }
};

/** Send scheduled campaigns in the background for as long as the server runs */
export const startCampaignScheduler = () => {
  const timer = setInterval(() => void sendDueCampaigns(), INTERVAL_MS);
  timer.unref?.();
  return timer;
};
