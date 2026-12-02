import { OnApplicationBootstrap, OnApplicationShutdown } from '@nestjs/common';
import {
	ChangeMessageVisibilityCommand,
	DeleteMessageCommand,
	Message,
	ReceiveMessageCommand,
	SQSClient
} from '@aws-sdk/client-sqs';
import { plainToInstance, type ClassConstructor } from 'class-transformer';
import { validateSync } from 'class-validator';
import { PinoLogger } from 'nestjs-pino';

import type { QueueUrlMap } from './messaging.tokens';
import { QueueName } from './topics';

/**
 * Polls one queue and hands each message's validated payload to `handle`
 *
 * A body that isn't valid JSON or doesn't match `payloadType` is logged and deleted
 */
export abstract class SqsConsumer<T extends object>
	implements OnApplicationBootstrap, OnApplicationShutdown
{
	private running = false;
	private abort?: AbortController;
	private loopDone?: Promise<void>;

	constructor(
		private readonly queueName: QueueName,
		private readonly payloadType: ClassConstructor<T>,
		private readonly sqs: SQSClient,
		// No @Inject here: this class is never built by DI, and Nest's
		// parameter decorators are inherited by index, so one here would
		// silently rewire the subclass parameter at the same position
		private readonly queueUrls: QueueUrlMap,
		protected readonly logger: PinoLogger
	) {
		this.logger.setContext(SqsConsumer.name);
	}

	protected abstract handle(payload: T): Promise<void>;

	onApplicationBootstrap(): void {
		this.running = true;
		this.abort = new AbortController();
		this.loopDone = this.loop(this.abort.signal);
	}

	/**
	 * Stop consuming and wait until the loop has exited. Aborting the
	 * in-flight long poll is the important part: otherwise it stays open for
	 * up to 20 s after shutdown and can still receive, and handle, messages
	 * on behalf of an app that is closing. A process that exits never
	 * notices, but anything running several apps in one process (the
	 * integration tests) has the closed app steal the next one's messages.
	 */
	async onApplicationShutdown(): Promise<void> {
		this.running = false;
		this.abort?.abort();
		await this.loopDone;
	}

	private async loop(signal: AbortSignal): Promise<void> {
		const queueUrl = this.queueUrls.get(this.queueName)!;
		this.logger.info(`Polling ${this.queueName}`);

		while (this.running) {
			let messages: Message[];
			try {
				const { Messages } = await this.sqs.send(
					new ReceiveMessageCommand({
						QueueUrl: queueUrl,
						WaitTimeSeconds: 20,
						MaxNumberOfMessages: 10
					}),
					{ abortSignal: signal }
				);
				messages = Messages ?? [];
			} catch (err) {
				if (!this.running) break; // aborted by shutdown
				this.logger.error({ err }, `Poll failed; retrying`);
				await new Promise((r) => setTimeout(r, 1000));
				continue;
			}

			for (let i = 0; i < messages.length; i++) {
				if (!this.running) {
					// The batch landed just as shutdown began. Hand back what
					// we haven't handled so it's redelivered right away instead
					// of after the visibility timeout.
					await this.release(queueUrl, messages.slice(i));
					break;
				}

				const message = messages[i];
				try {
					const payload = this.parse(message);
					if (payload) await this.handle(payload);
					await this.sqs.send(
						new DeleteMessageCommand({
							QueueUrl: queueUrl,
							ReceiptHandle: message.ReceiptHandle
						})
					);
				} catch (err) {
					this.logger.error(
						{ err, messageId: message.MessageId },
						`Handler failed; message will be redelivered`
					);
				}
			}
		}

		this.logger.info(`Stopped polling ${this.queueName}`);
	}

	/** The message's payload, or null (logged) if it's malformed */
	private parse(message: Message): T | null {
		let body: unknown;
		try {
			body = JSON.parse(message.Body ?? '');
		} catch {
			this.logger.warn(
				{ messageId: message.MessageId },
				'Dropping message: body is not JSON'
			);
			return null;
		}

		const isObject =
			typeof body === 'object' && body !== null && !Array.isArray(body);
		const payload = isObject ? plainToInstance(this.payloadType, body) : null;
		const errors = payload ? validateSync(payload) : [];
		if (!payload || errors.length > 0) {
			this.logger.warn(
				{
					messageId: message.MessageId,
					body,
					errors: errors.map((e) => e.toString(false, true))
				},
				`Dropping message: not a valid ${this.payloadType.name}`
			);
			return null;
		}
		return payload;
	}

	private async release(queueUrl: string, messages: Message[]): Promise<void> {
		await Promise.allSettled(
			messages.map((message) =>
				this.sqs.send(
					new ChangeMessageVisibilityCommand({
						QueueUrl: queueUrl,
						ReceiptHandle: message.ReceiptHandle,
						VisibilityTimeout: 0
					})
				)
			)
		);
	}
}
