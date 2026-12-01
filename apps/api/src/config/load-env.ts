import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';

import { EnvSchema } from './env.schema';

/**
 * Parse and validate the environment into a typed EnvSchema, throwing on
 * missing or malformed values
 * Plain function, no Nest: the config module
 * provides its result to the API, and the Sorter calls it directly
 */
export function loadEnv(raw: Record<string, unknown> = process.env): EnvSchema {
	const parsed = plainToInstance(EnvSchema, raw, {
		enableImplicitConversion: true
	});
	const errors = validateSync(parsed, { skipMissingProperties: false });
	if (errors.length > 0) {
		throw new Error(
			`Environment validation failed:\n${errors.map((e) => e.toString()).join('\n')}`
		);
	}
	return parsed;
}
