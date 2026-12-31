import { HERALD_API_URL } from "lib/config/env.config";

/**
 * Minimal Herald client: check a workspace's API key, and hand Herald the key
 * it reads the workspace's Mantle people with
 */

/** A refused or failed Herald call, with its HTTP status when it had one */
export class HeraldError extends Error {
  readonly statusCode: number | undefined;

  constructor(message: string, statusCode?: number) {
    super(message);
    this.name = "HeraldError";
    this.statusCode = statusCode;
  }
}

/** The fetch Herald is called with; tests pass their own */
export type HeraldFetch = (url: string, init: RequestInit) => Promise<Response>;

const request = async <T>(
  apiKey: string,
  path: string,
  body: unknown,
  {
    method = "POST",
    fetchImpl = fetch,
  }: { method?: string; fetchImpl?: HeraldFetch } = {},
): Promise<T> => {
  const response = await fetchImpl(`${HERALD_API_URL}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });

  if (response.status === 401 || response.status === 403) {
    throw new HeraldError("Herald rejected the API key", response.status);
  }
  if (!response.ok) {
    throw new HeraldError(
      `Herald request failed (${response.status})`,
      response.status,
    );
  }

  return (await response.json()) as T;
};

const graphql = async <T>(
  apiKey: string,
  query: string,
  variables?: Record<string, unknown>,
): Promise<T> => {
  const result = await request<{ data?: T; errors?: { message: string }[] }>(
    apiKey,
    "/graphql",
    { query, variables },
  );
  if (result.errors?.length || !result.data) {
    const message = result.errors?.[0]?.message ?? "no data";
    throw new HeraldError(
      message === "Unauthorized"
        ? "Herald rejected the API key"
        : `Herald error: ${message}`,
      message === "Unauthorized" ? 401 : undefined,
    );
  }
  return result.data;
};

/** The verified domains this key may send from */
export const verifiedDomains = async (apiKey: string): Promise<string[]> => {
  const data = await graphql<{
    sendingDomains: { nodes: { domain: string; verified: boolean | null }[] };
  }>(apiKey, "{ sendingDomains { nodes { domain verified } } }");

  return data.sendingDomains.nodes
    .filter((domain) => domain.verified)
    .map((domain) => domain.domain);
};

/**
 * Give Herald the Mantle API base and a `people:read` key, so the workspace's
 * Herald audiences can read its Mantle people live. Replaces any key Herald
 * held before
 */
export const linkMantle = async (
  apiKey: string,
  mantle: { apiUrl: string; apiKey: string },
  fetchImpl?: HeraldFetch,
): Promise<void> => {
  const result = await request<{ connected?: boolean }>(
    apiKey,
    "/integrations/mantle",
    mantle,
    { method: "PUT", fetchImpl },
  );
  if (result.connected !== true) {
    throw new HeraldError("Herald did not accept the Mantle connection");
  }
};

/** One broadcast copy Herald sent to a Mantle person */
export interface HeraldEmailCopy {
  messageId: string;
  mantlePersonId: string;
  address: string;
  broadcastId: string | null;
  broadcastName: string | null;
  subject: string;
  state: string;
  sentAt: string;
  openedAt: string | null;
  openCount: number;
  clickedAt: string | null;
  repliedAt: string | null;
}

/**
 * One page of the email Herald sent the workspace's Mantle people, newest
 * first. Herald owns the email, so Mantle reads it here and keeps no copy
 */
export const emailActivity = async (
  apiKey: string,
  variables: {
    personId?: string | null;
    since?: string | null;
    first?: number;
    offset?: number;
  },
): Promise<{ copies: HeraldEmailCopy[]; hasMore: boolean }> =>
  (
    await graphql<{
      mantleEmailActivity: { copies: HeraldEmailCopy[]; hasMore: boolean };
    }>(
      apiKey,
      `query ($personId: String, $since: Datetime, $first: Int, $offset: Int) {
        mantleEmailActivity(personId: $personId, since: $since, first: $first, offset: $offset) {
          hasMore
          copies {
            messageId mantlePersonId address broadcastId broadcastName subject
            state sentAt openedAt openCount clickedAt repliedAt
          }
        }
      }`,
      variables,
    )
  ).mantleEmailActivity;

/** The longest audience name Herald is sent (names are unique per workspace) */
const MAX_AUDIENCE_NAME = 120;

/**
 * The Herald audience that reads one Mantle saved view (or every contact when
 * `viewId` is null), creating it the first time. Herald owns composing and
 * sending, so Mantle starts an email by handing Herald this audience
 */
export const outreachAudience = async (
  apiKey: string,
  { viewId, name }: { viewId: string | null; name: string },
): Promise<{ id: string; created: boolean }> => {
  const found = await graphql<{
    audiences: { nodes: { rowId: string }[] };
  }>(
    apiKey,
    `query ($filter: AudienceFilter!) {
      audiences(filter: $filter, first: 1, orderBy: CREATED_AT_ASC) { nodes { rowId } }
    }`,
    {
      filter: {
        source: { equalTo: "mantle" },
        sourceRef: viewId ? { equalTo: viewId } : { isNull: true },
      },
    },
  );
  const existing = found.audiences.nodes[0];
  if (existing) return { id: existing.rowId, created: false };

  // a name another audience already has gets a number, as people do by hand
  const taken = new Set(
    (
      await graphql<{ audiences: { nodes: { name: string }[] } }>(
        apiKey,
        "{ audiences { nodes { name } } }",
      )
    ).audiences.nodes.map((audience) => audience.name),
  );
  const base = name.trim().slice(0, MAX_AUDIENCE_NAME) || "Mantle contacts";
  let candidate = base;
  for (let n = 2; taken.has(candidate); n++) candidate = `${base} ${n}`;

  const data = await graphql<{ createAudience: { audienceId: string } }>(
    apiKey,
    `mutation ($input: CreateAudienceInput!) {
      createAudience(input: $input) { audienceId }
    }`,
    {
      input: {
        name: candidate,
        source: "mantle",
        ...(viewId ? { sourceRef: viewId } : {}),
      },
    },
  );
  return { id: data.createAudience.audienceId, created: true };
};

/** One transactional email, as Herald sends it (no marketing footer) */
export interface HeraldEmail {
  to: string;
  from: string;
  replyTo?: string;
  subject: string;
  html: string;
  text: string;
  /** Files sent with it, their content in base64 */
  attachments?: { filename: string; content: string; contentType?: string }[];
}

/** Send one transactional email from the workspace's Herald, returning its message id */
export const sendEmail = async (
  apiKey: string,
  email: HeraldEmail,
): Promise<string> =>
  (
    await graphql<{ sendMessage: { messageId: string } }>(
      apiKey,
      `mutation ($input: SendMessageInput!) {
        sendMessage(input: $input) { messageId }
      }`,
      { input: { ...email, bodyFormat: "html" } },
    )
  ).sendMessage.messageId;

/** An email template, as Herald keeps it for the workspace's editor */
export interface HeraldTemplate {
  name: string;
  subject: string;
  html: string;
  text: string;
}

/**
 * The workspace's Herald template with this name, creating it the first
 * time. An existing one is left as it is, so the owner's edits in Herald are
 * kept. Creating a template sends nothing
 */
export const ensureTemplate = async (
  apiKey: string,
  template: HeraldTemplate,
): Promise<{ id: string; created: boolean }> => {
  const found = await graphql<{
    templates: { nodes: { rowId: string }[] };
  }>(
    apiKey,
    `query ($filter: TemplateFilter!) {
      templates(filter: $filter, first: 1) { nodes { rowId } }
    }`,
    { filter: { name: { equalTo: template.name } } },
  );
  const existing = found.templates.nodes[0];
  if (existing) return { id: existing.rowId, created: false };

  const data = await graphql<{ createTemplate: { templateId: string } }>(
    apiKey,
    `mutation ($input: CreateTemplateInput!) {
      createTemplate(input: $input) { templateId }
    }`,
    { input: template },
  );
  return { id: data.createTemplate.templateId, created: true };
};
