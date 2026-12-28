import { readFileSync } from "node:fs";

import { cors } from "@elysiajs/cors";
import { yoga } from "@elysiajs/graphql-yoga";
import { useOpenTelemetry } from "@envelop/opentelemetry";
import { useParserCache } from "@envelop/parser-cache";
import { useValidationCache } from "@envelop/validation-cache";
import { useDisableIntrospection } from "@graphql-yoga/plugin-disable-introspection";
import { trace } from "@opentelemetry/api";
import { sql } from "drizzle-orm";
import { Elysia } from "elysia";
import { useGrafast } from "grafast/envelop";
import { makeSchema } from "postgraphile";

import { startOrderPoller } from "lib/channels/orderPoller";
import appConfig from "lib/config/app.config";
import {
  CORS_ALLOWED_ORIGINS,
  PORT,
  isDevEnv,
  isProdEnv,
} from "lib/config/env.config";
import graphilePreset from "lib/config/graphile.config";
import { dbPool, pgPool } from "lib/db/db";
import createGraphqlContext from "lib/graphql/createGraphqlContext";
import {
  armorPlugin,
  authenticationPlugin,
  useSafeQueryErrors,
} from "lib/graphql/plugins";
import idpWebhook from "lib/idp/idpWebhook";
import safeYogaLogger from "lib/logging/safeYogaLogger";
import { maintenanceMiddleware } from "lib/middleware/maintenance";
import haloPartnersWebhook from "lib/partners/haloPartnersWebhook";
import keystoneConnect from "lib/partners/keystoneConnect";
import omniPartnersWebhook from "lib/partners/omniPartnersWebhook";
import partnerPortalRoutes from "lib/partners/portalRoutes";
import { startPartnerScheduler } from "lib/partners/scheduler";
import signetWebhook from "lib/partners/signetWebhook";
import heraldOptOutWebhook from "lib/people/heraldOptOutWebhook";
import keystoneEventsWebhook from "lib/people/keystoneEventsWebhook";
import peopleApi from "lib/people/peopleApi";
import printFileDownloadRoute from "lib/printFiles/downloadRoute";
import registerEventSchemas from "lib/providers/eventSchemas";

const commit = (() => {
  try {
    return readFileSync("/app/.git-sha", "utf-8").trim();
  } catch {
    return "unknown";
  }
})();

/**
 * Elysia server.
 */
const app = new Elysia()
  // Partner dashboards, on each company's own address. First, so nothing else
  // here answers on those hosts
  .use(partnerPortalRoutes())
  .onAfterHandle(({ set }) => {
    set.headers["X-Content-Type-Options"] = "nosniff";
    set.headers["X-Frame-Options"] = "DENY";
    set.headers["X-XSS-Protection"] = "1; mode=block";
    set.headers["Referrer-Policy"] = "strict-origin-when-cross-origin";
  })
  .use(maintenanceMiddleware)
  .use(
    cors({
      origin: CORS_ALLOWED_ORIGINS?.split(",") ?? [],
      methods: ["GET", "POST", "OPTIONS"],
    }),
  )
  .get("/health", () => ({
    status: "ok",
    timestamp: Date.now(),
    service: appConfig.name,
    commit,
  }))
  .get("/ready", async ({ set }) => {
    try {
      await dbPool.execute(sql`SELECT 1`);

      return {
        status: "ready",
        database: "connected",
        timestamp: Date.now(),
      };
    } catch {
      set.status = 503;
      return {
        status: "not ready",
        database: "disconnected",
        timestamp: Date.now(),
      };
    }
  })
  // Gatekeeper identity events (a deleted workspace's data goes with it)
  .use(idpWebhook)
  // Herald delivery and engagement events for campaign emails
  // Herald opt-outs from Mantle-backed audiences withdraw email consent, and
  // confirmed Keystone newsletter subscribers join people (when turned on)
  .use(heraldOptOutWebhook)
  // Keystone site form senders join people (when turned on)
  .use(keystoneEventsWebhook)
  // Signet onboarding requests a partner signed (or that were voided)
  .use(signetWebhook)
  // Omni's own partner program: referred sign-ups and their paid and
  // refunded invoices (only in the workspace OMNI_PARTNERS_ORGANIZATION_ID names)
  .use(omniPartnersWebhook)
  // Halo store orders that used a partner's code, and their cancels and
  // refunds (in the program naming the order's store)
  .use(haloPartnersWebhook)
  // A workspace's people for machine readers holding a workspace API key
  .use(peopleApi)
  // Keystone connecting a partner's own site to the products picked for them
  .use(keystoneConnect)
  // Variant print files for workspace members (TEMPORARY until Foundry)
  .use(printFileDownloadRoute);

const { schema } = await makeSchema(graphilePreset);

app.use(
  yoga({
    schema,
    context: createGraphqlContext,
    graphiql: isDevEnv,
    // without the messages of the errors it masks
    logging: safeYogaLogger,
    plugins: [
      ...armorPlugin,
      authenticationPlugin,
      isProdEnv && useDisableIntrospection(),
      // before the trace records errors
      useSafeQueryErrors(),
      // Variables and results carry customer records (contacts, invoices,
      // the workspace profile), so they stay out of traces
      // Record operation names and timing only: variables, results, the
      // document, and resolver args carry secrets and personal data. The global
      // provider is passed so spans never fall back to the plugin's console
      // exporter, which prints them into the logs
      useOpenTelemetry(
        { variables: false, result: false, document: false, resolvers: false },
        trace.getTracerProvider(),
      ),
      useParserCache(),
      useValidationCache(),
      useGrafast(),
    ],
  }),
);

app.listen({
  port: PORT,
  tls: isDevEnv
    ? {
        key: Bun.file("key.pem"),
        cert: Bun.file("cert.pem"),
      }
    : undefined,
});

// Pull new paid orders from connected sales channels
startOrderPoller();
// Approve partner commissions past their hold, daily
startPartnerScheduler();
registerEventSchemas();

// biome-ignore lint/suspicious/noConsole: startup banner
console.log(
  `🦊 ${appConfig.name} Elysia server running at ${app.server?.url.toString().slice(0, -1)}`,
);
// biome-ignore lint/suspicious/noConsole: startup banner
console.log(
  `🧘 ${appConfig.name} GraphQL Yoga API running at ${app.server?.url}graphql`,
);

/**
 * Graceful shutdown handler.
 */
const shutdown = async (signal: string) => {
  // biome-ignore lint/suspicious/noConsole: shutdown lifecycle
  console.log(`[Server] Received ${signal}, shutting down gracefully...`);
  app.stop();
  await pgPool.end();
  // biome-ignore lint/suspicious/noConsole: shutdown lifecycle
  console.log("[Server] Shutdown complete");
  process.exit(0);
};

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
