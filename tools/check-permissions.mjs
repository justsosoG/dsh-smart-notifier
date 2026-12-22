#!/usr/bin/env node
/** Check required OS permissions and optionally show the guided dialog. */

import { dataDir, effectivePlatform, normalizeConfig } from '../lib/config.js';
import { createLogger } from '../lib/notifier.js';
import { ensurePermissions } from '../lib/permissions.js';
import { backendFor } from '../index.js';

const config = normalizeConfig({});
const dir = dataDir();
const log = createLogger(true, dir);
const platform = effectivePlatform(config);
const backend = backendFor(config, dir, log, platform);
if (!backend) {
	console.error(`Unsupported platform: ${platform}`);
	process.exit(1);
}

const checks = await backend.checkPermissions();
for (const item of checks) {
	console.log(`${item.granted ? 'OK  ' : 'MISS'} ${item.id.padEnd(14)} ${item.label}: ${item.description || ''}`);
}
if (checks.every((item) => item.granted)) {
	console.log('All required permissions are granted.');
	process.exit(0);
}

if (process.argv.includes('--prompt')) {
	const result = await ensurePermissions(
		normalizeConfig({ permissionPromptCooldownMs: 0 }),
		backend,
		dir,
		log
	);
	console.log('Prompt result:', result.action || 'none');
} else {
	console.log('Run with --prompt to show the guided authorization dialog.');
}
