/**
 * A partner's link to the program's Halo storefront with their code,
 * lowercased, as `code`, e.g. `https://aerialbiotechnics.com/?code=mia`, or
 * null without a storefront or code. The storefront applies the code to the
 * cart, and Halo matches codes in any case. Mirrors mantle-app
 * `features/partners/links` so a partner reads the same link everywhere
 */
export const haloStoreLink = (
  storeUrl: string | null | undefined,
  code: string | null | undefined,
): string | null => {
  const value = code?.trim().toLowerCase();
  if (!storeUrl?.trim() || !value) return null;

  let url: URL;
  try {
    url = new URL("/", storeUrl.trim().toLowerCase());
  } catch {
    return null;
  }
  url.searchParams.set("code", value);

  return url.toString().toLowerCase();
};
