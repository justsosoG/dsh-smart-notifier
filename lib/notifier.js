/** Bounded, non-blocking notification queue shared by every platform backend. */

import { appendFileSync, mkdirSync, renameSync, statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';

const LOG_LIMIT_BYTES = 256 * 1024;
const MAX_PENDING = 64;

/** Append NDJSON diagnostic lines to `$DSH_HOME/dsh-smart-notifier/log.ndjson`. */
export function createLogger(enabled, dir) {
	if (!enabled || !dir) return () => {};
	let path;
	try {
		mkdirSync(dir, { recursive: true });
		path = join(dir, 'log.ndjson');
	} catch {
		return () => {};
	}
	return (level, message, extra) => {
		try {
			const info = statSync(path, { throwIfNoEntry: false });
			if (info && info.size > LOG_LIMIT_BYTES) {
				const backup = `${path}.1`;
				try { unlinkSync(backup); } catch { /* no previous backup */ }
				try { renameSync(path, backup); } catch { /* another writer rotated */ }
			}
			const line = JSON.stringify({ ts: Date.now(), level, message, ...(extra === undefined ? {} : { extra }) });
			appendFileSync(path, `${line}\n`, 'utf8');
		} catch {
			/* diagnostics must never break a notification */
		}
	};
}

/**
 * Create a queue over a platform backend.
 *
 * `backend.send(input)` may be sync or async; `backend.idleMs()` is optional and
 * only used when `skipIfIdleBelowMs` is positive. `backend.ready()` is awaited
 * once before the first notification so branding/protocol setup can settle.
 */
export function createNotifier(config, backend, deps = {}) {
	const log = typeof deps.logger === 'function' ? deps.logger : () => {};
	const send = typeof deps.send === 'function' ? deps.send : backend.send.bind(backend);
	const idleMs = typeof deps.idleMs === 'function'
		? deps.idleMs
		: (typeof backend.idleMs === 'function' ? backend.idleMs.bind(backend) : async () => Infinity);
	const inflight = new Set();
	const pending = [];
	let draining = false;
	let readyPromise = Promise.resolve();

	function setReady(promise) {
		readyPromise = Promise.resolve(promise).catch(() => undefined);
	}

	function admit(input) {
		if (!config.enabled) return;
		if (inflight.size >= config.maxConcurrent) {
			if (pending.length >= MAX_PENDING) {
				log('warn', 'notifier: pending queue full, dropped one', { pending: pending.length });
				return;
			}
			pending.push(input);
			log('info', 'notifier: queued', { pending: pending.length });
			return;
		}
		dispatch(input);
	}

	function notifyWhenReady(input) {
		readyPromise.then(() => admit(input), () => admit(input));
	}

	function drain() {
		if (draining) return;
		draining = true;
		try {
			while (inflight.size < config.maxConcurrent && pending.length > 0) admit(pending.shift());
		} finally {
			draining = false;
		}
	}

	function dispatch(input) {
		const task = (async () => {
			try {
				const gate = Number.isFinite(input.skipIfIdleBelowMs) && input.skipIfIdleBelowMs > 0
					? Math.round(input.skipIfIdleBelowMs)
					: 0;
				if (gate > 0) {
					const idle = await idleMs();
					if (Number.isFinite(idle) && idle < gate) {
						log('info', 'notifier: skipped because user is active', { idleMs: idle, gate });
						return;
					}
				}
				await send(input);
				log('debug', 'notifier: dispatched', { title: input.title, body: input.body });
			} catch (error) {
				log('warn', 'notifier: delivery failed', String(error && error.message ? error.message : error));
			}
		})().then(() => {
			inflight.delete(task);
			queueMicrotask(drain);
		});
		inflight.add(task);
		if (typeof task.unref === 'function') task.unref();
	}

	return { notify: admit, notifyWhenReady, setReady, inflight, pending };
}
