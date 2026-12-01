import path from 'node:path';

import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { Client, Pool } from 'pg';

import * as schema from '@/database/schema';

/**
 * Per-suite test databases. Every suite gets its own database, copied from a
 * migrated template, so suites can run in parallel without sharing rows or
 * LISTEN/NOTIFY channels (those are database-wide, so separate schemas in
 * one database wouldn't isolate them).
 *
 * Naming, derived from the dev DATABASE_URL's database name (`algrace`):
 *   template: algrace_test_template
 *   suite:    algrace_test_<suiteId>
 *
 * Shared by the harness (create/drop per suite) and by cleanup.ts, which runs
 * once after the whole test run to drop what crashed suites left behind.
 */

/** Session-level advisory lock serializing template migration and copying. */
const TEMPLATE_LOCK_KEY = 0x616c6772; // "algr"

function quoteIdent(name: string): string {
	return '"' + name.replace(/"/g, '""') + '"';
}

function escapeLike(value: string): string {
	return value.replace(/[\\%_]/g, '\\$&');
}

function baseUrl(): URL {
	const base = process.env.DATABASE_URL;
	if (!base) {
		throw new Error('DATABASE_URL missing - expected from devShell env');
	}
	return new URL(base);
}

function urlFor(database: string): string {
	const u = baseUrl();
	u.pathname = `/${database}`;
	return u.toString();
}

function names() {
	const dbName = baseUrl().pathname.slice(1);
	return {
		template: `${dbName}_test_template`,
		suitePrefix: `${dbName}_test_`
	};
}

/**
 * Run `fn` with a connection to the server's `postgres` database - CREATE
 * and DROP DATABASE can't target the database they're connected to.
 */
async function withAdmin<T>(fn: (admin: Client) => Promise<T>): Promise<T> {
	const admin = new Client({ connectionString: urlFor('postgres') });
	await admin.connect();
	try {
		return await fn(admin);
	} finally {
		await admin.end();
	}
}

async function migrateDatabase(url: string): Promise<void> {
	const pool = new Pool({ connectionString: url });
	try {
		await migrate(drizzle(pool, { schema }), {
			migrationsFolder: path.resolve(__dirname, '../../migrations')
		});
	} finally {
		await pool.end();
	}
}

export interface SuiteDatabase {
	name: string;
	url: string;
}

/**
 * Bring the template up to date with the migrations, then copy it into a
 * fresh database for this suite. Both steps run under an advisory lock:
 * Postgres refuses to copy a template while anything else is connected to
 * it, and parallel workers would otherwise migrate and copy it at once.
 */
export async function createSuiteDatabase(
	suiteId: string
): Promise<SuiteDatabase> {
	const { template, suitePrefix } = names();
	const name = `${suitePrefix}${suiteId}`;

	await withAdmin(async (admin) => {
		await admin.query('SELECT pg_advisory_lock($1)', [TEMPLATE_LOCK_KEY]);
		try {
			const { rows } = await admin.query(
				'SELECT 1 FROM pg_database WHERE datname = $1',
				[template]
			);
			if (rows.length === 0) {
				await admin.query(`CREATE DATABASE ${quoteIdent(template)}`);
			}
			await migrateDatabase(urlFor(template));
			await admin.query(
				`CREATE DATABASE ${quoteIdent(name)} TEMPLATE ${quoteIdent(template)}`
			);
		} finally {
			await admin.query('SELECT pg_advisory_unlock($1)', [TEMPLATE_LOCK_KEY]);
		}
	});

	return { name, url: urlFor(name) };
}

/** Drop a suite's database, disconnecting anything still attached. */
export async function dropSuiteDatabase(name: string): Promise<void> {
	await withAdmin((admin) =>
		admin.query(`DROP DATABASE IF EXISTS ${quoteIdent(name)} WITH (FORCE)`)
	);
}

/**
 * Drop suite databases nobody is connected to - what crashed suites left
 * behind. A live suite holds connections for its whole life (the app's pool
 * and the pg-listen subscribers), so a database with none is unused. That
 * also keeps a run in another terminal safe: its databases have
 * connections. Dropped without FORCE, so a database that gains a connection
 * between the check and the drop fails to drop instead of being torn away.
 */
export async function dropOrphanSuiteDatabases(): Promise<string[]> {
	const { template, suitePrefix } = names();

	return withAdmin(async (admin) => {
		const { rows } = await admin.query<{ datname: string }>(
			`SELECT d.datname FROM pg_database d
			 WHERE d.datname LIKE $1 ESCAPE '\\'
			   AND d.datname <> $2
			   AND NOT EXISTS (
			     SELECT 1 FROM pg_stat_activity a WHERE a.datname = d.datname
			   )`,
			[`${escapeLike(suitePrefix)}%`, template]
		);

		const dropped: string[] = [];
		for (const { datname } of rows) {
			try {
				await admin.query(`DROP DATABASE IF EXISTS ${quoteIdent(datname)}`);
				dropped.push(datname);
			} catch {
				// Gained a connection since the check - it's in use; leave it.
			}
		}
		return dropped;
	});
}
