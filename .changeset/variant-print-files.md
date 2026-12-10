---
"@omnidotdev/mantle-api": minor
---

Product variants can carry the print file (STL) they are manufactured from. `bun print-files:upload <organizationId> <dir>` matches files named `<SKU>.stl` to variants by SKU, uploads them to private object storage, and records each file's SHA-256, size, name and upload time; it is a dry run unless given `--apply`, and running it again only uploads files that changed. Variants also get a `supplierFileId` for the manufacturing supplier's copy of the file (such as the Slant 3D file id), which the script can fill from `--supplier-file-ids` and clears whenever the file changes. Workspace members read the new fields on `ProductVariant` and download the file from `GET /print-files/:variantId` with their access token in the `Authorization` header. A deleted workspace's print files are deleted with it.

This is temporary until Foundry, which becomes the home for model files: the files will move there and variants will reference a Foundry model version instead (see plans/2026-12-10-matterforge-model-files-roadmap.md).
