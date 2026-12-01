import { Global, Module } from '@nestjs/common';
import { LoggerModule } from 'nestjs-pino';

import { EnvSchema } from '@/config/env.schema';

import { pinoOptions } from './pino-options';

@Global()
@Module({
	imports: [
		LoggerModule.forRootAsync({
			inject: [EnvSchema],
			useFactory: (env: EnvSchema) => ({
				pinoHttp: pinoOptions(env.LOG_LEVEL)
			})
		})
	],
	exports: [LoggerModule]
})
export class AppLoggerModule {}
