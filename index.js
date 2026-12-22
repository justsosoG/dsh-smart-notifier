/**
 * dsh-smart-notifier - Host half.
 *
 * Pure observer of DeepSeek Harness events; raises a native desktop
 * notification on Windows or macOS when:
 *   - a root session's turn finishes (`turn/end`, reason `completed`)
 *   - the model asks the user to choose (`user-questions/request`)
 *   - the model requests approval (`approval/request`)
 *
 * The two `request` events are scoped waterfalls. Listeners are therefore
 * registered on the service root with `{ global: true }` and always call
 * `next()` unchanged, so approval/question decisions are never affected.
 */

import { DEFAULT_CONFIG, dataDir, effectivePlatform, normalizeConfig } from './lib/config.js';
import { createLogger, createNotifier } from './lib/notifier.js';
import { ensurePermissions } from './lib/permissions.js';
import { SessionTracker } from './lib/state.js';
import { createMacosBackend } from './lib/platforms/macos.js';
import { createWindowsBackend } from './lib/platforms/windows.js';

/** Loader row identity; mirrors `package.json` `name`. */
export const name = 'dsh-smart-notifier';

/** No hard service dependency: headless profiles must still activate. */
export const inject = [];

/** Resolve a platform backend. Exported for offline tests. */
export function backendFor(config, dir, log, platform = effectivePlatform(config)) {
	if (platform === 'win32') return createWindowsBackend(config, dir, log);
	if (platform === 'darwin') return createMacosBackend(config, dir, log);
	return null;
}

export function apply(ctx, config, deps = {}) {
	const resolved = normalizeConfig(config);
	const dir = typeof deps.dataDir === 'string' ? deps.dataDir : dataDir();
	const log = typeof deps.logger === 'function' ? deps.logger : createLogger(resolved.log, dir);
	const platform = typeof deps.platform === 'string' ? deps.platform : effectivePlatform(resolved);

	log('info', 'dsh-smart-notifier: activating', { platform, config: { ...resolved } });
	if (!resolved.enabled) {
		log('info', 'dsh-smart-notifier: disabled by config');
		return { config: resolved, platform };
	}
	const backend = deps.backend || backendFor(resolved, dir, log, platform);
	if (!backend) {
		log('warn', 'dsh-smart-notifier: unsupported platform', { platform });
		return { config: resolved, platform };
	}

	const notifier = createNotifier(resolved, backend, { logger: log, ...deps });
	const ready = typeof backend.init === 'function' ? backend.init() : Promise.resolve();
	notifier.setReady(ready);

	const tracker = new SessionTracker(resolved, (input) => notifier.notifyWhenReady(input), log);
	// Cordis 4 exposes the application root through Context.root (a symbol),
	// not a `root` service. `{ global: true }` skips the scoped event filter.
	const root = ctx[Symbol.for('cordis.root')] || ctx;
	const OBSERVE = { global: true };

	// Own disposers in this plugin's context even though the listeners live on
	// the service root, so unloading the plugin removes them cleanly.
	let dispose = () => {};
	ctx.effect(() => {
		const add = (event, listener) => {
			const dispose = root.on(event, listener, OBSERVE);
			if (dispose && typeof dispose === 'object' && typeof dispose[Symbol.dispose] === 'function') {
				return () => dispose[Symbol.dispose]();
			}
			return typeof dispose === 'function' ? dispose : () => {};
		};

		const list = [
			add('session/event', (session, event) => {
				try {
					if (resolved.probe) log('info', 'probe: session/event', { type: event?.type, session: session?.id });
					tracker.handleSessionEvent(session, event);
				} catch (error) {
					log('error', 'dsh-smart-notifier: session/event listener failed', String(error));
				}
			}),
			add('user-questions/request', (request, next) => {
				try {
					tracker.handleQuestion(request);
				} catch (error) {
					log('error', 'dsh-smart-notifier: question listener failed', String(error));
				}
				return next();
			}),
			add('approval/request', (request, next) => {
				try {
					tracker.handleApproval(request);
				} catch (error) {
					log('error', 'dsh-smart-notifier: approval listener failed', String(error));
				}
				return next();
			}),
			add('session/disposed', (session) => {
				if (session && session.id) tracker.dispose(session.id);
			})
		];

		if (resolved.probe) {
			log('info', 'dsh-smart-notifier: probe enabled', { sameRoot: root === ctx });
			list.push(add('dsh-smart-notifier/self-test', (value) => log('info', 'probe: self-test', { value })));
			if (typeof root.emit === 'function') root.emit('dsh-smart-notifier/self-test', 'local');
		}

		dispose = () => {
			for (const item of list) {
				try { item(); } catch { /* ignore teardown errors */ }
			}
		};
		return dispose;
	});

	log('info', 'dsh-smart-notifier: listeners registered', { sameRoot: root === ctx });

	// After the platform backend has settled (branding/protocol setup), check
	// OS permissions and show a guided dialog when something is missing.
	const permissionCheck = Promise.resolve(ready).then(() => new Promise((resolve) => {
		const timer = setTimeout(() => {
			resolve(ensurePermissions(resolved, backend, dir, log));
		}, 600);
		if (typeof timer.unref === 'function') timer.unref();
	})).catch((error) => {
		log('warn', 'dsh-smart-notifier: permission check failed', String(error));
		return { checked: false, missing: [] };
	});

	return { config: resolved, platform, notifier, tracker, dispose, permissionCheck };
}

export { DEFAULT_CONFIG };
