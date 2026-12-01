import fixture from "../../__tests__/fixtures/peopleFilterCases.json";

import type { Pool } from "pg";

/**
 * The shared people filter contract (`__tests__/fixtures/peopleFilterCases.json`),
 * typed loosely: its cases hold differently shaped filters
 */
export const peopleFixture = fixture as unknown as {
	companies: { id: string; name: string }[];
	people: {
		id: string;
		firstName: string;
		lastName: string;
		emails: string[];
		phone: string | null;
		tags: string[] | null;
		notes: string | null;
		internal: boolean;
		emailConsent: boolean;
		customFields: Record<string, unknown>;
	}[];
	companyMembers: { personId: string; companyId: string; isPrimary: boolean }[];
	cases: { name: string; filters: Record<string, string>; expected: string[] }[];
};

/** Every fixture person's id, ascending */
export const fixturePersonIds = () =>
	peopleFixture.people.map((p) => p.id).sort();

/** Seed the contract's companies, people and memberships into `org` */
export const seedPeopleFixture = async (pool: Pool, org: string) => {
	for (const company of peopleFixture.companies) {
		await pool.query(
			"insert into company (id, organization_id, name) values ($1, $2, $3)",
			[company.id, org, company.name],
		);
	}
	for (const p of peopleFixture.people) {
		await pool.query(
			`insert into person (id, organization_id, first_name, last_name, emails, phone,
			                     tags, notes, internal, email_consent, custom_fields)
			 values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb)`,
			[
				p.id,
				org,
				p.firstName,
				p.lastName,
				p.emails,
				p.phone,
				p.tags,
				p.notes,
				p.internal,
				p.emailConsent,
				JSON.stringify(p.customFields),
			],
		);
	}
	// Spaced apart so "earliest membership" is deterministic
	for (const [i, m] of peopleFixture.companyMembers.entries()) {
		await pool.query(
			`insert into company_member (company_id, person_id, is_primary, created_at)
			 values ($1, $2, $3, now() + make_interval(secs => $4))`,
			[m.companyId, m.personId, m.isPrimary, i],
		);
	}
};

/** A saved view in `org`, returning its id */
export const createSavedView = async (
	pool: Pool,
	org: string,
	filters: Record<string, string>,
	name = "View",
	entity = "person",
) =>
	(
		await pool.query<{ id: string }>(
			"insert into saved_view (organization_id, entity, name, filters) values ($1, $2, $3, $4::jsonb) returning id",
			[org, entity, name, JSON.stringify(filters)],
		)
	).rows[0]!.id;
