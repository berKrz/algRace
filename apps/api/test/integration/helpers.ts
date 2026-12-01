import { mkdtemp, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { SQSClient } from '@aws-sdk/client-sqs';
import { eq, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { Pool } from 'pg';

import { AppModule } from '@/app.module';
import { DRIZZLE, type Database } from '@/database/drizzle.provider';
import * as schema from '@/database/schema';
import { QUEUE_URLS, type QueueUrlMap } from '@/messaging/messaging.tokens';
import { SnsPublisher } from '@/messaging/sns.publisher';
import type { ServerMessage } from '@/workers/gateway/messages';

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
	/** process.env values to put back on teardown. */
	previousEnv: Record<string, string | undefined>;
}

/**
 * Derive the test DB URL from the dev DATABASE_URL by appending `_test`
 * to the database name, create the DB on the cluster if it doesn't exist,
 * and point `DATABASE_URL` at it. Called before AppModule compiles so
 * the drizzle provider picks up the test DB from the start.
 */
async function ensureTestDatabase(): Promise<void> {
	const base = process.env.DATABASE_URL;
	if (!base) {
		throw new Error('DATABASE_URL missing - expected from devShell env');
	}

	const u = new URL(base);
	const devDbName = u.pathname.slice(1);
	const testDbName = devDbName.endsWith('_test')
		? devDbName
		: `${devDbName}_test`;

	// Admin connection to the server's `postgres` DB - CREATE DATABASE
	// can't run inside a transaction and can't target itself.
	u.pathname = '/postgres';
	const admin = new Pool({ connectionString: u.toString() });
	try {
		const { rows } = await admin.query(
			'SELECT 1 FROM pg_database WHERE datname = $1',
			[testDbName]
		);
		if (rows.length === 0) {
			// CREATE DATABASE can't be parameterized; the name is derived
			// from an env-vouched source, but quote-escape as hygiene.
			const quoted = '"' + testDbName.replace(/"/g, '""') + '"';
			await admin.query(`CREATE DATABASE ${quoted}`);
		}
	} finally {
		await admin.end();
	}

	u.pathname = `/${testDbName}`;
	process.env.DATABASE_URL = u.toString();
}

async function runMigrations(): Promise<void> {
	const pool = new Pool({ connectionString: process.env.DATABASE_URL });
	try {
		await migrate(drizzle(pool, { schema }), {
			migrationsFolder: path.resolve(__dirname, '../../migrations')
		});
	} finally {
		await pool.end();
	}
}

/**
 * Boot a Nest app pointed at the test DB and the namespaced MiniStack
 * resources, listening on an OS-assigned port. Returns handles to the
 * providers integration tests reach for most often.
 *
 * `envOverrides` are written to process.env before AppModule compiles (so
 * EnvSchema sees them) and restored by {@link teardownIntegrationApp}. Bun
 * runs every test file in one process, so a spec that leaves an override
 * behind would silently change the config of the specs that run after it.
 */
export async function setupIntegrationApp(
	envOverrides: Record<string, string> = {}
): Promise<IntegrationEnv> {
	if (process.env.NODE_ENV !== 'test') {
		throw new Error(
			'Integration tests must run under NODE_ENV=test ' +
				'(set by the `test` scripts in apps/api/package.json).'
		);
	}
	if (!process.env.AWS_ENDPOINT_URL) {
		throw new Error('AWS_ENDPOINT_URL missing - is MiniStack up?');
	}

	// Quiet the logs by default; a test can override before calling us.
	if (!process.env.LOG_LEVEL) {
		process.env.LOG_LEVEL = 'warn';
	}

	// Always a fresh directory, never the one from .envrc: RoundPrepService's
	// boot sweep deletes every reference file in SHM_DIR, which would pull
	// files out from under a dev server running at the same time. Forked
	// Sorters inherit this value.
	const shmDir = await mkdtemp(path.join(tmpdir(), 'algrace-test-shm-'));
	const overrides = { ...envOverrides, SHM_DIR: shmDir };

	const previousEnv: Record<string, string | undefined> = {};
	for (const [key, value] of Object.entries(overrides)) {
		previousEnv[key] = process.env[key];
		process.env[key] = value;
	}

	await ensureTestDatabase();
	await runMigrations();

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
		previousEnv
	};
}

/**
 * Close the app, remove its SHM_DIR, and restore the process.env values
 * setupIntegrationApp overrode. Safe to call with `undefined` when setup
 * failed partway.
 */
export async function teardownIntegrationApp(
	env: IntegrationEnv | undefined
): Promise<void> {
	if (!env) return;
	await env.app.close();
	await rm(env.shmDir, { recursive: true, force: true });
	for (const [key, value] of Object.entries(env.previousEnv)) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
}

/**
 * Wipe all mutable state between tests. Queues aren't purged - MiniStack's
 * `PurgeQueue` is rate-limited to once per 60s per queue, and because
 * `NODE_ENV=test` gives us namespace-isolated `test_*` queues, stale
 * messages belong to since-truncated rounds and are harmlessly ignored:
 * the Referee's evaluate pass never sees them, the Gateway has no room to
 * route them to, and the Settler drops round.resolved for missing rounds.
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
