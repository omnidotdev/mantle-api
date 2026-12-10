/**
 * @file Push Mantle products to their sales channel listings (Mantle to channel).
 *
 * For each product linked to a connected channel: listing fields (title,
 * description, tags, materials, shop section) through the listing, and price,
 * SKU and quantity per variant through the inventory. Active products flagged
 * for a channel (in `channels`) with no listing there yet become drafts, never
 * published.
 *
 * A product with a listing template is pushed with the template's rendered
 * copy (lib/listingTemplates), into the shop section the template names. A
 * template the product cannot fill fails that product only. A missing shop
 * section is created on `--apply` when the connection may create sections,
 * else reported as a warning.
 *
 * A dry run (the default) prints the diff and writes nothing to the channel or
 * the catalog; `--apply` writes it. A refreshed OAuth token is saved either
 * way.
 *
 * Usage:
 *   bun sync:channels <organizationId>
 *   bun sync:channels <organizationId> --channel etsy
 *   bun sync:channels <organizationId> --apply
 *   bun sync:channels <organizationId> --apply --force   # rewrite even when equal
 */

import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";

import { getProvider } from "lib/channels";
import { formatPushPlan, renderTable } from "lib/channels/diffTable";
import { buildDraft } from "lib/channels/draft";
import { describeError } from "lib/channels/errors";
import { SYNC_FIELDS, planPush } from "lib/channels/push";
import { createSectionResolver } from "lib/channels/sections";
import {
  insertLink,
  loadConnections,
  loadLinkedProducts,
  loadUnlinkedProducts,
  markSynced,
  refreshConnection,
} from "lib/channels/store";
import { optionsLabel } from "lib/channels/variants";
import * as schema from "lib/db/schema";
import {
  renderProductListing,
  templateSection,
} from "lib/listingTemplates/render";

import type { SyncField } from "lib/channels/push";
import type { SectionResolver } from "lib/channels/sections";
import type { ChannelProvider } from "lib/channels/types";
import type { SelectChannelConnection } from "lib/db/schema/channelConnection.table";

// -- CLI args -----------------------------------------------------------------

const args = process.argv.slice(2);
const organizationId = args.find((a) => !a.startsWith("--"));
const shouldApply = args.includes("--apply");
const force = args.includes("--force");
const channelFlagIdx = args.indexOf("--channel");
const channelFilter =
  channelFlagIdx !== -1 ? args[channelFlagIdx + 1] : undefined;

if (!organizationId) {
  console.error(
    "Usage: bun sync:channels <organizationId> [--channel <name>] [--apply] [--force]",
  );
  process.exit(1);
}

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  console.error("DATABASE_URL is required");
  process.exit(1);
}

const pgPool = new Pool({ connectionString: databaseUrl });
const db = drizzle({ client: pgPool, schema, casing: "snake_case" });

// -- Sync ---------------------------------------------------------------------

type Stats = {
  pushed: number;
  unchanged: number;
  drafts: number;
  failed: number;
};

const syncLinked = async (
  provider: ChannelProvider,
  connection: SelectChannelConnection,
  sections: SectionResolver,
  stats: Stats,
) => {
  const syncFields = connection.syncConfig.syncFields ?? [...SYNC_FIELDS];
  const overrides = connection.syncConfig.fieldOverrides ?? {};
  const isSynced = (field: SyncField) =>
    syncFields.includes(field) && overrides[field] !== provider.name;

  const linked = await loadLinkedProducts(db, organizationId, provider.name);

  for (const [externalId, { product, link, variants, template }] of linked) {
    try {
      // Render first, so a product its template cannot fill fails before a
      // shop section is created for it
      const rendered = renderProductListing(product, template);
      const sectionName =
        rendered && isSynced("section")
          ? templateSection(template, provider.name)
          : null;
      const section = sectionName
        ? await sections.resolve(sectionName)
        : undefined;

      const listing = await provider.getListing(connection, externalId);
      const inventory = await provider.getInventory(connection, externalId);
      const plan = planPush({
        product,
        variants,
        linkMetadata: link.metadata ?? {},
        listing,
        inventory,
        isSynced,
        force,
        template,
        maxTags: provider.maxTags,
        section,
        sectionNames: sections.names(),
      });

      console.info(`${formatPushPlan(product.name, plan)}\n`);

      if (!plan.listingUpdate && !plan.inventory) {
        stats.unchanged++;
        continue;
      }
      stats.pushed++;
      if (!shouldApply) continue;

      if (plan.listingUpdate) {
        await provider.updateListing(connection, plan.listingUpdate);
      }
      if (plan.inventory) {
        await provider.updateInventory(
          connection,
          externalId,
          plan.inventory,
          link.metadata ?? {},
        );
      }
    } catch (err) {
      console.error(
        `FAIL  ${product.name} (${externalId}): ${describeError(err)}\n`,
      );
      stats.failed++;
    }
  }

  return [...linked.values()].map(({ link }) => link.metadata ?? {});
};

const createDrafts = async (
  provider: ChannelProvider,
  connection: SelectChannelConnection,
  sections: SectionResolver,
  linkMetadata: Array<Record<string, unknown>>,
  stats: Stats,
) => {
  const unlinked = await loadUnlinkedProducts(
    db,
    organizationId,
    provider.name,
  );

  for (const { product, variants, template } of unlinked) {
    try {
      const { draft, inherited, section, warnings } = buildDraft({
        product,
        variants,
        listingDefaults: connection.syncConfig.listingDefaults,
        linkMetadata,
        provider: provider.name,
        template,
        maxTags: provider.maxTags,
      });

      const missing = provider.missingDraftFields(draft.metadata);
      console.info(`DRAFT  ${product.name} (new ${provider.name} listing)`);
      console.info(
        `    ${renderTable(
          ["Options", "SKU", "Price", "Qty", "Active"],
          draft.variants.map((v) => [
            optionsLabel(v.options),
            v.sku ?? "-",
            v.price.toFixed(2),
            String(v.quantity),
            v.isActive ? "yes" : "no",
          ]),
        ).replaceAll("\n", "\n    ")}`,
      );
      if (inherited.length > 0) {
        console.info(
          `    Inherited from existing listings: ${inherited.join(", ")}`,
        );
      }
      for (const warning of warnings) console.info(`    ! ${warning}`);
      if (missing.length > 0) {
        console.info(
          `    ! Missing ${missing.join(", ")}; set them in the connection's syncConfig.listingDefaults or the listing template's channel defaults\n`,
        );
        stats.failed++;
        continue;
      }
      if (section) {
        const resolved = await sections.resolve(section);
        if (resolved.id !== null) {
          draft.sectionId = resolved.id;
          console.info(`    Section: ${section}`);
        } else if (resolved.unresolved) {
          console.info(`    ! ${resolved.unresolved}`);
        }
      }
      console.info("");

      stats.drafts++;
      if (!shouldApply) continue;

      const { externalId, url } = await provider.createListing(
        connection,
        draft,
      );
      await insertLink(db, product.id, provider.name, externalId, {
        ...draft.metadata,
        title: draft.title,
        state: "draft",
        ...(url ? { url } : {}),
      });
      console.info(`    Created draft ${externalId}\n`);
    } catch (err) {
      console.error(`FAIL  ${product.name} (draft): ${describeError(err)}\n`);
      stats.failed++;
    }
  }
};

const main = async () => {
  const connections = await loadConnections(db, organizationId, channelFilter);
  if (connections.length === 0) {
    console.info("No active channel connections found");
    return;
  }

  console.info(
    `${shouldApply ? "Applying" : "Dry run"}: workspace ${organizationId}\n`,
  );

  const summary = new Map<string, Stats>();

  for (const stored of connections) {
    const stats: Stats = { pushed: 0, unchanged: 0, drafts: 0, failed: 0 };
    summary.set(stored.provider, stats);

    const provider = getProvider(stored.provider);
    if (!provider) {
      console.error(`No provider registered for "${stored.provider}"`);
      stats.failed++;
      continue;
    }

    let connection: SelectChannelConnection;
    try {
      connection = await refreshConnection(db, provider, stored);
    } catch (err) {
      console.error(
        `Token refresh failed for ${stored.provider}: ${describeError(err)}`,
      );
      stats.failed++;
      continue;
    }

    // A dry run never creates a shop section
    const sections = createSectionResolver({
      provider,
      connection,
      create: shouldApply,
    });
    const linkMetadata = await syncLinked(
      provider,
      connection,
      sections,
      stats,
    );
    await createDrafts(provider, connection, sections, linkMetadata, stats);

    if (shouldApply) await markSynced(db, connection.id);
  }

  console.info("--- Summary ---");
  for (const [name, stats] of summary) {
    console.info(
      `  ${name}: ${stats.pushed} to push, ${stats.unchanged} unchanged, ${stats.drafts} draft(s) to create, ${stats.failed} failed`,
    );
  }
  if (!shouldApply) {
    console.info("Dry run: nothing written. Re-run with --apply to write.");
  }

  if ([...summary.values()].some((stats) => stats.failed > 0)) {
    process.exitCode = 1;
  }
};

main()
  .catch((err) => {
    console.error(`Sync failed: ${describeError(err)}`);
    process.exitCode = 1;
  })
  .finally(() => pgPool.end());
