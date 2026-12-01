import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	test
} from 'bun:test';

import { referencePath } from '@/common/reference-file';
import * as schema from '@/database/schema';
import type { ServerMessage } from '@/workers/gateway/messages';

import {
	connectWs,
	readRound,
	seedRound,
	setupIntegrationApp,
	teardownIntegrationApp,
	truncateAll,
	waitFor,
	type IntegrationEnv,
	type WsClient
} from './helpers';

type RoundFinished = Extract<ServerMessage, { type: 'round.finished' }>;
type AlgorithmProgress = Extract<ServerMessage, { type: 'algorithm.progress' }>;

const isFinished = (m: ServerMessage): m is RoundFinished =>
	m.type === 'round.finished';
const isProgress = (m: ServerMessage): m is AlgorithmProgress =>
	m.type === 'algorithm.progress';

/**
 * Everything real: prep worker, forked Sorter (main thread + sort worker),
 * SNS/SQS, Referee, OutboxPub, Settler, Gateway. The only thing simulated
 * is the browser, via a WebSocket client.
 */
describe('Round lifecycle (end to end)', () => {
	let env: IntegrationEnv;
	let ws: WsClient | undefined;

	beforeAll(async () => {
		env = await setupIntegrationApp({
			// Warmup has to cover a cold Sorter boot (Bun startup, DB, SNS,
			// dataset generation) before its first heartbeat lands. Generous
			// here so a loaded machine doesn't resolve the round as no-winner.
			REFEREE_WARMUP_MS: '2000',
			REFEREE_HEARTBEAT_WINDOW_MS: '1000'
		});
	}, 30_000);

	afterAll(async () => {
		await teardownIntegrationApp(env);
	});

	beforeEach(async () => {
		await truncateAll(env.db);
	});

	afterEach(() => {
		ws?.close();
		ws = undefined;
	});

	test('advance → progress → round.finished → settled', async () => {
		const { room, round } = await seedRound(env.db, {
			datasetSize: 10_000,
			valueRangeMax: 10_000
		});
		ws = await connectWs(env.port, room.code);
		const client = ws;

		const res = await fetch(
			`http://127.0.0.1:${env.port}/rounds/${round.id}/advance`,
			{ method: 'POST', keepalive: false }
		);
		expect(res.status).toBe(200);

		// Wait for both conditions rather than stopping at round.finished:
		// progress and round.finished arrive through different queues, so
		// the final 100% frame can land after round.finished.
		const finished = await waitFor(() => {
			const fin = client.messages.find(isFinished);
			const reached100 = client.messages
				.filter(isProgress)
				.some((m) => m.progress === 100);
			return fin && reached100 ? fin : null;
		}, 15_000);

		expect(finished).toEqual({
			type: 'round.finished',
			round_id: round.id,
			winner_algorithm: 'bubble',
			results: [{ algorithm: 'bubble', execution_ms: expect.any(Number) }]
		});
		expect(finished.results[0].execution_ms).toBeGreaterThan(0);

		// At 10k elements the sort finishes before the sampler's first
		// interval tick, so these frames come from the baseline and final
		// samples - this doubles as their regression test.
		const progress = client.messages.filter(isProgress);
		expect(progress.length).toBeGreaterThan(0);
		for (const frame of progress) {
			expect(frame.round_id).toBe(round.id);
			expect(frame.algorithm).toBe('bubble');
		}
		expect(Math.max(...progress.map((m) => m.progress))).toBe(100);

		const resolved = await readRound(env.db, round.id);
		expect(resolved.winnerAlgorithm).toBe('bubble');
		expect(resolved.finishedAt).not.toBeNull();

		// The Settler claims the event before broadcasting, so the row is
		// committed by the time round.finished reached us.
		const processed = await env.db.select().from(schema.processedEvents);
		expect(processed).toHaveLength(1);
		expect(processed[0].consumer).toBe('settler');

		// The file is deleted after the broadcast, so poll for it.
		const refFile = Bun.file(referencePath(env.shmDir, room.id));
		await waitFor(async () => ((await refFile.exists()) ? null : true));
	}, 20_000);
});
