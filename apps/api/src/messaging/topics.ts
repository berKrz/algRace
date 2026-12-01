export const TOPICS = {
	ALGORITHM_PROGRESS: 'algorithm-progress',
	ROUND_RESOLVED: 'round-resolved'
} as const;

export type TopicName = (typeof TOPICS)[keyof typeof TOPICS];

export const QUEUES = {
	GATEWAY_ALGORITHM_PROGRESS: 'gateway-algorithm-progress',
	REFEREE_ALGORITHM_PROGRESS: 'referee-algorithm-progress',
	SETTLER_ROUND_RESOLVED: 'settler-round-resolved'
} as const;

export type QueueName = (typeof QUEUES)[keyof typeof QUEUES];

export const QUEUE_SUBSCRIPTIONS: Record<QueueName, TopicName> = {
	[QUEUES.GATEWAY_ALGORITHM_PROGRESS]: TOPICS.ALGORITHM_PROGRESS,
	[QUEUES.REFEREE_ALGORITHM_PROGRESS]: TOPICS.ALGORITHM_PROGRESS,
	[QUEUES.SETTLER_ROUND_RESOLVED]: TOPICS.ROUND_RESOLVED
};

/**
 * Prefix applied to real AWS resource names at provisioning time. Lets
 * tests and dev coexist on a single MiniStack endpoint without colliding.
 * In-code references use the unprefixed logical names; only the SNS/SQS
 * boundary ever sees the prefixed form.
 *
 * RESOURCE_PREFIX, when set, wins: the integration harness gives every test
 * suite its own (`test_<suiteId>_`) so suites running in parallel get
 * separate topics and queues. Otherwise `test_` under NODE_ENV=test and
 * nothing in dev.
 */
export function resourcePrefix(): string {
	return (
		process.env.RESOURCE_PREFIX ??
		(process.env.NODE_ENV === 'test' ? 'test_' : '')
	);
}
