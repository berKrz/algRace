import { mkdtemp, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { DeleteTopicCommand, SNSClient } from '@aws-sdk/client-sns';
import { DeleteQueueCommand, SQSClient } from '@aws-sdk/client-sqs';
import { eq, sql } from 'drizzle-orm';

import { AppModule } from '@/app.module';
import { DRIZZLE, type Database } from '@/database/drizzle.provider';
import * as schema from '@/database/schema';
import {
	QUEUE_URLS,
	TOPIC_ARNS,
	type QueueUrlMap,
	type TopicArnMap
} from '@/messaging/messaging.tokens';
import { SnsPublisher } from '@/messaging/sns.publisher';
import type { ServerMessage } from '@/workers/gateway/messages';

import { createSuiteDatabase, dropSuiteDatabase } from './test-db';

export interface IntegrationEnv {
	app: INestApplication;
	db: Database;
	sns: SnsPublisher;
	sqs: SQSClient;
	queueUrls: QueueUrlMap;
	/** Port the app is listening on, bound to 127.0.0.1. */
	port: number;
	/** Per-app temp directory used as SHM_DIR; removed on teardown. */
	shmDir: string;
	/** This suite's database, copied from the template; dropped on teardown. */
	databaseName: string;
	/** process.env values to put back on teardown. */
	previousEnv: Record<string, string | undefined>;
	/** This suite's topics and queues, deleted on teardown. */
	snsClient: SNSClient;
	topicArns: TopicArnMap;
}

/**
 * Boot a Nest app for one test suite, isolated so suites can run in
 * parallel (`bun test --parallel`):
 *   - its own database, copied from the migrated template
 *   - its own SNS topics and SQS queues, via RESOURCE_PREFIX
 *   - its own SHM_DIR and HTTP port
 *
 * `envOverrides` are written to process.env before AppModule compiles (so
 * EnvSchema sees them) and restored by {@link teardownIntegrationApp}, along
 * with everything the harness sets itself. A parallel worker runs several
 * files one after another in the same process, so a suite that left values
 * behind would change the config of the next suite in that worker. Forked
 * Sorters receive these values too (SorterSpawnerService passes process.env).
 */
export async function setupIntegrationApp(
	envOverrides: Record<string, string> = {}
): Promise<IntegrationEnv> {
	if (process.env.NODE_ENV !== 'test') {
		throw new Error(
			'Integration tests must run under NODE_ENV=test ' +
				'(set by scripts/test.sh, which the `test` scripts run).'
		);
	}
	if (!process.env.AWS_ENDPOINT_URL) {
		throw new Error('AWS_ENDPOINT_URL missing - is MiniStack up?');
	}

	// One id names everything this suite owns, so leftovers are traceable.
	const suiteId = crypto.randomUUID().replace(/-/g, '').slice(0, 8);

	// Always a fresh directory, never the one from .envrc: RoundPrepService's
	// boot sweep deletes every reference file in SHM_DIR, which would pull
	// files out from under a dev server running at the same time.
	const shmDir = await mkdtemp(path.join(tmpdir(), 'algrace-test-shm-'));
	const previousEnv: Record<string, string | undefined> = {};
	let databaseName: string | undefined;

	try {
		// Reads the dev DATABASE_URL, so it runs before the overrides below.
		const database = await createSuiteDatabase(suiteId);
		databaseName = database.name;

		const overrides: Record<string, string> = {
			// Tests are quiet unless asked; .envrc's LOG_LEVEL is for dev.
			LOG_LEVEL: process.env.TEST_LOG_LEVEL ?? 'warn',
			...envOverrides,
			DATABASE_URL: database.url,
			SHM_DIR: shmDir,
			RESOURCE_PREFIX: `test_${suiteId}_`
		};
		for (const [key, value] of Object.entries(overrides)) {
			previousEnv[key] = process.env[key];
			process.env[key] = value;
		}

		const moduleRef = await Test.createTestingModule({
			imports: [AppModule]
		}).compile();

		const app = moduleRef.createNestApplication();
		await app.listen(0, '127.0.0.1');
		const port = (app.getHttpServer().address() as AddressInfo).port;

		return {
			app,
			db: app.get(DRIZZLE),
			sns: app.get(SnsPublisher),
			sqs: app.get(SQSClient),
			queueUrls: app.get(QUEUE_URLS),
			port,
			shmDir,
			databaseName,
			previousEnv,
			snsClient: app.get(SNSClient),
			topicArns: app.get(TOPIC_ARNS)
		};
	} catch (err) {
		// Setup failed partway: the caller never gets an env to tear down,
		// so undo what exists here. Queues/topics a half-booted app created
		// are left to a MiniStack restart; nothing will reuse their names.
		if (databaseName) await dropSuiteDatabase(databaseName).catch(() => {});
		await rm(shmDir, { recursive: true, force: true });
		restoreEnv(previousEnv);
		throw err;
	}
}

function restoreEnv(previousEnv: Record<string, string | undefined>): void {
	for (const [key, value] of Object.entries(previousEnv)) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
}

/**
 * Close the app, then delete everything the suite owned: its topics and
 * queues, its database and its SHM_DIR. Finally restore the process.env
 * values setupIntegrationApp overrode. Every step runs even if an earlier
 * one fails. Safe to call with `undefined` when setup failed (setup cleans up
 * after itself in that case).
 */
export async function teardownIntegrationApp(
	env: IntegrationEnv | undefined
): Promise<void> {
	if (!env) return;
	try {
		// Stops the SQS consumers before their queues are deleted.
		await env.app.close();
	} finally {
		await Promise.allSettled([
			...[...env.queueUrls.values()].map((QueueUrl) =>
				env.sqs.send(new DeleteQueueCommand({ QueueUrl }))
			),
			// Deleting a topic also deletes its subscriptions.
			...[...env.topicArns.values()].map((TopicArn) =>
				env.snsClient.send(new DeleteTopicCommand({ TopicArn }))
			)
		]);
		await dropSuiteDatabase(env.databaseName).catch(() => {});
		await rm(env.shmDir, { recursive: true, force: true });
		restoreEnv(env.previousEnv);
	}
}

/**
 * Wipe all mutable state between tests in a suite. Queues aren't purged
 * (MiniStack's `PurgeQueue` is rate-limited to once per 60s per queue), so
 * a message from an earlier test in the same suite can still arrive. It
 * always refers to a since-truncated round, which every consumer drops:
 * the Referee never evaluates it, the Gateway has no room to route it to,
 * and the Settler drops round.resolved for missing rounds. Suites can't see
 * each other's messages at all - each has its own queues.
 *
 * processed_events has no foreign key to outbox, so CASCADE doesn't reach
 * it and it has to be listed explicitly.
 */
export async function truncateAll(db: Database): Promise<void> {
	await db.execute(
		sql`TRUNCATE outbox, processed_events, round_algorithms, rounds, rooms RESTART IDENTITY CASCADE`
	);
}

// ---------------------------------------------------------------------------
// Shared fixtures
// ---------------------------------------------------------------------------

export function makeRoomCode(): string {
	const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
	return Array.from(
		{ length: 6 },
		() => alphabet[Math.floor(Math.random() * alphabet.length)]
	).join('');
}

type NewRound = typeof schema.rounds.$inferInsert;

/**
 * Insert a room with one round. The round defaults to a tiny, unstarted,
 * random dataset; pass overrides for anything a test cares about (e.g.
 * `startedAt` for an in-progress round, a larger `datasetSize` for a real
 * Sorter run).
 */
export async function seedRound(
	db: Database,
	overrides: Partial<Omit<NewRound, 'roomId'>> = {}
) {
	const [room] = await db
		.insert(schema.rooms)
		.values({ code: makeRoomCode(), roundsTotal: 5 })
		.returning();
	const [round] = await db
		.insert(schema.rounds)
		.values({
			roomId: room.id,
			number: 1,
			datasetSeed: 42,
			datasetSize: 10,
			distributionType: 'random',
			valueRangeMin: 0,
			valueRangeMax: 100,
			...overrides
		})
		.returning();
	return { room, round };
}

export async function readRound(db: Database, roundId: string) {
	const [row] = await db
		.select()
		.from(schema.rounds)
		.where(eq(schema.rounds.id, roundId));
	return row;
}

/**
 * Poll `check` until it returns something other than null/undefined, and
 * return that value. Throws once `timeout` ms pass without a result.
 */
export async function waitFor<T>(
	check: () => Promise<T | null | undefined> | T | null | undefined,
	timeout = 3000,
	interval = 25
): Promise<T> {
	const start = Date.now();
	while (Date.now() - start < timeout) {
		const result = await check();
		if (result !== null && result !== undefined) return result;
		await new Promise((r) => setTimeout(r, interval));
	}
	throw new Error(`waitFor timed out after ${timeout}ms`);
}

export interface WsClient {
	/** Every frame received so far, parsed, in arrival order. */
	messages: ServerMessage[];
	close(): void;
}

/**
 * Open a WebSocket to the Gateway for a room and resolve once it's open.
 * Frames accumulate in `messages`; tests wait on conditions over that
 * array rather than on arrival order, since progress and round.finished
 * travel through different queues with no ordering between them.
 */
export function connectWs(port: number, roomCode: string): Promise<WsClient> {
	return new Promise((resolve, reject) => {
		const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/${roomCode}`);
		const messages: ServerMessage[] = [];
		ws.onmessage = (event) => {
			messages.push(JSON.parse(String(event.data)) as ServerMessage);
		};
		ws.onopen = () => resolve({ messages, close: () => ws.close() });
		ws.onerror = () =>
			reject(new Error(`WebSocket connection failed for room ${roomCode}`));
	});
}
