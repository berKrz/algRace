import type { AlgorithmName } from '@/sorting/algorithms';

//Payload shape for the `algorithm-progress` SNS topic
//Published by the Sorter, consumed here (WS fan-out) and by the Referee (heartbeats)
export interface ProgressMessage {
	round_id: string;
	algorithm: AlgorithmName;
	progress: number;
}

/**
 * One algorithm's outcome in `round.finished`. `execution_ms` is null when
 * the algorithm never finished (killed, crashed, timed out)
 * Clients treat every algorithm with a non-null time as 100% done: its final progress
 * frame travels a different queue and can arrive after this message
 */
export interface AlgorithmResult {
	algorithm: AlgorithmName;
	execution_ms: number | null;
}

// Discriminated union of every frame the server pushes to connected WebSocket clients
export type ServerMessage =
	| {
			type: 'algorithm.progress';
			round_id: string;
			algorithm: AlgorithmName;
			progress: number;
	  }
	| {
			type: 'round.finished';
			round_id: string;
			winner_algorithm: AlgorithmName | null;
			/** Fastest first; algorithms that didn't finish last */
			results: AlgorithmResult[];
	  };
