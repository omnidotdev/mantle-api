/**
 * The partner dashboard's pages: plain HTML in the company's name and color,
 * rendered here so they work with no script (the copy button is the only
 * one). Every value is escaped
 */

import { formatMoney } from "./emails";
import { splitLinks } from "./guide";

import type { Guide, GuideFacts } from "./guide";
import type { PortalData, PortalPayment, PortalSale } from "./portal";

const ENTITIES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

const esc = (value: string) => value.replace(/[&<>"']/g, (c) => ENTITIES[c]!);

export interface PortalBrand {
  name: string;
  accent: string;
  logo: string | null;
  email: string | null;
  privacyUrl: string | null;
}

/** Runs when a Copy button is pressed; its hash is in the page's policy */
export const COPY_SCRIPT = `document.addEventListener("click",function(e){var b=e.target.closest("[data-copy]");if(!b)return;navigator.clipboard.writeText(b.dataset.copy).then(function(){var t=b.textContent;b.textContent="Copied";setTimeout(function(){b.textContent=t},1500)})});`;

const STYLE = `
*{box-sizing:border-box;margin:0}
body{font:16px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif;color:#1a1a21;background:#f6f6f7;min-height:100vh;min-height:100dvh;display:flex;flex-direction:column}
a{color:var(--accent)}
.bar{width:100%;max-width:62rem;margin:0 auto;padding:.9rem 1rem;display:flex;flex-wrap:wrap;align-items:center;gap:.5rem .75rem}
header{background:#fff;border-bottom:1px solid #e3e3e7}
header img{height:2.25rem;width:auto}header strong{font-size:1.15rem}
header form{margin-left:auto}
main{flex:1;width:100%;max-width:62rem;margin:0 auto;padding:2rem 1rem 3rem}
main:has(>.narrow){display:grid;place-items:center}
h1{font-size:1.6rem;line-height:1.2;margin-bottom:.35rem}h2{font-size:1.1rem;margin-bottom:.6rem}
.card{background:#fff;border:1px solid #e3e3e7;border-radius:.75rem;padding:1.25rem;margin-top:1rem}
.narrow{width:100%;max-width:26rem;margin:0;padding:2rem 1.5rem;text-align:center}
.narrow form,.narrow .error{text-align:left}.narrow .button,.narrow button{width:100%;text-align:center}
.muted{color:#5c5c68;font-size:.92rem}
.stats+.muted{margin-top:.6rem}.link+.muted+p{margin-top:.4rem}.stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(10rem,1fr));gap:.75rem;margin-top:1rem}
.stat{background:#fff;border:1px solid #e3e3e7;border-radius:.75rem;padding:1rem}
.stat b{display:block;font-size:1.45rem;line-height:1.25}
.link{display:flex;flex-wrap:wrap;gap:.6rem;align-items:center;margin:.4rem 0}
.link code{font:600 1rem ui-monospace,monospace;overflow-wrap:anywhere;color:var(--accent)}
label{display:block;font-weight:600;font-size:.92rem;margin-bottom:.3rem}
input{font:inherit;width:100%;padding:.6rem .7rem;border:1px solid #8b8b97;border-radius:.5rem;background:#fff}
.check{display:flex;gap:.6rem;align-items:start;font-weight:400;font-size:1rem;margin:.9rem 0}.check input{width:1.15rem;height:1.15rem;margin-top:.2rem;flex:none;accent-color:var(--accent)}
.row{display:flex;gap:.6rem;align-items:end;flex-wrap:wrap}.row>div{flex:1 1 14rem}
button,.button{font:600 .95rem/1.2 system-ui,sans-serif;display:inline-block;padding:.7rem 1rem;border-radius:.5rem;border:1px solid var(--accent);background:var(--accent);color:#fff;cursor:pointer;text-decoration:none}
.plain{background:#fff;color:var(--accent)}
:focus-visible{outline:3px solid var(--accent);outline-offset:2px}
.scroll{overflow-x:auto}table{width:100%;border-collapse:collapse;font-size:.92rem}
th,td{text-align:left;padding:.5rem .75rem .5rem 0;border-bottom:1px solid #ececf0;white-space:nowrap}th:last-child,td:last-child{white-space:normal;min-width:7rem;padding-right:0}
th.num,td.num{text-align:right}
.note{border-left:4px solid var(--accent);background:#fff;padding:.75rem 1rem;margin-top:1rem}
.error{border-left:4px solid #b3261e;background:#fff;padding:.75rem 1rem;margin-bottom:1rem}
ol.steps{list-style:none;padding:0;counter-reset:s}ol.steps li{counter-increment:s;position:relative;padding-left:2.5rem;margin:.75rem 0}ol.steps li:before{content:counter(s);position:absolute;left:0;top:.1rem;width:1.7rem;height:1.7rem;line-height:1.7rem;border-radius:.4rem;text-align:center;font-weight:700;background:var(--accent);color:#fff}
ul{padding-left:1.2rem}li{margin:.25rem 0}details{margin-top:.5rem}summary{cursor:pointer;font-weight:600}
pre{white-space:pre-wrap;font:inherit}
footer{background:#fff;border-top:1px solid #e3e3e7;color:#5c5c68;font-size:.9rem}footer .bar{justify-content:space-between}`;

const emailLink = (email: string) =>
  `<a href="mailto:${esc(email)}">${esc(email)}</a>`;

/**
 * Every page's frame. The email_off comments keep the CDN from swapping email
 * addresses for a placeholder only its own script, blocked here, restores
 */
const page = (
  brand: PortalBrand,
  title: string,
  body: string,
  signedIn = false,
) =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${esc(title)} | ${esc(brand.name)} Partners</title>${brand.logo ? `<link rel="icon" href="${esc(brand.logo)}">` : ""}<style>:root{--accent:${esc(brand.accent)}}${STYLE}</style></head><body><!--email_off--><header><div class="bar">${brand.logo ? `<img src="${esc(brand.logo)}" alt="">` : ""}<strong>${esc(brand.name)} Partners</strong>${signedIn ? `<form method="post" action="/sign-out"><button class="plain">Sign out</button></form>` : ""}</div></header><main>${body}</main><footer><div class="bar">${brand.email ? `<span>Questions? ${emailLink(brand.email)}</span>` : ""}${brand.privacyUrl ? `<a href="${esc(brand.privacyUrl)}">Privacy</a>` : ""}</div></footer><!--/email_off--><script>${COPY_SCRIPT}</script></body></html>`;

/** Text with the guide's addresses in it as links */
const linked = (text: string, inline: Guide["inline"]) =>
  splitLinks(text, inline)
    .map((part) =>
      part.url
        ? `<a href="${esc(part.url)}">${esc(part.text)}</a>`
        : esc(part.text),
    )
    .join("");

const errorBox = (error?: string | null) =>
  error ? `<p class="error" role="alert">${esc(error)}</p>` : "";

export const omniSignInPage = (brand: PortalBrand, error?: string | null) =>
  page(
    brand,
    "Sign In",
    `<div class="card narrow">${errorBox(error)}<h1>Partner Sign In</h1><p class="muted">${brand.name === "Omni" ? "Your partner account is an Omni account." : `${esc(brand.name)} partners with Omni, so your partner account is an Omni account.`} Use the email we have for you. New to Omni? You can create your account on the next page.</p><br><p><a class="button" href="/login">Sign in with Omni</a></p></div>`,
  );

/** Signed in to Omni, but not with an address this program knows */
export const noPartnerPage = (brand: PortalBrand, email: string | null) =>
  page(
    brand,
    "No Partner Account Found",
    `<div class="card narrow"><h1>No Partner Account Found</h1><p>${email ? `No ${esc(brand.name)} partner has the email ${esc(email)}.` : "Your Omni account's email isn't confirmed yet. Sign in again to confirm it."}</p><br><p><a class="button" href="/login">${email ? "Use another account" : "Sign in with Omni"}</a></p>${email && brand.email ? `<br><p class="muted">Think this is a mistake? Email ${emailLink(brand.email)} and we'll check the address we have for you.</p>` : ""}</div>`,
  );

/**
 * What a person sees before they sign in, saying nothing about an invite.
 * `from` is the invite's id, or `apply` without one
 */
export const joinIntroPage = (
  brand: PortalBrand,
  from: string,
  offer: string | null = null,
) =>
  page(
    brand,
    "Join",
    `<div class="card narrow"><h1>Join the ${esc(brand.name)} Partner Program</h1>${offer ? `<p>${esc(offer)}</p><br>` : ""}<p>${brand.name === "Omni" ? "Your partner account is an Omni account." : `${esc(brand.name)} partners with Omni, so your partner account is an Omni account.`} Sign in, or create one on the next page, then tell us a few details.</p><br><p><a class="button" href="/login?invite=${esc(from)}">Continue with Omni</a></p></div>`,
  );

/** The details a person sends once they have signed in */
export const joinFormPage = (
  brand: PortalBrand,
  {
    inviteId,
    email,
    invited,
    payoutMethod,
    name,
    code,
    channels,
    error,
  }: {
    /** Null when they apply without an invite */
    inviteId: string | null;
    /** The address they proved */
    email: string;
    /** Whether that is the address invited */
    invited: boolean;
    payoutMethod: string;
    name: string;
    code: string;
    /** Where they post, asked only of people who apply */
    channels?: string;
    error?: string | null;
  },
) =>
  page(
    brand,
    "Your Details",
    `<div class="card narrow">${errorBox(error)}<h1>Your Details</h1><p class="muted">${invited ? `You're signed in as ${esc(email)}.` : `You're signed in as ${esc(email)}, which isn't the email we invited. You can keep going with it.`}<br><a href="/login?invite=${esc(inviteId ?? "apply")}">Use another account</a></p><br><form method="post" action="${inviteId ? `/join/${esc(inviteId)}` : "/apply"}"><label for="name">Full legal name</label><input id="name" name="name" maxlength="200" autocomplete="name" value="${esc(name)}" required><p class="muted">It goes on your agreement.</p><br>${inviteId ? "" : `<label for="channels">Where do you post?</label><input id="channels" name="channels" maxlength="300" value="${esc(channels ?? "")}" required><p class="muted">Links to your main profiles or channels.</p><br>`}<label for="code">The code you'd like</label><input id="code" name="code" minlength="2" maxlength="20" pattern="[A-Za-z0-9]+" title="Letters and digits only" autocomplete="off" value="${esc(code)}" required><p class="muted">Your audience uses it, so keep it short and easy to spell.</p><label class="check"><input type="checkbox" name="eligible" value="yes" required><span>I'm 18 or older and a US taxpayer.</span></label><label class="check"><input type="checkbox" name="payable" value="yes" required><span>You can pay me by ${esc(payoutMethod)}.</span></label><button>Send</button></form></div>`,
  );

/** After they sent their details, while the owner reviews them */
export const joinSentPage = (brand: PortalBrand) =>
  page(
    brand,
    "Thanks",
    `<div class="card narrow"><h1>Thanks, We Got It</h1><p>We'll look over your details next. Then you'll get an email from us, and one from <a href="https://signet.omni.dev">Signet</a>, Omni's e-signing service, with your agreement and W-9 to sign.</p></div>`,
  );

export const joinClosedPage = (brand: PortalBrand) =>
  page(
    brand,
    "Invite Closed",
    `<div class="card narrow"><h1>This Invite Isn't Open Anymore</h1><p>${brand.email ? `Email ${emailLink(brand.email)} and we'll send you a new one.` : "Ask us for a new one."}</p><br><p><a class="button" href="/">Partner sign in</a></p></div>`,
  );

/** Shown when this deployment has no Omni sign-in set up */
export const signInOffPage = (brand: PortalBrand) =>
  page(
    brand,
    "Sign In",
    `<div class="card narrow"><h1>Partner Sign In</h1><p>Signing in isn't available right now.${brand.email ? ` Email ${emailLink(brand.email)} and we'll help.` : ""}</p></div>`,
  );

export const messagePage = (
  brand: PortalBrand,
  title: string,
  message: string,
) =>
  page(
    brand,
    title,
    `<div class="card narrow"><h1>${esc(title)}</h1><p>${esc(message)}</p><br><p><a class="button" href="/">Back to your dashboard</a></p></div>`,
  );

const cents = (amount: string) => Math.round(Number(amount) * 100);

const day = (iso: string) =>
  new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  }).format(new Date(`${iso}T00:00:00Z`));

const copyLink = (url: string) =>
  `<div class="link"><code>${esc(url)}</code><button class="plain" type="button" data-copy="${esc(url)}">Copy</button></div>`;

const saleStatus = (sale: PortalSale) =>
  sale.status === "on_hold"
    ? sale.holdUntil
      ? `On hold until ${day(sale.holdUntil)}`
      : "On hold"
    : {
        approved: "Ready for your next payment",
        paid: "Paid",
        review: "Being checked",
        not_counted: "Refunded or not counted",
      }[sale.status];

const paymentDetails = (payment: PortalPayment, currency: string) => {
  const lines = payment.lines;
  if (!lines) return "";
  const money = (value: number) => esc(formatMoney(value, currency));
  return `<details><summary>What it covered</summary><ul>${lines.orders
    .map(
      (o) =>
        `<li>${day(o.occurredOn)}, ${esc(o.orderNumber)}: ${money(o.commissionCents)}</li>`,
    )
    .join("")}${lines.clawbacks
    .map(
      (c) =>
        `<li>${esc(c.orderNumber)}, taken back after a refund or dispute: -${money(c.commissionCents)}</li>`,
    )
    .join("")}</ul></details>`;
};

/** Another program a partner can apply to, as its card on the dashboard says */
export interface PartnerOffer {
  rate: string;
  months: number;
  url: string;
}

/** What Omni's own program pays, in one sentence */
export const omniOfferText = ({
  rate,
  months,
}: Pick<PartnerOffer, "rate" | "months">) =>
  `Share your link, and earn ${rate} of what people you send pay for their plan during their first ${months} months.`;

export const dashboardPage = ({
  brand,
  facts,
  guide,
  data,
  builder,
  codeError,
  offer,
}: {
  brand: PortalBrand;
  facts: GuideFacts;
  guide: Guide;
  data: PortalData;
  /** The page a partner asked to link to, and the link made from it */
  builder: { page: string; url: string | null } | null;
  codeError?: string | null;
  /** Omni's own program, when they could join it too */
  offer?: PartnerOffer | null;
}) => {
  const money = (amount: string | undefined) =>
    esc(formatMoney(cents(amount ?? "0"), data.currency));
  const s = data.statement;
  const isLink = facts.channel === "link";
  const saleWord = isLink ? "invoices" : "orders";
  const older = facts.olderCodes;
  const open = data.codeRequest?.status === "new" ? data.codeRequest : null;
  const settingUp = data.codes.filter((c) => c.state === "pending");

  const status =
    data.status === "paused"
      ? `<p class="note">Your partnership is paused. We emailed you about why. Questions? Reply to that email.</p>`
      : data.status === "removed"
        ? `<p class="note">Your partnership has ended. You can still see your history and any final payment here.</p>`
        : "";

  const stat = (label: string, value: string, note: string) =>
    `<div class="stat"><span class="muted">${label}</span><b>${value}</b><span class="muted">${note}</span></div>`;

  const active = data.status === "approved";
  // The guide opens once they have signed, before we countersign
  const signed = facts.agreement !== "to_sign";
  const starting = active && signed && !data.sales.length;
  const guideButton = `<a class="button" href="/guide.pdf">Download your guide (PDF)</a>`;

  return page(
    brand,
    "Dashboard",
    `<h1>Hi${facts.partnerName ? ` ${esc(facts.partnerName)}` : ""}</h1>${status}
${
  active && !signed
    ? `<section class="card"><h2>Before You Start</h2><p>Sign your partner agreement and W-9. You'll get both in one email from <a href="https://signet.omni.dev">Signet</a>, Omni's e-signing service. Your guide shows up here once you've signed.</p></section>`
    : ""
}
${
  starting
    ? `<section class="card"><h2>Getting Started</h2>${facts.agreement === "waiting" ? `<p>Thanks for signing. We'll add our signature next.</p>` : ""}<ol class="steps">${guide.steps
        .map(
          (step) =>
            `<li><strong>${esc(step.title)}</strong><br><span class="muted">${linked(step.text, guide.inline)}</span></li>`,
        )
        .join("")}</ol><p>${guideButton}</p></section>`
    : ""
}
<div class="stats">
${stat("Ready to be paid", money(s?.owed), `Paid monthly from ${esc(facts.minimum)}`)}
${stat("On hold", money(s?.pendingAmount), `Held ${facts.holdDays} days for refunds`)}
${stat("Paid so far", money(s?.paid), `${data.payments.length} ${data.payments.length === 1 ? "payment" : "payments"}`)}
${stat("Sales", money(s?.lifetimeSales), `${s?.conversionCount ?? 0} ${saleWord}`)}
</div>
${data.etsy ? `<p class="muted">${data.salesThrough ? `Includes Etsy sales through ${day(data.salesThrough)}.` : "Etsy sales show up here after we import them."} Newer ones appear after our next import.</p>` : ""}
${
  active
    ? `<section class="card"><h2>Your Link</h2>${facts.link ? copyLink(facts.link) : `<p>Your code is being set up. Your link shows up here when it's ready.</p>`}<p class="muted">${linked(guide.linkNote, guide.inline)}</p>${facts.code && !isLink ? `<p>Your code: <strong>${esc(facts.code)}</strong></p>` : ""}
${signed && !starting ? `<p><br>${guideButton}</p>` : ""}</section>
${
  facts.param && facts.code
    ? `<section class="card"><h2>Link to Any Page</h2><form method="get" action="/#builder" id="builder"><div class="row"><div><label for="page">Paste a page from ${esc(new URL(facts.site ?? "https://example.com").host)}</label><input id="page" name="page" maxlength="500" value="${esc(builder?.page ?? "")}" required></div><button>Make my link</button></div></form>${builder ? (builder.url ? copyLink(builder.url) : `<br>${errorBox("That page isn't on our site. Paste an address from our site.")}`) : ""}</section>`
    : ""
}`
    : ""
}
${
  active
    ? `<section class="card">${guide.posting
        .map(
          ({ title, intro, lines = [] }) =>
            `<h2>${esc(title)}</h2>${intro ? `<p>${linked(intro, guide.inline)}</p>` : ""}<ul>${lines
              .map((line) => `<li>${linked(line, guide.inline)}</li>`)
              .join("")}</ul>`,
        )
        .join("<br>")}</section>`
    : ""
}
<section class="card"><h2>Sales</h2>${
      data.sales.length
        ? `<div class="scroll"><table><thead><tr><th>Date</th><th>${isLink ? "Invoice" : "Order"}</th><th>Code</th><th class="num">Amount</th><th class="num">You earn</th><th>Status</th></tr></thead><tbody>${data.sales
            .map(
              (sale) =>
                `<tr><td>${day(sale.day)}</td><td>${esc(sale.orderId)}</td><td>${esc(sale.code)}</td><td class="num">${money(sale.amount)}</td><td class="num">${sale.commission === null ? "" : money(sale.commission)}</td><td>${saleStatus(sale)}</td></tr>`,
            )
            .join(
              "",
            )}</tbody></table></div>${data.sales.length === 100 ? `<p class="muted">Showing your 100 newest.</p>` : ""}`
        : `<p class="muted">No sales yet. They show up here once someone uses your ${isLink ? "link" : "code"}.</p>`
    }</section>
<section class="card"><h2>Payments</h2>${
      data.payments.length
        ? `<ul>${data.payments
            .map(
              (p) =>
                `<li>${day(p.paidOn)}: <strong>${money(p.amount)}</strong>${p.method ? ` by ${esc(p.method)}` : ""}${p.reference ? `, reference ${esc(p.reference)}` : ""}${paymentDetails(p, data.currency)}</li>`,
            )
            .join("")}</ul>`
        : `<p class="muted">No payments yet.</p>`
    }</section>
${
  offer && active && signed && !starting
    ? `<section class="card"><h2>Partner With Omni Too</h2><p>Omni makes the software behind this dashboard, and it has its own partner program. ${esc(omniOfferText(offer))}</p><br><p><a class="button plain" href="${esc(offer.url)}">Ask to Join</a></p></section>`
    : ""
}
${
  active
    ? `<section class="card" id="code"><h2>Change Your Code</h2>${errorBox(codeError)}${
        open
          ? `<p>You asked for <strong>${esc(open.code)}</strong>. We'll review it, and it shows up here once it's ready. Keep using your current code until then.</p><br>`
          : data.codeRequest?.status === "declined"
            ? `<p>We couldn't give you ${esc(data.codeRequest.code)}. You can ask for another one.</p><br>`
            : ""
      }${settingUp.length ? `<p>${settingUp.map((c) => `<strong>${esc(c.code)}</strong>`).join(", ")} is being set up. Keep using your current code until it shows up here.</p><br>` : ""}<p>Your old code keeps working and earning, so ${isLink ? "links" : "links and codes"} you already posted still count. Once the new one is ready, use it in new posts, and update your bio and pinned posts when you can.</p>${older.length ? `<p class="muted">Still working: ${older.map(esc).join(", ")}</p>` : ""}<br>
<form method="post" action="/code"><div class="row"><div><label for="wanted">${open ? "Ask for a different one" : "New code"}</label><input id="wanted" name="code" minlength="2" maxlength="20" pattern="[A-Za-z0-9]+" title="Letters and digits only" autocomplete="off" required></div><button>Ask for this code</button></div></form></section>`
    : ""
}
${data.agreement ? `<section class="card"><h2>Your Agreement</h2>${data.agreement.signedOn ? `<p class="muted">Signed ${day(data.agreement.signedOn)}</p>` : ""}<details><summary>Read it</summary><br><pre>${esc(data.agreement.text)}</pre></details></section>` : ""}`,
    true,
  );
};
