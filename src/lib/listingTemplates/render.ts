import type {
  ListingChannelDefaults,
  SelectListingTemplate,
} from "lib/db/schema/listingTemplate.table";
import type { SelectProduct } from "lib/db/schema/product.table";

/** Everything between a pair of double braces, e.g. `{{ sign }}` */
const PLACEHOLDER = /\{\{([^{}]*)\}\}/g;

/** A listing template's copy that the product does not fill */
export class ListingTemplateError extends Error {
  /** Every placeholder key the product has no value for */
  readonly missing: string[];

  constructor(templateName: string, missing: string[]) {
    super(
      `Listing template "${templateName}" needs ${missing.map((key) => `{{${key}}}`).join(", ")}, which the product does not set`,
    );
    this.name = "ListingTemplateError";
    this.missing = missing;
  }
}

/** A product's listing copy, rendered from its template */
export type RenderedListing = {
  description: string;
  /** The product's own tags, then the template's, trimmed and deduplicated */
  tags: string[];
  /** The template's materials, or null when it sets none */
  materials: string[] | null;
  channelDefaults: ListingChannelDefaults;
};

type TemplateProduct = Pick<
  SelectProduct,
  "name" | "description" | "templateFields" | "tags"
>;

type ListingTemplate = Pick<
  SelectListingTemplate,
  "name" | "description" | "tags" | "materials" | "channelDefaults"
>;

const strings = (value: unknown): string[] =>
  Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];

/** Trim, drop empty ones, and keep the first of any that differ only in case */
const dedupeTags = (tags: string[]): string[] => {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of tags) {
    const tag = raw.trim();
    const key = tag.toLowerCase();
    if (tag.length === 0 || seen.has(key)) continue;
    seen.add(key);
    result.push(tag);
  }
  return result;
};

/**
 * Placeholder values for a product: `name`, `description` and every key in
 * `template_fields` (the first two always win). A blank value counts as none
 */
const valuesOf = (product: TemplateProduct): Map<string, string> => {
  const values = new Map<string, string>();
  const fields =
    product.templateFields && typeof product.templateFields === "object"
      ? product.templateFields
      : {};
  for (const [key, value] of Object.entries(fields)) {
    if (typeof value === "string" && value.trim().length > 0) {
      values.set(key, value);
    }
  }
  values.set("name", product.name);
  if (product.description?.trim()) {
    values.set("description", product.description);
  } else {
    values.delete("description");
  }
  return values;
};

/**
 * Render a product's listing copy from a template. Placeholders are
 * `{{key}}`, whitespace inside the braces allowed, looked up by exact key;
 * there are no conditionals or loops (one template per kind of product
 * instead). A placeholder without a value throws a ListingTemplateError
 * naming every missing key, so a listing never ships with a hole
 */
export const renderListing = ({
  product,
  template,
}: {
  product: TemplateProduct;
  template: ListingTemplate;
}): RenderedListing => {
  const values = valuesOf(product);
  const missing = new Set<string>();

  const render = (text: string): string =>
    text.replace(PLACEHOLDER, (placeholder, rawKey: string) => {
      const value = values.get(rawKey.trim());
      if (value === undefined) {
        missing.add(rawKey.trim());
        return placeholder;
      }
      return value;
    });

  const description = render(template.description);
  const templateTags = strings(template.tags).map(render);

  if (missing.size > 0) {
    throw new ListingTemplateError(template.name, [...missing]);
  }

  return {
    description,
    tags: dedupeTags([...strings(product.tags), ...templateTags]),
    materials: Array.isArray(template.materials)
      ? strings(template.materials)
      : null,
    channelDefaults:
      template.channelDefaults && typeof template.channelDefaults === "object"
        ? template.channelDefaults
        : {},
  };
};

/**
 * The rendered listing of a product that names a template, or null for one
 * that does not. Throws when the named template was not loaded with the
 * product (deleted meanwhile, or another workspace's), since pushing the
 * product's own intro as its whole description would cut the listing short
 */
export const renderProductListing = (
  product: TemplateProduct &
    Pick<SelectProduct, "organizationId" | "listingTemplateId">,
  template: SelectListingTemplate | null | undefined,
): RenderedListing | null => {
  if (!product.listingTemplateId) return null;
  if (
    !template ||
    template.id !== product.listingTemplateId ||
    template.organizationId !== product.organizationId
  ) {
    throw new Error("The product's listing template is not in its workspace");
  }
  return renderListing({ product, template });
};

/** The shop section name a template places listings in on `provider` */
export const templateSection = (
  template: Pick<SelectListingTemplate, "channelDefaults"> | null | undefined,
  provider: string,
): string | null => {
  const section = template?.channelDefaults?.[provider]?.shopSection;
  return typeof section === "string" && section.trim().length > 0
    ? section.trim()
    : null;
};
