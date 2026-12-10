import { EXPORTABLE } from "graphile-export";
import { gql, makeExtendSchemaPlugin } from "graphile-utils";
import { loadOne, object } from "postgraphile/grafast";

import type { Step } from "postgraphile/grafast";

interface ProductStep {
  get: (attr: string) => Step;
}

/** The product columns a listing renders from */
type ProductSpec = {
  listingTemplateId: string | null;
  organizationId: string;
  name: string;
  description: string | null;
  templateFields: Record<string, string>;
  tags: string[];
};

/**
 * Render each product's listing description from its template, loading the
 * templates of a whole batch at once. Null for a product without a template,
 * or one its template cannot be rendered for (a placeholder it does not fill,
 * or a template outside its workspace)
 */
const renderDescriptions = EXPORTABLE(
  () =>
    async (specs: readonly ProductSpec[]): Promise<Array<string | null>> => {
      const { inArray } = await import("drizzle-orm");
      const { dbPool } = await import("lib/db/db");
      const { listingTemplateTable } = await import("lib/db/schema");
      const { renderProductListing } = await import(
        "lib/listingTemplates/render"
      );

      const ids = [
        ...new Set(
          specs.flatMap((spec) =>
            spec.listingTemplateId ? [spec.listingTemplateId] : [],
          ),
        ),
      ];
      const templates =
        ids.length > 0
          ? await dbPool
              .select()
              .from(listingTemplateTable)
              .where(inArray(listingTemplateTable.id, ids))
          : [];
      const byId = new Map(
        templates.map((template) => [template.id, template]),
      );

      return specs.map((spec) => {
        if (!spec.listingTemplateId) return null;
        try {
          return (
            renderProductListing(spec, byId.get(spec.listingTemplateId))
              ?.description ?? null
          );
        } catch {
          return null;
        }
      });
    },
  [],
);

/**
 * `Product.renderedListingDescription`: the full listing copy a product's
 * channels get from its listing template, so apps and storefronts can show it.
 * Read-only; the product's own `description` stays its intro. The product row
 * is already scoped to the caller's workspaces, and a template from another
 * workspace never renders
 */
const ListingTemplatesPlugin = makeExtendSchemaPlugin({
  typeDefs: gql`
		extend type Product {
			"""
			The product's channel listing description rendered from its listing
			template. Null when the product has no template, or when the
			template uses a placeholder the product does not fill.
			"""
			renderedListingDescription: String
		}
	`,
  plans: {
    Product: {
      renderedListingDescription: EXPORTABLE(
        (loadOne, object, renderDescriptions) => ($product: unknown) => {
          const $row = $product as ProductStep;
          return loadOne(
            object({
              listingTemplateId: $row.get("listing_template_id"),
              organizationId: $row.get("organization_id"),
              name: $row.get("name"),
              description: $row.get("description"),
              templateFields: $row.get("template_fields"),
              tags: $row.get("tags"),
            }) as Step<ProductSpec>,
            renderDescriptions,
          );
        },
        [loadOne, object, renderDescriptions],
      ),
    },
  },
});

export default ListingTemplatesPlugin;
