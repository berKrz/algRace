/**
 * End-of-run cleanup, run by scripts/test.sh after `bun test` exits for any
 * reason (pass, fail or Ctrl-C). Each suite drops its own database on
 * teardown; this catches what suites that never reached teardown left
 * behind. Only unused databases are dropped (see dropOrphanSuiteDatabases),
 * so a test run in another terminal is unaffected.
 */
import { dropOrphanSuiteDatabases } from './test-db';

const dropped = await dropOrphanSuiteDatabases();
if (dropped.length > 0) {
	console.log(
		`test cleanup: dropped ${dropped.length} leftover test database(s): ${dropped.join(', ')}`
	);
}
