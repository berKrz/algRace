#!/usr/bin/env bash
# Run the test suite with one worker process per CPU core, then drop any
# per-suite test databases left behind by suites that never reached their
# teardown (a crash, Ctrl-C). The EXIT trap runs on success, failure and
# interrupt alike, and keeps bun test's exit status, so CI still sees failures.
#
# Extra arguments are passed to bun test, e.g. `scripts/test.sh integration`.
set -u
cd "$(dirname "$0")/.."

export NODE_ENV=test

cleanup() {
	bun test/integration/cleanup.ts || echo "test cleanup failed (ignored)" >&2
}
trap cleanup EXIT

bun test --parallel "$@"
