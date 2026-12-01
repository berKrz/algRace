import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	test
} from 'bun:test';

import { eq, sql } from 'drizzle-orm';

import * as schema from '@/database/schema';

import {
	setupIntegrationApp,
	teardownIntegrationApp,
	truncateAll,
	waitFor,
	type IntegrationEnv
} from './helpers';

const SWEEP_MS = 200;

describe('OutboxPub integration', () => {
	let env: IntegrationEnv;

	beforeAll(async () => {
		env = await setupIntegrationApp({
			OUTBOX_SWEEP_INTERVAL_MS: String(SWEEP_MS)
		});
	}, 30_000);

	afterAll(async () => {
		await teardownIntegrationApp(env);
	});

	beforeEach(async () => {
		await truncateAll(env.db);
	});

	test('the sweep publishes a row whose NOTIFY never arrived', async () => {
		// Stands in for a failed publish: the row is pending and nothing
		// will NOTIFY about it again.
		await env.db.execute(
			sql`ALTER TABLE outbox DISABLE TRIGGER outbox_notify_insert`
		);
		let id: string;
		try {
			[{ id }] = await env.db
				.insert(schema.outbox)
				.values({
					payload: {
						round_id: crypto.randomUUID(),
						winner_algorithm: null
					}
				})
				.returning({ id: schema.outbox.id });
		} finally {
			await env.db.execute(
				sql`ALTER TABLE outbox ENABLE TRIGGER outbox_notify_insert`
			);
		}

		const row = await waitFor(async () => {
			const [r] = await env.db
				.select()
				.from(schema.outbox)
				.where(eq(schema.outbox.id, id));
			return r.publishedAt ? r : null;
		}, SWEEP_MS * 10);

		expect(row.publishedAt).not.toBeNull();
	});
});
