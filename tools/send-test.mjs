#!/usr/bin/env node
/** Send one real notification through the plugin's own backend on this machine. */

import { DEFAULT_CONFIG, dataDir, effectivePlatform, normalizeConfig } from '../lib/config.js';
import { createLogger, createNotifier } from '../lib/notifier.js';
import { backendFor } from '../index.js';

const body = process.argv.slice(2).join(' ') || '这是一条测试通知';
const config = normalizeConfig({});
const dir = dataDir();
const log = createLogger(true, dir);
const platform = effectivePlatform(config);
const backend = backendFor(config, dir, log, platform);

if (!backend) {
	console.error(`Unsupported platform: ${platform}`);
	process.exit(1);
}

console.log(`Sending via ${platform}: ${config.title} / ${body}`);
const notifier = createNotifier(config, backend, { logger: log });
const ready = typeof backend.init === 'function' ? backend.init() : Promise.resolve();
notifier.setReady(ready);
notifier.notifyWhenReady({ title: config.title, body, skipIfIdleBelowMs: 0 });

await ready;
const deadline = Date.now() + 12000;
while (notifier.inflight.size > 0 && Date.now() < deadline) {
	await Promise.race([
		Promise.allSettled([...notifier.inflight]),
		new Promise((resolve) => setTimeout(resolve, 200))
	]);
}
console.log(`Log: ${dir}/log.ndjson`);
