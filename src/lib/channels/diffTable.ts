import { optionsLabel } from "./variants";

import type { ProductImportPlan } from "lib/productImport/plan";
import type { PushPlan } from "./push";
import type { FieldChange, ReconcilePlan } from "./reconcile";

const MAX_CELL = 48;

/** A value as a short single-line table cell */
const formatCell = (value: unknown): string => {
  if (value === null || value === undefined || value === "") return "-";
  const text = Array.isArray(value)
    ? value.join(", ")
    : typeof value === "object"
      ? JSON.stringify(value)
      : String(value);
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > MAX_CELL ? `${line.slice(0, MAX_CELL - 3)}...` : line;
};

/** A plain-text table with padded columns */
export const renderTable = (headers: string[], rows: string[][]): string => {
  const widths = headers.map((header, i) =>
    Math.max(header.length, ...rows.map((row) => (row[i] ?? "").length)),
  );
  const line = (cells: string[]) =>
    cells
      .map((cell, i) => cell.padEnd(widths[i]!))
      .join("  ")
      .trimEnd();

  return [
    line(headers),
    line(widths.map((width) => "-".repeat(width))),
    ...rows.map(line),
  ].join("\n");
};

const fieldRows = (changes: FieldChange[]) =>
  changes.map(({ field, from, to }) => [
    field,
    formatCell(from),
    formatCell(to),
  ]);

const indent = (text: string) =>
  text
    .split("\n")
    .map((line) => `    ${line}`)
    .join("\n");

/** A reconcile plan as a readable block: product fields, link, variants */
export const formatReconcilePlan = (plan: ReconcilePlan): string => {
  const lines = [
    `${plan.action.toUpperCase()}  ${plan.title} (${plan.externalId})`,
  ];

  if (plan.productChanges.length > 0) {
    lines.push(
      indent(
        renderTable(
          ["Field", "Mantle now", "From channel"],
          fieldRows(plan.productChanges),
        ),
      ),
    );
  }

  if (plan.linkChanges.length > 0) {
    lines.push(`    Link metadata: ${plan.linkChanges.join(", ")}`);
  }

  const variantRows = plan.variants
    .filter((v) => v.kind !== "unchanged")
    .map((variant) => {
      const label = optionsLabel(variant.options);
      if (variant.kind === "create") {
        const { sku, price, quantity, isActive } = variant.values;
        return [
          "create",
          label,
          formatCell(sku),
          price === null ? "(product)" : formatCell(price),
          String(quantity),
          isActive ? "yes" : "no",
        ];
      }
      if (variant.kind === "update") {
        return [
          "update",
          label,
          variant.changes
            .map(
              (c) => `${c.field}: ${formatCell(c.from)} -> ${formatCell(c.to)}`,
            )
            .join("; "),
          "",
          "",
          "",
        ];
      }
      return ["not on channel", label, "", "", "", ""];
    });

  if (variantRows.length > 0) {
    lines.push(
      indent(
        renderTable(
          ["Variant", "Options", "SKU", "Price", "Qty", "Active"],
          variantRows,
        ),
      ),
    );
  }

  for (const warning of plan.warnings) lines.push(`    ! ${warning}`);

  return lines.join("\n");
};

/** A push plan as a readable block: listing fields, then inventory */
export const formatPushPlan = (label: string, plan: PushPlan): string => {
  const hasChanges = plan.listingUpdate !== null || plan.inventory !== null;
  const lines = [
    `${hasChanges ? "PUSH" : "UNCHANGED"}  ${label} (${plan.externalId})`,
  ];

  if (plan.listingChanges.length > 0) {
    lines.push(
      indent(
        renderTable(
          ["Field", "Channel now", "From Mantle"],
          fieldRows(plan.listingChanges),
        ),
      ),
    );
  }

  if (plan.inventoryChanges.length > 0) {
    lines.push(
      indent(
        renderTable(
          ["Variant", "Options", "Changes"],
          plan.inventoryChanges.map((change) => [
            change.change,
            optionsLabel(change.options),
            change.fields
              .map(
                (f) =>
                  `${f.field}: ${formatCell(f.from)} -> ${formatCell(f.to)}`,
              )
              .join("; "),
          ]),
        ),
      ),
    );
  } else if (plan.inventory !== null) {
    lines.push("    Inventory rewritten (forced)");
  }

  for (const warning of plan.warnings) lines.push(`    ! ${warning}`);

  return lines.join("\n");
};

/** A product import plan as a readable block: product fields, variants, problems */
export const formatProductImportPlan = (plan: ProductImportPlan): string => {
  const lines = [`${plan.action.toUpperCase()}  ${plan.name} (${plan.sku})`];

  if (plan.action === "create") {
    const rows = Object.entries(plan.values)
      .filter(
        ([field]) =>
          field !== "sku" && field !== "name" && field !== "listingTemplateId",
      )
      .map(([field, value]) => [field, formatCell(value)]);
    if (plan.listingTemplate)
      rows.push(["listingTemplate", plan.listingTemplate]);
    if (rows.length > 0)
      lines.push(indent(renderTable(["Field", "Value"], rows)));
  } else if (plan.changes.length > 0) {
    lines.push(
      indent(
        renderTable(
          ["Field", "Mantle now", "From manifest"],
          fieldRows(plan.changes),
        ),
      ),
    );
  }

  const variantRows = plan.variants
    .filter((variant) => variant.kind !== "unchanged")
    .map((variant) => {
      const label = optionsLabel(variant.options);
      if (variant.kind === "create") {
        const { sku, price, quantity } = variant.values;
        return [
          "create",
          label,
          formatCell(sku),
          price === undefined || price === null
            ? "(product)"
            : formatCell(price),
          String(quantity ?? 0),
        ];
      }
      return [
        "update",
        label,
        variant.kind === "update"
          ? variant.changes
              .map(
                (c) =>
                  `${c.field}: ${formatCell(c.from)} -> ${formatCell(c.to)}`,
              )
              .join("; ")
          : "",
        "",
        "",
      ];
    });

  if (variantRows.length > 0) {
    lines.push(
      indent(
        renderTable(["Variant", "Options", "SKU", "Price", "Qty"], variantRows),
      ),
    );
  }

  if (plan.untouchedVariants.length > 0) {
    lines.push(
      `    Not in the manifest, left as is: ${plan.untouchedVariants.join(", ")}`,
    );
  }
  for (const warning of plan.warnings) lines.push(`    ! ${warning}`);
  for (const error of plan.errors) lines.push(`    x ${error}`);

  return lines.join("\n");
};
