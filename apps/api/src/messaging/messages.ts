import { IsIn, IsInt, IsUUID, Max, Min, ValidateIf } from 'class-validator';

import { algorithmEnum } from '@/database/schema';
import type { AlgorithmName } from '@/sorting/algorithms';

const ALGORITHMS = algorithmEnum.enumValues;

/**
 * Payloads carried by the SNS topics, as their consumers receive them
 * (raw message delivery: the SQS body is the published JSON)
 * Classes rather than interfaces so SqsConsumer can validate a body before
 * handing it to a handler: a malformed message is dropped instead of being
 * redelivered forever
 */

/** `algorithm-progress`: published by the Sorter, consumed by the Gateway and the Referee */
export class ProgressMessage {
	@IsUUID()
	round_id!: string;

	@IsIn(ALGORITHMS)
	algorithm!: AlgorithmName;

	@IsInt()
	@Min(0)
	@Max(100)
	progress!: number;
}

/**
 * `round-resolved`: written to the outbox by the Referee (`round_id`,
 * `winner_algorithm`), with `outbox_id` added by OutboxPub at publish time
 */
export class RoundResolvedMessage {
	@IsUUID()
	round_id!: string;

	// Present but null when every algorithm died
	@ValidateIf((_, value) => value !== null)
	@IsIn(ALGORITHMS)
	winner_algorithm!: AlgorithmName | null;

	@IsUUID()
	outbox_id!: string;
}
