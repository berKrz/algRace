import { Module } from '@nestjs/common';
import { ClsPluginTransactional } from '@nestjs-cls/transactional';
import { TransactionalAdapterDrizzleOrm } from '@nestjs-cls/transactional-adapter-drizzle-orm';
import { ClsModule } from 'nestjs-cls';

import { AppConfigModule } from './config/config.module';
import { AppLoggerModule } from './common/logger/logger.module';
import { DatabaseModule } from './database/database.module';
import { DRIZZLE } from './database/drizzle.provider';
import { MessagingModule } from './messaging/messaging.module';
import { HealthModule } from './health/health.module';
import { SorterModule } from './sorter/sorter.module';
import { RoundsModule } from './rounds/rounds.module';
import { OutboxPubModule } from './workers/outbox-pub/outbox-pub.module';
import { RefereeModule } from './workers/referee/referee.module';
import { GatewayModule } from './workers/gateway/gateway.module';
import { SettlerModule } from './workers/settler/settler.module';

@Module({
	imports: [
		AppConfigModule,
		AppLoggerModule,
		DatabaseModule,
		// Only for @Transactional: no request middleware is mounted. A
		// transaction opens its own context when none is active, so queue
		// handlers, NOTIFY callbacks and timers need nothing extra
		ClsModule.forRoot({
			global: true,
			plugins: [
				new ClsPluginTransactional({
					imports: [DatabaseModule],
					adapter: new TransactionalAdapterDrizzleOrm({
						drizzleInstanceToken: DRIZZLE
					})
				})
			]
		}),
		MessagingModule,
		HealthModule,
		SorterModule,
		RoundsModule,
		OutboxPubModule,
		RefereeModule,
		GatewayModule,
		SettlerModule
	]
})
export class AppModule {}
