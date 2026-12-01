import {
	Global,
	Inject,
	Module,
	OnApplicationShutdown,
	OnModuleInit
} from '@nestjs/common';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { PinoLogger } from 'nestjs-pino';
import type { Pool } from 'pg';

import {
	DRIZZLE,
	PG_POOL,
	drizzleProvider,
	pgPoolProvider,
	type Database
} from './drizzle.provider';

@Global()
@Module({
	providers: [pgPoolProvider, drizzleProvider],
	exports: [DRIZZLE]
})
export class DatabaseModule implements OnModuleInit, OnApplicationShutdown {
	constructor(
		@Inject(DRIZZLE) private readonly db: Database,
		@Inject(PG_POOL) private readonly pool: Pool,
		private readonly logger: PinoLogger
	) {
		this.logger.setContext(DatabaseModule.name);

		// An idle client whose connection dies (Postgres restart, a dropped
		// test database) makes the pool emit 'error'. With no listener that
		// is an uncaught exception and kills the process; the pool already
		// discards the broken client, so logging is all that's needed.
		this.pool.on('error', (err) => {
			this.logger.error({ err }, 'idle database client error');
		});
	}

	async onModuleInit() {
		this.logger.info('Running database migrations');
		await migrate(this.db, { migrationsFolder: './migrations' });
		this.logger.info('Database migrations complete');
	}

	/**
	 * Close the pool so shutdown leaves no connections behind. Nest doesn't
	 * order onApplicationShutdown across modules, so a consumer still
	 * finishing a message may see "pool has ended" - its handler fails and
	 * the message is redelivered, which the consumers already tolerate.
	 */
	async onApplicationShutdown() {
		await this.pool.end();
	}
}
