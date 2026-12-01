import { Module } from '@nestjs/common';

import { MessagingModule } from '@/messaging/messaging.module';
import { GatewayModule } from '@/workers/gateway/gateway.module';

import { SettlerService } from './settler.service';

@Module({
	imports: [MessagingModule, GatewayModule],
	providers: [SettlerService]
})
export class SettlerModule {}
