import { describe, expect, test } from "bun:test";

import {
  isBounceNoticeType,
  parseBounceNotice,
} from "lib/emailCampaigns/bounceNotices";

/** A delivery status notification shaped like the ones large mail hosts send */
const notice = (statusPart: string, encoding = "7bit") =>
  [
    "From: Mail Delivery Subsystem <mailer-daemon@mail.test>",
    'Content-Type: multipart/report; report-type=delivery-status; boundary="b1"',
    "Auto-Submitted: auto-replied",
    "",
    "--b1",
    "Content-Type: text/plain",
    "",
    "Your message could not be delivered.",
    "--b1",
    "Content-Type: message/delivery-status",
    `Content-Transfer-Encoding: ${encoding}`,
    "",
    statusPart,
    "--b1",
    "Content-Type: text/rfc822-headers",
    "",
    "To: someone@else.test",
    "--b1--",
  ].join("\r\n");

describe("bounce notices", () => {
  test("recognizes a delivery status report by its content type", () => {
    expect(
      isBounceNoticeType(
        'multipart/report; report-type="delivery-status"; boundary="x"',
      ),
    ).toBe(true);
    expect(isBounceNoticeType("multipart/mixed; boundary=x")).toBe(false);
    expect(
      isBounceNoticeType("multipart/report; report-type=disposition-notification"),
    ).toBe(false);
  });

  test("reads the failed recipient and the server's reason", () => {
    const source = notice(
      [
        "Reporting-MTA: dns; mail.test",
        "",
        "Final-Recipient: rfc822; Ada@WaPo.test",
        "Action: failed",
        "Status: 5.1.1",
        "Diagnostic-Code: smtp; 550 5.1.1 The email account that you tried",
        " to reach does not exist",
      ].join("\r\n"),
    );

    expect(parseBounceNotice(source)).toEqual([
      {
        recipient: "ada@wapo.test",
        reason: "550 5.1.1 The email account that you tried to reach does not exist",
      },
    ]);
  });

  test("skips delays, and falls back to the status without a diagnostic", () => {
    const source = notice(
      [
        "Reporting-MTA: dns; mail.test",
        "",
        "Final-Recipient: rfc822;<grace@nyt.test>",
        "Action: delayed",
        "Status: 4.4.7",
        "",
        "Final-Recipient: rfc822;linus@kernel.test",
        "Action: failed",
        "Status: 5.4.14",
      ].join("\r\n"),
    );

    expect(parseBounceNotice(source)).toEqual([
      { recipient: "linus@kernel.test", reason: "5.4.14" },
    ]);
  });

  test("decodes a base64 status part", () => {
    const status = Buffer.from(
      "Final-Recipient: rfc822; ada@wapo.test\r\nAction: failed\r\nStatus: 5.1.10\r\n",
    ).toString("base64");

    expect(parseBounceNotice(notice(status, "base64"))).toEqual([
      { recipient: "ada@wapo.test", reason: "5.1.10" },
    ]);
  });

  test("finds nothing in a message without a status part", () => {
    expect(parseBounceNotice("Subject: hi\r\n\r\nhello")).toEqual([]);
  });
});
