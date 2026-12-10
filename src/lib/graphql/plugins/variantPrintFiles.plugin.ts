import { jsonPgSmartTags } from "postgraphile/utils";

/**
 * Variant print files (STL), TEMPORARY until Foundry.
 *
 * Foundry becomes the home for model files; once it can hold them, these
 * fields are replaced by a reference to a Foundry model version and the files
 * move there. See plans/2026-12-10-matterforge-model-files-roadmap.md and
 * lib/printFiles.
 *
 * The print file columns are read-only over GraphQL: only
 * `bun print-files:upload` writes them, together with the file it uploads.
 * The object key is hidden (a storage detail): members download the file from
 * `GET /print-files/:variantId` with their access token (lib/printFiles).
 * `supplier_file_id` stays editable so the supplier's id can be recorded by
 * hand once a file is uploaded there
 */

/** Appended to every print file description */
const TEMPORARY =
  "Temporary until Foundry, which becomes the home for model files (plans/2026-12-10-matterforge-model-files-roadmap.md).";

const SERVER_ONLY = {
  behavior: "-attribute:insert -attribute:update",
} as const;

const describe = (description: string) => ({
  tags: SERVER_ONLY,
  description: `${description} ${TEMPORARY}`,
});

const VariantPrintFileTagsPlugin = jsonPgSmartTags(
  {
    version: 1,
    config: {
      attribute: {
        "product_variant.print_file_key": { tags: { behavior: "-*" } },
        "product_variant.print_file_sha256": describe(
          "Lowercase hex SHA-256 of the variant's print file (STL). Members download the file from GET /print-files/:variantId with their access token.",
        ),
        "product_variant.print_file_size_bytes": describe(
          "Size of the variant's print file in bytes.",
        ),
        "product_variant.print_file_name": describe(
          "Original filename of the variant's print file.",
        ),
        "product_variant.print_file_uploaded_at": describe(
          "When the variant's current print file was uploaded.",
        ),
        "product_variant.supplier_file_id": {
          description: `The manufacturing supplier's id for the current print file (the Slant 3D file id). Cleared when the print file changes. Not the supplier SKU, which names the variant itself. ${TEMPORARY}`,
        },
      },
    },
  },
  null,
  { name: "VariantPrintFileTagsPlugin" },
);

export default VariantPrintFileTagsPlugin;
