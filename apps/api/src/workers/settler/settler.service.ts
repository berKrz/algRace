import { rm } from 'node:fs/promises';

import { Inject, Injectable } from '@nestjs/common';
import { SQSClient, type Message } from '@aws-sdk/client-sqs';
import { asc, eq, sql } from 'drizzle-orm';
import { PinoLogger } from 'nestjs-pino';

import { referencePath } from '@/common/reference-file';
import { EnvSchema } from '@/config/env.schema';
import { DRIZZLE, type Database } from '@/database/drizzle.provider';
import * as schema from '@/database/schema';
import { QUEUE_URLS, type QueueUrlMap } from '@/messaging/messaging.tokens';
import { SqsConsumer } from '@/messaging/sqs.consumer';
import { QUEUES } from '@/messaging/topics';
import type { AlgorithmName } from '@/sorting/algorithms';
import { GatewayService } from '@/workers/gateway/gateway.service';
import type { AlgorithmResult } from '@/workers/gateway/messages';

type Transaction = Parameters<Parameters<Database['transaction']>[0]>[0];

/**
 * Payload of the `round-resolved` SNS topic: written to the outbox by the
 * Referee (`round_id`, `winner_algorithm`), with `outbox_id` added by
 * OutboxPub at publish time.
 */
interface RoundResolvedMessage {
	round_id: string;
	winner_algorithm: AlgorithmName | null;
	outbox_id: string;
}

@Injectable()
export class SettlerService extends SqsConsumer {
	constructor(
		sqs: SQSClient,
		@Inject(QUEUE_URLS) queueUrls: QueueUrlMap,
		@Inject(EnvSchema) private readonly env: EnvSchema,
		@Inject(DRIZZLE) private readonly db: Database,
		private readonly gateway: GatewayService,
		private readonly pinoLogger: PinoLogger
	) {
		super(QUEUES.SETTLER_ROUND_RESOLVED, sqs, queueUrls, pinoLogger);
		this.pinoLogger.setContext(SettlerService.name);
	}

	/**
	 * Effect ordering:
	 *   1. Transaction: read the round, claim the event in processed_events.
	 *      Phase 7 adds settlement writes here, run only on a fresh claim -
	 *      the dedup row guards effects that must happen exactly once.
	 *   2. Broadcast `round.finished` - on fresh claims AND duplicates. It
	 *      must happen at least once, and a redelivery is what closes the
	 *      "committed, then crashed before broadcasting" gap. A second copy
	 *      reaching clients is invisible.
	 *   3. Delete the round's reference file. Every Sorter has written
	 *      execution_time or gone silent before the Referee resolves, so no
	 *      reader is left.
	 *
	 * Throwing anywhere before the broadcast leaves the message unacked, and
	 * SQS redelivers it after the visibility timeout.
	 */
	protected async handle(message: Message): Promise<void> {
		if (!message.Body) return;
		const payload = JSON.parse(message.Body) as RoundResolvedMessage;
		const log = { round_id: payload.round_id, outbox_id: payload.outbox_id };

		const result = await this.db.transaction(async (tx) => {
			const [round] = await tx
				.select({ roomId: schema.rounds.roomId })
				.from(schema.rounds)
				.where(eq(schema.rounds.id, payload.round_id));
			if (!round) return null;

			const claimed = await tx
				.insert(schema.processedEvents)
				.values({ outboxId: payload.outbox_id, consumer: 'settler' })
				.onConflictDoNothing()
				.returning({ outboxId: schema.processedEvents.outboxId });

			// Phase 7: settlement writes go here, guarded by claimed.length > 0.

			// Read on duplicates too: every broadcast carries the results.
			const results = await this.readResults(tx, payload.round_id);

			return { roomId: round.roomId, fresh: claimed.length > 0, results };
		});

		if (!result) {
			// Round already cleaned up (e.g. a redelivery after last-round
			// cleanup). Nothing to settle or broadcast to; ack and move on.
			this.pinoLogger.warn(log, 'round.resolved for missing round, dropping');
			return;
		}

		if (!result.fresh) {
			this.pinoLogger.debug(
				log,
				'duplicate round.resolved, re-broadcasting only'
			);
		}

		this.gateway.broadcastRoundFinished(
			result.roomId,
			payload.round_id,
			payload.winner_algorithm,
			result.results
		);

		// force: a duplicate delivery finds the file already gone. Any other
		// failure is logged, not thrown - redelivering would re-broadcast for
		// nothing, and the boot sweep catches leftovers anyway.
		try {
			await rm(referencePath(this.env.SHM_DIR, result.roomId), { force: true });
		} catch (err) {
			this.pinoLogger.warn({ ...log, err }, 'reference file cleanup failed');
		}

		this.pinoLogger.info(
			{
				...log,
				room_id: result.roomId,
				winner_algorithm: payload.winner_algorithm
			},
			'round settled'
		);
	}

	/**
	 * Every algorithm of the round with its execution time in milliseconds,
	 * fastest first, unfinished (null) last. The interval is converted in SQL:
	 * drizzle returns `interval` columns as Postgres' text form.
	 */
	private async readResults(
		tx: Transaction,
		roundId: string
	): Promise<AlgorithmResult[]> {
		const executionMs = sql<
			number | null
		>`(extract(epoch from ${schema.roundAlgorithms.executionTime}) * 1000)::float8`;

		return tx
			.select({
				algorithm: schema.roundAlgorithms.algorithm,
				execution_ms: executionMs
			})
			.from(schema.roundAlgorithms)
			.where(eq(schema.roundAlgorithms.roundId, roundId))
			.orderBy(
				asc(schema.roundAlgorithms.executionTime),
				asc(schema.roundAlgorithms.algorithm)
			);
	}
}
