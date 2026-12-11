import { describe, expect, test } from "bun:test";

import {
  parseSupplierFileIds,
  pickFilesBySku,
  planPrintFileUploads,
} from "lib/printFiles/plan";
import {
  printFileKey,
  readPrintFileStorageConfig,
  workspacePrintFilePrefix,
} from "lib/printFiles/storage";

import type { LocalPrintFile, PlannerVariant } from "lib/printFiles/plan";

const ORG = "org-mf";
const VARIANT = "0b9c6f7e-8a51-4c1c-9b3a-2f0c1d2e3f40";
const SHA_A = "a".repeat(64);
const SHA_B = "b".repeat(64);

const file = (sku: string, sha256 = SHA_A, path = `/models/${sku}.stl`): LocalPrintFile => ({
  sku,
  path,
  fileName: `${sku}.stl`,
  sha256,
  sizeBytes: 100,
});

const variant = (overrides: Partial<PlannerVariant> = {}): PlannerVariant => ({
  id: VARIANT,
  organizationId: ORG,
  sku: "3DP-WALL-BEE",
  label: "Bee",
  printFileKey: null,
  printFileSha256: null,
  supplierFileId: null,
  ...overrides,
});

describe("print file keys", () => {
  test("are scoped to the workspace and variant, and named by content", () => {
    expect(printFileKey(ORG, VARIANT, SHA_A)).toBe(`${ORG}/variants/${VARIANT}/${SHA_A}.stl`);
  });

  test("refuse segments that could escape their prefix", () => {
    expect(() => printFileKey("", VARIANT, SHA_A)).toThrow();
    expect(() => printFileKey("org/../other", VARIANT, SHA_A)).toThrow();
    expect(() => printFileKey(ORG, "a/b", SHA_A)).toThrow();
    expect(() => printFileKey(ORG, VARIANT, "not-a-sha")).toThrow();
    expect(workspacePrintFilePrefix("org/x")).toBeNull();
    expect(workspacePrintFilePrefix(ORG)).toBe(`${ORG}/`);
  });
});

describe("print file storage config", () => {
  test("is disabled unless every bucket setting is present", () => {
    expect(readPrintFileStorageConfig({})).toBeUndefined();
    expect(
      readPrintFileStorageConfig({
        PRINT_FILES_S3_ENDPOINT: "http://s3",
        PRINT_FILES_S3_BUCKET: "mantle-print-files",
        PRINT_FILES_S3_ACCESS_KEY_ID: "id",
      }),
    ).toBeUndefined();
    expect(
      readPrintFileStorageConfig({
        PRINT_FILES_S3_ENDPOINT: "http://s3",
        PRINT_FILES_S3_BUCKET: "mantle-print-files",
        PRINT_FILES_S3_ACCESS_KEY_ID: "id",
        PRINT_FILES_S3_SECRET_ACCESS_KEY: "secret",
      }),
    ).toEqual({
      endpoint: "http://s3",
      bucket: "mantle-print-files",
      accessKeyId: "id",
      secretAccessKey: "secret",
      region: "us-east-1",
    });
  });
});

describe("print file upload planning", () => {
  test("a later directory overrides an earlier one for the same SKU", () => {
    const original = file("3DP-WALL-BEE", SHA_A, "/models/products/3DP-WALL-BEE/3DP-WALL-BEE.stl");
    const resized = file("3DP-WALL-BEE", SHA_B, "/models/resized/3DP-WALL-BEE.stl");
    const { files, overridden } = pickFilesBySku([[original, file("3DP-FIG-FOX-S")], [resized]]);
    expect(files.get("3DP-WALL-BEE")).toBe(resized);
    expect(files.size).toBe(2);
    expect(overridden).toEqual([original]);
  });

  test("two files for one SKU in one directory are ambiguous", () => {
    expect(() =>
      pickFilesBySku([[file("3DP-WALL-BEE", SHA_A, "/a/3DP-WALL-BEE.stl"), file("3DP-WALL-BEE", SHA_B, "/b/3DP-WALL-BEE.stl")]]),
    ).toThrow("Two print files for SKU 3DP-WALL-BEE");
  });

  test("supplier file ids skip lines that are not a sku and file id", () => {
    const { ids, skipped } = parseSupplierFileIds(
      [
        '{"sku":"3DP-WALL-ALOM","fileId":"id-1","estimate":{"total":2.97}}',
        'CONFIRMFAIL 3DP-WALL-BEE.stl {"success":false}',
        "",
        '{"sku":"3DP-WALL-VECEQ"}',
        '{"sku":"3DP-WALL-ALOM","fileId":"id-2"}',
      ].join("\n"),
    );
    expect([...ids]).toEqual([["3DP-WALL-ALOM", "id-2"]]);
    expect(skipped).toBe(2);
  });

  test("every variant sharing a SKU gets the file", () => {
    const other = "1c2d3e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f";
    const plan = planPrintFileUploads({
      files: new Map([["3DP-WALL-BEE", file("3DP-WALL-BEE")], ["3DP-NONE", file("3DP-NONE")]]),
      variants: [variant(), variant({ id: other, label: "Bee / Gold" }), variant({ id: "x", sku: null })],
    });
    expect(plan.variants.map((p) => [p.variant.id, p.status, p.key])).toEqual([
      [VARIANT, "new", `${ORG}/variants/${VARIANT}/${SHA_A}.stl`],
      [other, "new", `${ORG}/variants/${other}/${SHA_A}.stl`],
    ]);
    expect(plan.unmatchedFiles.map((f) => f.sku)).toEqual(["3DP-NONE"]);
  });

  test("a per-color SKU gets the file named for its design", () => {
    const plan = planPrintFileUploads({
      files: new Map([
        ["3DP-FIG-FOX-S", file("3DP-FIG-FOX-S")],
        ["3DP-FIG-FOX", file("3DP-FIG-FOX", SHA_B)],
      ]),
      variants: [
        variant({ id: "small-red", sku: "3DP-FIG-FOX-S-RED" }),
        variant({ id: "medium-red", sku: "3DP-FIG-FOX-M-RED" }),
        variant({ id: "near-miss", sku: "3DP-FIG-FOXGLOVE-RED" }),
      ],
    });

    // The most specific file wins: the small fox's own file, not the design's
    expect(plan.variants.map((p) => [p.variant.id, p.file.sku])).toEqual([
      ["small-red", "3DP-FIG-FOX-S"],
      ["medium-red", "3DP-FIG-FOX"],
    ]);
    expect(plan.unmatchedFiles).toEqual([]);
  });

  test("the SHA-256 decides between unchanged and replace", () => {
    const files = new Map([["3DP-WALL-BEE", file("3DP-WALL-BEE", SHA_A)]]);
    const same = planPrintFileUploads({
      files,
      variants: [variant({ printFileSha256: SHA_A, printFileKey: printFileKey(ORG, VARIANT, SHA_A), supplierFileId: "slant-1" })],
    });
    expect(same.variants[0]?.status).toBe("unchanged");
    expect(same.variants[0]?.supplierFileId).toBe("slant-1");

    const changed = planPrintFileUploads({
      files,
      variants: [variant({ printFileSha256: SHA_B, printFileKey: printFileKey(ORG, VARIANT, SHA_B), supplierFileId: "slant-1" })],
    });
    expect(changed.variants[0]?.status).toBe("replace");
    // The supplier holds the old file under that id
    expect(changed.variants[0]?.supplierFileId).toBeNull();
  });

  test("a given supplier file id is recorded", () => {
    const plan = planPrintFileUploads({
      files: new Map([["3DP-WALL-BEE", file("3DP-WALL-BEE")]]),
      variants: [variant({ printFileSha256: SHA_A, supplierFileId: "slant-old" })],
      supplierFileIds: new Map([["3DP-WALL-BEE", "slant-new"]]),
    });
    expect(plan.variants[0]?.supplierFileId).toBe("slant-new");
  });
});
