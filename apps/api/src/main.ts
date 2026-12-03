import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { ValidationPipe } from '@nestjs/common';
import { Logger } from 'nestjs-pino';

import { AppModule } from './app.module';

async function bootstrap() {
	const app = await NestFactory.create(AppModule);
	app.useLogger(app.get(Logger));
	// Any origin: the web app loads from the host's LAN IP, which can't be listed
	app.enableCors({ origin: true });

	app.useGlobalPipes(
		new ValidationPipe({
			whitelist: true,
			forbidNonWhitelisted: true,
			transform: true,
			transformOptions: { enableImplicitConversion: true }
		})
	);

	app.enableShutdownHooks();

	await app.listen(3000, '0.0.0.0');
}

bootstrap();
