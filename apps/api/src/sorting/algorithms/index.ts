import { bubbleSort } from './bubble';

/**
 * The fixed roster, in display order. Single source of truth: the type
 * below and the Postgres `algorithm` enum are both derived from it.
 */
export const ALGORITHM_NAMES = [
	'bubble',
	'insertion',
	'merge',
	'quick',
	'tim',
	'counting',
	'radix',
	'heap'
] as const;

export type AlgorithmName = (typeof ALGORITHM_NAMES)[number];

export type SortFn = (view: Int32Array) => void;

export const algorithms: Partial<Record<AlgorithmName, SortFn>> = {
	bubble: bubbleSort
};
