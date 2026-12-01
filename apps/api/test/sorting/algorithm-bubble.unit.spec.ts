import { describe, expect, it } from 'bun:test';

import { bubbleSort } from '@/sorting/algorithms/bubble';
import { generate } from '@/sorting/dataset/generate';

function isSorted(view: Int32Array): boolean {
	for (let i = 1; i < view.length; i++) {
		if (view[i - 1] > view[i]) return false;
	}
	return true;
}

/** Sort a copy of `values` and return it as a plain array for comparison. */
function sorted(values: number[]): number[] {
	const view = Int32Array.from(values);
	bubbleSort(view);
	return Array.from(view);
}

describe('bubbleSort', () => {
	it('handles an empty array', () => {
		expect(sorted([])).toEqual([]);
	});

	it('sorts an array with duplicates', () => {
		expect(sorted([3, 1, 4, 1, 5, 9, 2, 6, 5, 3, 5])).toEqual([
			1, 1, 2, 3, 3, 4, 5, 5, 5, 6, 9
		]);
	});

	it('leaves an already-sorted array sorted (exits on first pass)', () => {
		expect(sorted([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])).toEqual([
			1, 2, 3, 4, 5, 6, 7, 8, 9, 10
		]);
	});

	it('sorts a nearly-sorted array (exercises early exit)', () => {
		expect(sorted([1, 2, 3, 5, 4, 6, 7, 8, 9, 10])).toEqual([
			1, 2, 3, 4, 5, 6, 7, 8, 9, 10
		]);
	});

	it('sorts a reversed array (worst case)', () => {
		expect(sorted([5, 4, 3, 2, 1])).toEqual([1, 2, 3, 4, 5]);
	});

	it('sorts a generated random dataset', () => {
		const view = Int32Array.from(
			generate(42, 1000, 'random', { min: 0, max: 10_000 })
		);
		bubbleSort(view);
		expect(isSorted(view)).toBe(true);
	});
});
