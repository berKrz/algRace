import { pgEnum } from 'drizzle-orm/pg-core';

import { ALGORITHM_NAMES } from '@/sorting/algorithms';

// Value order is the enum's sort order in Postgres; it follows the roster
export const algorithmEnum = pgEnum('algorithm', ALGORITHM_NAMES);

export const consumerEnum = pgEnum('consumer', ['settler']);
