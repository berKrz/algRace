import { Global, Module } from '@nestjs/common';

import { EnvSchema } from './env.schema';
import { loadEnv } from './load-env';

@Global()
@Module({
	providers: [
		{
			provide: EnvSchema,
			useFactory: () => loadEnv()
		}
	],
	exports: [EnvSchema]
})
export class AppConfigModule {}
