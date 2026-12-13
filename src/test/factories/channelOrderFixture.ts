import { HttpResponse, delay, http } from "msw";

import { mswServer } from "test/setup/mswServer";

import receipts from "../../__tests__/fixtures/etsy/receipts.json";

import type { EtsyReceipt } from "lib/channels/etsy/types";
import type { Pool } from "pg";

export const ETSY_API = "https://openapi.etsy.com/v3/application";
export const SHOP_ID = "40908492";

/** The fixture receipts: a single-line one, then a multi-line one */
export const fixtureReceipts = (): EtsyReceipt[] =>
	structuredClone(receipts.results) as unknown as EtsyReceipt[];

/** Seed an active Etsy connection with unexpired tokens */
export const seedEtsyConnection = async (pool: Pool, organizationId: string) =>
	(
		await pool.query<{ id: string }>(
			`insert into channel_connection (organization_id, provider, external_shop_id, credentials, scopes)
			 values ($1, 'etsy', $2, $3, array['transactions_r', 'transactions_w']) returning id`,
			[
				organizationId,
				SHOP_ID,
				JSON.stringify({
					accessToken: "access-token",
					refreshToken: "refresh-token",
					expiresAt: Date.now() + 3_600_000,
				}),
			],
		)
	).rows[0]!.id;

/** Seed a product with one variant per SKU, returning variant ids by SKU */
export const seedVariants = async (
	pool: Pool,
	organizationId: string,
	skus: string[],
): Promise<Record<string, string>> => {
	const product = (
		await pool.query<{ id: string }>(
			"insert into product (organization_id, name) values ($1, 'Keychain') returning id",
			[organizationId],
		)
	).rows[0]!.id;

	const ids: Record<string, string> = {};
	for (const [index, sku] of skus.entries()) {
		ids[sku] = (
			await pool.query<{ id: string }>(
				"insert into product_variant (organization_id, product_id, sku, options, supplier_file_id) values ($1, $2, $3, $4, $5) returning id",
				[organizationId, product, sku, JSON.stringify({ color: `c${index}` }), `slant-${sku}`],
			)
		).rows[0]!.id;
	}
	return ids;
};

/** Serve `receipts()` from getShopReceipts, counting the calls */
export const mockReceipts = (receipts: () => EtsyReceipt[]) => {
	const calls: URL[] = [];
	mswServer.use(
		http.get(`${ETSY_API}/shops/:shop/receipts`, ({ request }) => {
			calls.push(new URL(request.url));
			const results = receipts();
			return HttpResponse.json({ count: results.length, results });
		}),
	);
	return calls;
};

type TrackingOptions = {
	/** Etsy's error text when answering `status` */
	error?: string;
	/** Hold each answer back, so concurrent calls overlap */
	delayMs?: number;
	/** Apply the shipment on Etsy even when answering an error (a late failure) */
	appliesOnError?: boolean;
	/** Tracking numbers already on the receipt */
	onChannel?: string[];
	/** Answer getShopReceipt with this status and `error` instead */
	receiptStatus?: number;
};

/**
 * Act as Etsy's receipt shipments: createReceiptShipment accepts (or answers
 * `status`), recording each form-encoded body as an object, and getShopReceipt
 * serves the receipt with every shipment applied so far
 */
export const mockTracking = (
	status = 200,
	{
		error = "insufficient scope",
		delayMs = 0,
		appliesOnError = false,
		onChannel = [],
		receiptStatus = 200,
	}: TrackingOptions = {},
) => {
	const bodies: Array<Record<string, string>> = [];
	const applied = [...onChannel];
	mswServer.use(
		http.post(
			`${ETSY_API}/shops/:shop/receipts/:receipt/tracking`,
			async ({ request }) => {
				const body = Object.fromEntries(new URLSearchParams(await request.text()));
				bodies.push(body);
				if (delayMs > 0) await delay(delayMs);
				if (status === 200 || appliesOnError) {
					applied.push(body.tracking_code ?? "");
				}
				return status === 200
					? HttpResponse.json({ receipt_id: 1 })
					: HttpResponse.json({ error }, { status });
			},
		),
		http.get(`${ETSY_API}/shops/:shop/receipts/:receipt`, ({ params }) =>
			receiptStatus !== 200
				? HttpResponse.json({ error }, { status: receiptStatus })
				: HttpResponse.json({
				...fixtureReceipts()[0],
				receipt_id: Number(params.receipt),
				shipments: applied.map((code, index) => ({
					carrier_name: "usps",
					tracking_code: code,
					shipment_notification_timestamp: 1_765_500_000 + index,
				})),
			}),
		),
	);
	return bodies;
};
