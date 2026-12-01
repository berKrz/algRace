import { join } from 'node:path';

/**
 * Naming for the per-room sorted-reference file in SHM_DIR. Written by the
 * round-prep worker, mmapped by Sorters, deleted by the Settler after each
 * round, and swept on boot for files a crashed API left behind. One room has
 * at most one active round, so the file is keyed by room and overwritten
 * per round.
 */
export const REFERENCE_FILE_PREFIX = 'algrace-';
export const REFERENCE_FILE_SUFFIX = '-ref.bin';

export function referencePath(shmDir: string, roomId: string): string {
	return join(
		shmDir,
		`${REFERENCE_FILE_PREFIX}${roomId}${REFERENCE_FILE_SUFFIX}`
	);
}

export function isReferenceFile(name: string): boolean {
	return (
		name.startsWith(REFERENCE_FILE_PREFIX) &&
		name.endsWith(REFERENCE_FILE_SUFFIX)
	);
}
