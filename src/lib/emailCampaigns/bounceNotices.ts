/**
 * Bounce notices (RFC 3464 delivery status notifications) that land in a
 * workspace's reply mailbox. A receiving server that accepts a campaign email
 * and only later finds it cannot deliver it mails the notice to the sender's
 * own address, which Herald never sees, so reply tracking reads them to mark
 * those recipients bounced
 */

export interface BounceNotice {
  /** The address that could not be reached, lowercase */
  recipient: string;
  /** The receiving server's reason, as given */
  reason: string;
}

const MAX_REASON_LENGTH = 500;

/** Header lines as lowercase name and value pairs, with folded lines joined */
export const parseHeaderLines = (raw: string): [string, string][] => {
  const fields: [string, string][] = [];
  const unfolded = raw.replace(/\r?\n[ \t]+/g, " ");
  for (const line of unfolded.split(/\r?\n/)) {
    const colon = line.indexOf(":");
    if (colon < 1) continue;
    fields.push([
      line.slice(0, colon).trim().toLowerCase(),
      line.slice(colon + 1).trim(),
    ]);
  }
  return fields;
};

/** Whether a message's `Content-Type` marks it as a delivery status report */
export const isBounceNoticeType = (contentType: string): boolean =>
  /multipart\/report/i.test(contentType) &&
  /report-type\s*=\s*"?delivery-status/i.test(contentType);

/** The value after the `type;` prefix DSN fields carry (`rfc822; a@b.c`) */
const typedValue = (value: string) => {
  const semicolon = value.indexOf(";");
  return (semicolon >= 0 ? value.slice(semicolon + 1) : value).trim();
};

/** The body of the message's `message/delivery-status` part, decoded */
const deliveryStatusBody = (source: string): string | null => {
  const header = source.search(/content-type:\s*message\/delivery-status/i);
  if (header < 0) return null;

  const blank = /\r?\n\r?\n/g;
  blank.lastIndex = header;
  const headersEnd = blank.exec(source);
  if (!headersEnd) return null;

  const partHeaders = source.slice(header, headersEnd.index);
  const start = headersEnd.index + headersEnd[0].length;
  const boundary = source.indexOf("\n--", start);
  const body = source.slice(start, boundary < 0 ? undefined : boundary);

  return /content-transfer-encoding:\s*base64/i.test(partHeaders)
    ? Buffer.from(body.replace(/\s+/g, ""), "base64").toString("utf8")
    : body;
};

/**
 * The recipients a delivery status notification reports as failed (Action:
 * failed). Delays and other actions are not bounces, so they are skipped
 */
export const parseBounceNotice = (source: string): BounceNotice[] => {
  const body = deliveryStatusBody(source);
  if (!body) return [];

  const notices: BounceNotice[] = [];
  for (const block of body.split(/\r?\n[ \t]*\r?\n/)) {
    const fields = new Map(parseHeaderLines(block));
    const finalRecipient = fields.get("final-recipient");
    const action = fields.get("action")?.toLowerCase();
    if (!finalRecipient || !action?.startsWith("failed")) continue;

    const recipient = typedValue(finalRecipient)
      .replace(/^<|>$/g, "")
      .toLowerCase();
    if (!recipient.includes("@")) continue;

    const diagnostic = fields.get("diagnostic-code");
    const reason = (
      diagnostic ? typedValue(diagnostic) : (fields.get("status") ?? "")
    ).slice(0, MAX_REASON_LENGTH);
    notices.push({ recipient, reason });
  }
  return notices;
};
