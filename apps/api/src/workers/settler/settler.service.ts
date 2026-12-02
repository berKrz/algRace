import { rm } from 'node:fs/promises';

import { Inject, Injectable } from '@nestjs/common';
import { SQSClient } from '@aws-sdk/client-sqs';
import { Transactional, TransactionHost } from '@nestjs-cls/transactional';
import { asc, eq, sql } from 'drizzle-orm';
import { PinoLogger } from 'nestjs-pino';

import { referencePath } from '@/common/reference-file';
import { EnvSchema } from '@/config/env.schema';
import type { DrizzleAdapter } from '@/database/drizzle.provider';
import * as schema from '@/database/schema';
import { RoundResolvedMessage } from '@/messaging/messages';
import { QUEUE_URLS, type QueueUrlMap } from '@/messaging/messaging.tokens';
import { SqsConsumer } from '@/messaging/sqs.consumer';
import { QUEUES } from '@/messaging/topics';
import { GatewayService } from '@/workers/gateway/gateway.service';
import type { AlgorithmResult } from '@/workers/gateway/messages';

@Injectable()
export class SettlerService extends SqsConsumer<RoundResolvedMessage> {
	constructor(
		sqs: SQSClient,
		@Inject(QUEUE_URLS) queueUrls: QueueUrlMap,
		@Inject(EnvSchema) private readonly env: EnvSchema,
		private readonly txHost: TransactionHost<DrizzleAdapter>,
		private readonly gateway: GatewayService,
		private readonly pinoLogger: PinoLogger
	) {
		super(
			QUEUES.SETTLER_ROUND_RESOLVED,
			RoundResolvedMessage,
			sqs,
			queueUrls,
			pinoLogger
		);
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
	protected async handle(payload: RoundResolvedMessage): Promise<void> {
		const log = { round_id: payload.round_id, outbox_id: payload.outbox_id };

		const result = await this.claim(payload);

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

	/** Step 1: null if the round no longer exists */
	@Transactional()
	private async claim(payload: RoundResolvedMessage) {
		const tx = this.txHost.tx;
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
		const results = await this.readResults(payload.round_id);

		return { roomId: round.roomId, fresh: claimed.length > 0, results };
	}

	/**
	 * Every algorithm of the round with its execution time in milliseconds,
	 * fastest first, unfinished (null) last. The interval is converted in SQL:
	 * drizzle returns `interval` columns as Postgres' text form.
	 */
	private async readResults(roundId: string): Promise<AlgorithmResult[]> {
		const executionMs = sql<
			number | null
		>`(extract(epoch from ${schema.roundAlgorithms.executionTime}) * 1000)::float8`;

		return this.txHost.tx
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
