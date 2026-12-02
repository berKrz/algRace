import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	test
} from 'bun:test';

import {
	GetQueueAttributesCommand,
	SendMessageCommand
} from '@aws-sdk/client-sqs';

import { referencePath } from '@/common/reference-file';
import * as schema from '@/database/schema';
import { QUEUES } from '@/messaging/topics';
import type { ServerMessage } from '@/workers/gateway/messages';

import {
	connectWs,
	seedRound,
	setupIntegrationApp,
	teardownIntegrationApp,
	truncateAll,
	waitFor,
	type IntegrationEnv,
	type WsClient
} from './helpers';

type RoundFinished = Extract<ServerMessage, { type: 'round.finished' }>;

const isFinished = (m: ServerMessage): m is RoundFinished =>
	m.type === 'round.finished';

describe('Settler integration', () => {
	let env: IntegrationEnv;
	let ws: WsClient | undefined;

	beforeAll(async () => {
		env = await setupIntegrationApp();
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

	test('a redelivered round.resolved settles once but broadcasts every time', async () => {
		const now = new Date();
		const { room, round } = await seedRound(env.db, {
			startedAt: now,
			finishedAt: now,
			winnerAlgorithm: 'bubble'
		});

		// One finished algorithm and one that died: results must list the
		// finished one first, in milliseconds, and the dead one as null.
		await env.db.insert(schema.roundAlgorithms).values([
			{ roundId: round.id, algorithm: 'insertion' },
			{
				roundId: round.id,
				algorithm: 'bubble',
				executionTime: '12.5 milliseconds'
			}
		]);

		// Stand-in for the file the prep worker would have written.
		const refPath = referencePath(env.shmDir, room.id);
		await Bun.write(refPath, new Uint8Array(40));

		ws = await connectWs(env.port, room.code);
		const client = ws;

		// Same body twice, straight into the Settler's queue - exactly what an
		// SQS redelivery looks like. Raw delivery is on, so the body is the
		// bare JSON. No outbox row is needed: processed_events has no FK.
		const body = JSON.stringify({
			round_id: round.id,
			winner_algorithm: 'bubble',
			outbox_id: crypto.randomUUID()
		});
		const queueUrl = env.queueUrls.get(QUEUES.SETTLER_ROUND_RESOLVED)!;
		for (let i = 0; i < 2; i++) {
			await env.sqs.send(
				new SendMessageCommand({ QueueUrl: queueUrl, MessageBody: body })
			);
		}

		// Both deliveries broadcast: round.finished is at-least-once.
		const finished = await waitFor(() => {
			const frames = client.messages.filter(isFinished);
			return frames.length >= 2 ? frames : null;
		}, 10_000);
		for (const frame of finished) {
			expect(frame).toEqual({
				type: 'round.finished',
				round_id: round.id,
				winner_algorithm: 'bubble',
				results: [
					{ algorithm: 'bubble', execution_ms: 12.5 },
					{ algorithm: 'insertion', execution_ms: null }
				]
			});
		}

		// Only one delivery claimed the event. Both transactions committed
		// before their broadcasts, so the count is final here.
		const processed = await env.db.select().from(schema.processedEvents);
		expect(processed).toHaveLength(1);
		expect(processed[0].consumer).toBe('settler');

		const refFile = Bun.file(refPath);
		await waitFor(async () => ((await refFile.exists()) ? null : true));
	}, 15_000);
	test('malformed messages are dropped, not redelivered', async () => {
		const now = new Date();
		const { room, round } = await seedRound(env.db, {
			startedAt: now,
			finishedAt: now,
			winnerAlgorithm: 'bubble'
		});
		ws = await connectWs(env.port, room.code);
		const client = ws;

		const queueUrl = env.queueUrls.get(QUEUES.SETTLER_ROUND_RESOLVED)!;
		const bodies = [
			'not json',
			'[]',
			JSON.stringify({ round_id: round.id, winner_algorithm: 'bubble' }),
			JSON.stringify({
				round_id: 'nope',
				winner_algorithm: 'bogosort',
				outbox_id: crypto.randomUUID()
			}),
			// A valid one behind them still gets through
			JSON.stringify({
				round_id: round.id,
				winner_algorithm: null,
				outbox_id: crypto.randomUUID()
			})
		];
		for (const body of bodies) {
			await env.sqs.send(
				new SendMessageCommand({ QueueUrl: queueUrl, MessageBody: body })
			);
		}

		await waitFor(() =>
			client.messages.some(
				(m) =>
					isFinished(m) &&
					m.round_id === round.id &&
					m.winner_algorithm === null
			)
				? true
				: null
		);

		// Every message left the queue. A malformed one that threw instead
		// would sit in flight until its visibility timeout, then come back.
		await waitFor(async () => {
			const { Attributes } = await env.sqs.send(
				new GetQueueAttributesCommand({
					QueueUrl: queueUrl,
					AttributeNames: [
						'ApproximateNumberOfMessages',
						'ApproximateNumberOfMessagesNotVisible'
					]
				})
			);
			return Attributes?.ApproximateNumberOfMessages === '0' &&
				Attributes?.ApproximateNumberOfMessagesNotVisible === '0'
				? true
				: null;
		});
	}, 15_000);
});
