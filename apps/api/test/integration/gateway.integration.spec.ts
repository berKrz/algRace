import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	test
} from 'bun:test';

import { SendMessageCommand } from '@aws-sdk/client-sqs';

import { QUEUES } from '@/messaging/topics';
import { GatewayService } from '@/workers/gateway/gateway.service';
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

type AlgorithmProgress = Extract<ServerMessage, { type: 'algorithm.progress' }>;

const isProgress = (m: ServerMessage): m is AlgorithmProgress =>
	m.type === 'algorithm.progress';

describe('Gateway integration', () => {
	let env: IntegrationEnv;
	let gateway: GatewayService;
	let ws: WsClient | undefined;

	beforeAll(async () => {
		env = await setupIntegrationApp();
		gateway = env.app.get(GatewayService);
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

	/** Drop a progress message straight into the Gateway's queue. */
	async function sendProgress(roundId: string, progress: number) {
		await env.sqs.send(
			new SendMessageCommand({
				QueueUrl: env.queueUrls.get(QUEUES.GATEWAY_ALGORITHM_PROGRESS)!,
				MessageBody: JSON.stringify({
					round_id: roundId,
					algorithm: 'bubble',
					progress
				})
			})
		);
	}

	test("forwards a finished round's late progress until the room's next round registers", async () => {
		// Two rounds of one room; only their ids matter to the Gateway.
		const { room, round: first } = await seedRound(env.db);
		const second = crypto.randomUUID();

		ws = await connectWs(env.port, room.code);
		const client = ws;
		const progressFor = (roundId: string, value: number) =>
			client.messages
				.filter(isProgress)
				.some((m) => m.round_id === roundId && m.progress === value);

		gateway.registerRound(first.id, room.id);
		gateway.broadcastRoundFinished(room.id, first.id, 'bubble', [
			{ algorithm: 'bubble', execution_ms: 10 }
		]);

		// A final frame landing after round.finished still reaches clients.
		await sendProgress(first.id, 100);
		await waitFor(() => (progressFor(first.id, 100) ? true : null));

		// Once the room moves on, the old round's stragglers are dropped.
		gateway.registerRound(second, room.id);
		await sendProgress(first.id, 99);
		await sendProgress(second, 7);
		await waitFor(() => (progressFor(second, 7) ? true : null));
		// Standard SQS doesn't order messages: give the stale one time to
		// arrive if it was going to be forwarded.
		await new Promise((r) => setTimeout(r, 500));
		expect(progressFor(first.id, 99)).toBe(false);
	}, 15_000);
});
