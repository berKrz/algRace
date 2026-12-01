import type { LoggerOptions } from 'pino';

/**
 * Pino options shared by the API (through nestjs-pino) and the Sorter, so
 * both processes log in the same format and a round can be followed across them
 */
export function pinoOptions(level: string): LoggerOptions {
	return {
		level,
		transport:
			process.env.NODE_ENV !== 'production'
				? {
						target: 'pino-pretty',
						options: {
							singleLine: false,
							translateTime: 'HH:MM:ss.l',
							ignore: 'pid,hostname'
						}
					}
				: undefined
	};
}
