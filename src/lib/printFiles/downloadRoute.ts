/**
 * @file `GET /print-files/:variantId`: stream a variant's print file to a
 * member of its workspace.
 *
 * TEMPORARY until Foundry: Foundry becomes the home for model files and serves
 * them itself. See plans/2026-12-10-matterforge-model-files-roadmap.md and
 * storage.ts.
 *
 * The bucket is private and in-cluster only, so mantle-api streams the bytes.
 * The caller authenticates exactly as for GraphQL (`Authorization: Bearer`
 * access token, or the service key header); nothing that grants access ever
 * goes in the URL. The app fetches the file with the header and saves it
 */

import { eq } from "drizzle-orm";
import { Elysia, t } from "elysia";

import { dbPool } from "lib/db/db";
import { productVariantTable } from "lib/db/schema";
import { authenticateRequest } from "lib/graphql/plugins/authentication.plugin";
import describeError from "lib/logging/describeError";
import { printFiles } from "lib/printFiles";
import { PRINT_FILE_CONTENT_TYPE } from "./storage";

import type { RequestCaller } from "lib/graphql/plugins/authentication.plugin";
import type { PrintFileStorage } from "./storage";

interface PrintFileDownloadDeps {
  /** Database client, defaults to the production pool */
  db?: typeof dbPool;
  /** The print files bucket, defaults to the configured one */
  getStorage?: () => PrintFileStorage | undefined;
  /** Who the request is, defaults to the GraphQL authentication */
  authenticate?: (request: Request) => Promise<RequestCaller>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A filename safe inside a quoted Content-Disposition value */
const safeFileName = (name: string): string =>
  name
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 128) || "print-file.stl";

/**
 * Serve a variant's print file. No credentials is a 401; a variant in a
 * workspace the caller does not belong to reads as missing (404, like the
 * generated lookups), as does a variant without a file. With print files
 * disabled the route is a 404 too
 */
export const createPrintFileDownloadRoute = ({
  db = dbPool,
  getStorage = () => printFiles.storage,
  authenticate = authenticateRequest,
}: PrintFileDownloadDeps = {}) =>
  new Elysia({ name: "print-file-download" }).get(
    "/print-files/:variantId",
    async ({ params, request, set }) => {
      const notFound = { error: "Not found" };

      const caller = await authenticate(request);
      if (!caller.observer) {
        set.status = 401;
        set.headers["WWW-Authenticate"] = "Bearer";
        return { error: "Unauthorized" };
      }

      const storage = getStorage();
      if (!storage || !UUID.test(params.variantId)) {
        set.status = 404;
        return notFound;
      }

      const [variant] = await db
        .select({
          organizationId: productVariantTable.organizationId,
          key: productVariantTable.printFileKey,
          name: productVariantTable.printFileName,
        })
        .from(productVariantTable)
        .where(eq(productVariantTable.id, params.variantId));

      const orgs = caller.organizationIds;
      if (
        !variant?.key ||
        (!orgs.includes("*") && !orgs.includes(variant.organizationId))
      ) {
        set.status = 404;
        return notFound;
      }

      let file: Awaited<ReturnType<PrintFileStorage["get"]>>;
      try {
        file = await storage.get(variant.key);
      } catch (err) {
        console.error(
          `[Print files] Reading the print file of variant ${params.variantId} failed`,
          describeError(err),
        );
        set.status = 502;
        return { error: "The download failed, try again" };
      }
      if (!file) {
        set.status = 404;
        return notFound;
      }

      return new Response(file.body, {
        headers: {
          "Content-Type": PRINT_FILE_CONTENT_TYPE,
          "Content-Disposition": `attachment; filename="${safeFileName(variant.name ?? "")}"`,
          "Cache-Control": "private, no-store",
          ...(file.size !== undefined && {
            "Content-Length": String(file.size),
          }),
        },
      });
    },
    { params: t.Object({ variantId: t.String() }) },
  );

const printFileDownloadRoute = createPrintFileDownloadRoute();

export default printFileDownloadRoute;
