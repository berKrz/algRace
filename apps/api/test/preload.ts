import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * nestjs-cls creates its shared AsyncLocalStorage on import and calls
 * `enterWith()` on it (a workaround for a Node < 24 context leak in guards
 * and middleware, which we don't use). Under `bun test`, a top-level
 * `enterWith()` stops the runner from noticing that tests and hooks have
 * finished: every suite hangs until its timeout.
 *
 * nestjs-cls only creates the instance if none is registered under its
 * global key, so registering a plain one first skips the `enterWith()`.
 * Tests only: the app itself is unaffected.
 */
const NESTJS_CLS_ALS = Symbol.for('nestjs-cls:AsyncLocalStorage');
(globalThis as Record<symbol, unknown>)[NESTJS_CLS_ALS] ??=
	new AsyncLocalStorage();
