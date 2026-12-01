import { Provider } from '@nestjs/common';
import { drizzle, NodePgDatabase } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';

import { EnvSchema } from '@/config/env.schema';
import * as schema from './schema';

export const DRIZZLE = Symbol('DRIZZLE');
export const PG_POOL = Symbol('PG_POOL');

export type Database = NodePgDatabase<typeof schema>;

/**
 * The pool is its own provider so DatabaseModule can own its lifecycle:
 * attach the error listener and end it on shutdown.
 */
export const pgPoolProvider: Provider = {
	provide: PG_POOL,
	inject: [EnvSchema],
	useFactory: (env: EnvSchema): Pool =>
		new Pool({ connectionString: env.DATABASE_URL })
};

export const drizzleProvider: Provider = {
	provide: DRIZZLE,
	inject: [PG_POOL],
	useFactory: (pool: Pool): Database => drizzle(pool, { schema })
};
