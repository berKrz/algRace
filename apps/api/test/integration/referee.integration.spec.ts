import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	test
} from 'bun:test';

import { and, eq } from 'drizzle-orm';

import * as schema from '@/database/schema';
import { TOPICS } from '@/messaging/topics';

import {
	readRound,
	seedRound,
	setupIntegrationApp,
	teardownIntegrationApp,
	truncateAll,
	waitFor,
	type IntegrationEnv
} from './helpers';

const WARMUP_MS = 500;
const HEARTBEAT_WINDOW_MS = 200;

describe('Referee integration', () => {
	let env: IntegrationEnv;

	beforeAll(async () => {
		env = await setupIntegrationApp({
			REFEREE_WARMUP_MS: String(WARMUP_MS),
			REFEREE_HEARTBEAT_WINDOW_MS: String(HEARTBEAT_WINDOW_MS)
		});
	}, 30_000);

	afterAll(async () => {
		await teardownIntegrationApp(env);
	});

	beforeEach(async () => {
		await truncateAll(env.db);
	});

	async function seedOpenRound(): Promise<string> {
		const { round } = await seedRound(env.db, { startedAt: new Date() });
		return round.id;
	}

	test('resolves a round when an algorithm finishes', async () => {
		const roundId = await seedOpenRound();

		await env.db
			.insert(schema.roundAlgorithms)
			.values({ roundId, algorithm: 'bubble' });

		// Simulate a live Sorter: heartbeat through warmup, then finish after
		// it by writing execution_time. The UPDATE fires NOTIFY, the Referee
		// wakes and resolves. The heartbeats matter: once warmup ends, the
		// Referee treats an algorithm with no recent heartbeat as dead, so
		// without them a tick landing between the end of warmup and the
		// UPDATE would resolve the round as no-winner.
		const heartbeat = setInterval(() => {
			env.sns
				.publish(TOPICS.ALGORITHM_PROGRESS, {
					round_id: roundId,
					algorithm: 'bubble',
					progress: 50
				})
				.catch(() => {});
		}, HEARTBEAT_WINDOW_MS / 4);

		let round;
		try {
			await new Promise((r) => setTimeout(r, WARMUP_MS + 50));
			await env.db
				.update(schema.roundAlgorithms)
				.set({ executionTime: '100 milliseconds' })
				.where(
					and(
						eq(schema.roundAlgorithms.roundId, roundId),
						eq(schema.roundAlgorithms.algorithm, 'bubble')
					)
				);

			round = await waitFor(async () => {
				const r = await readRound(env.db, roundId);
				return r.finishedAt ? r : null;
			});
		} finally {
			clearInterval(heartbeat);
		}

		expect(round.winnerAlgorithm).toBe('bubble');
		expect(round.finishedAt).not.toBeNull();

		const outboxRows = await env.db.select().from(schema.outbox);
		expect(outboxRows).toHaveLength(1);
		expect(outboxRows[0].payload).toMatchObject({
			round_id: roundId,
			winner_algorithm: 'bubble'
		});
	});

	test('does not resolve during warmup', async () => {
		const roundId = await seedOpenRound();

		// execution_time pre-set, so the only thing preventing immediate
		// resolution on the INSERT NOTIFY is the warmup guard.
		await env.db.insert(schema.roundAlgorithms).values({
			roundId,
			algorithm: 'bubble',
			executionTime: '50 milliseconds'
		});

		// Poll for most of the warmup window - finishedAt must stay null.
		const assertNullUntil = Date.now() + WARMUP_MS - 100;
		while (Date.now() < assertNullUntil) {
			const r = await readRound(env.db, roundId);
			expect(r.finishedAt).toBeNull();
			await new Promise((res) => setTimeout(res, 25));
		}

		// Past warmup - next tick (or the one after) should resolve.
		const round = await waitFor(async () => {
			const r = await readRound(env.db, roundId);
			return r.finishedAt ? r : null;
		});

		expect(round.winnerAlgorithm).toBe('bubble');
	});

	test('resolves as no-winner when progress goes silent past the heartbeat window', async () => {
		const roundId = await seedOpenRound();

		await env.db
			.insert(schema.roundAlgorithms)
			.values({ roundId, algorithm: 'bubble' });

		// Simulate a Sorter emitting a few progress ticks via SNS, then
		// dying. The Referee's SQS consumer records heartbeats; once they
		// go stale past the heartbeat window, the round resolves with no
		// winner.
		for (let i = 0; i < 3; i++) {
			await env.sns.publish(TOPICS.ALGORITHM_PROGRESS, {
				round_id: roundId,
				algorithm: 'bubble',
				progress: (i + 1) * 10
			});
			await new Promise((r) => setTimeout(r, 50));
		}

		const round = await waitFor(async () => {
			const r = await readRound(env.db, roundId);
			return r.finishedAt ? r : null;
		}, 5000);

		expect(round.winnerAlgorithm).toBeNull();
		expect(round.finishedAt).not.toBeNull();

		const outboxRows = await env.db.select().from(schema.outbox);
		expect(outboxRows).toHaveLength(1);
		expect(outboxRows[0].payload).toMatchObject({
			round_id: roundId,
			winner_algorithm: null
		});
	});
});
