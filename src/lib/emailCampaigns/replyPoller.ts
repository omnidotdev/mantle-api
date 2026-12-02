import { dbPool } from "lib/db/db";
import {
  checkReplies,
  workspacesWithMailbox,
} from "lib/emailCampaigns/replies";

/** How often connected reply mailboxes are checked */
const INTERVAL_MS = 10 * 60 * 1000;

let running = false;

/** One pass over every workspace with a reply mailbox; never throws */
const checkAll = async () => {
  if (running) return;
  running = true;
  try {
    for (const organizationId of await workspacesWithMailbox(dbPool)) {
      try {
        const { replied, bounced } = await checkReplies(dbPool, organizationId);
        if (replied > 0 || bounced > 0) {
          // biome-ignore lint/suspicious/noConsole: background job observability
          console.log(
            `[replies] ${organizationId}: ${replied} replied, ${bounced} bounced`,
          );
        }
      } catch (err) {
        // The mailbox refused or timed out; the error never carries the password
        console.warn(
          `[replies] ${organizationId}: check failed (${err instanceof Error ? err.message : "unknown error"})`,
        );
      }
    }
  } catch (err) {
    console.warn("[replies] could not list reply mailboxes", err);
  } finally {
    running = false;
  }
};

/** Check reply mailboxes in the background for as long as the server runs */
export const startReplyPoller = () => {
  const timer = setInterval(checkAll, INTERVAL_MS);
  timer.unref?.();
  return timer;
};
