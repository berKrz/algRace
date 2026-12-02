import {
	ConflictException,
	Injectable,
	NotFoundException
} from '@nestjs/common';
import { Transactional, TransactionHost } from '@nestjs-cls/transactional';
import { eq } from 'drizzle-orm';

import type { DrizzleAdapter } from '@/database/drizzle.provider';
import * as schema from '@/database/schema';
import { SorterSpawnerService } from '@/sorter/sorter-spawner.service';
import type { DistributionType } from '@/sorting/dataset';
import { GatewayService } from '@/workers/gateway/gateway.service';

import { RoundPrepService } from './round-prep.service';

@Injectable()
export class RoundsService {
	constructor(
		private readonly txHost: TransactionHost<DrizzleAdapter>,
		private readonly sorter: SorterSpawnerService,
		private readonly gateway: GatewayService,
		private readonly prep: RoundPrepService
	) {}

	/**
	 * Flow:
	 *   1. Read round, validate not-already-started (pre-prep guard - cheap).
	 *   2. Run prep worker: generate dataset, sort reference, write bytes.
	 *   3. Commit the round-advanced state in a transaction, re-validating
	 *      startedAt inside the tx since (1) was outside it.
	 *   4. Register round -> room with Gateway, then fork the Sorter.
	 */
	async advance(roundId: string): Promise<void> {
		const [round] = await this.txHost.tx
			.select()
			.from(schema.rounds)
			.where(eq(schema.rounds.id, roundId));

		if (!round) {
			throw new NotFoundException(`Round ${roundId} not found`);
		}
		if (round.startedAt !== null) {
			throw new ConflictException(`Round ${roundId} already advanced`);
		}

		await this.prep.prepare(round.roomId, {
			seed: round.datasetSeed,
			size: round.datasetSize,
			distribution: round.distributionType as DistributionType,
			range: { min: round.valueRangeMin, max: round.valueRangeMax }
		});

		await this.start(roundId);

		this.gateway.registerRound(roundId, round.roomId);
		this.sorter.spawn(roundId, 'bubble');
	}

	/** Step 3: mark the round started and register its algorithms */
	@Transactional()
	private async start(roundId: string): Promise<void> {
		const tx = this.txHost.tx;
		const [reread] = await tx
			.select({ startedAt: schema.rounds.startedAt })
			.from(schema.rounds)
			.where(eq(schema.rounds.id, roundId));

		if (reread?.startedAt !== null) {
			throw new ConflictException(`Round ${roundId} already advanced`);
		}

		await tx
			.update(schema.rounds)
			.set({ startedAt: new Date() })
			.where(eq(schema.rounds.id, roundId));

		await tx.insert(schema.roundAlgorithms).values({
			roundId,
			algorithm: 'bubble'
		});
	}
}
