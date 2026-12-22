#!/usr/bin/env node
/** Offline smoke tests: no OS notifications, no registry writes, no network. */

import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { DEFAULT_CONFIG, dataDir, effectivePlatform, normalizeConfig } from '../lib/config.js';
import { createLogger, createNotifier } from '../lib/notifier.js';
import { SessionTracker, isSubagentSession, textOfMessage } from '../lib/state.js';
import { appleScriptString, osascriptSource } from '../lib/platforms/macos.js';
import { toastMarkup, xmlText } from '../lib/platforms/windows.js';
import { buildPromptPayload, canPrompt, readPromptState, recordPrompt } from '../lib/permissions.js';
import { apply, name } from '../index.js';

let passed = 0;
function test(label, fn) {
	try {
		fn();
		passed += 1;
	} catch (error) {
		console.error(`FAIL ${label}: ${error && error.stack ? error.stack : error}`);
		process.exitCode = 1;
	}
}
async function testAsync(label, fn) {
	try {
		await fn();
		passed += 1;
	} catch (error) {
		console.error(`FAIL ${label}: ${error && error.stack ? error.stack : error}`);
		process.exitCode = 1;
	}
}

// --- config ---
test('normalizeConfig applies defaults', () => {
	const c = normalizeConfig(undefined);
	assert.deepEqual(c, DEFAULT_CONFIG);
});
test('normalizeConfig clamps numbers and rejects bad enums', () => {
	const c = normalizeConfig({
		minTurnMs: -5, quietWhenActiveMs: 99999999, maxConcurrent: 0,
		timeoutMs: 10, platform: 'linux', macMode: 'bad', enabled: 'yes', title: '  '
	});
	assert.equal(c.minTurnMs, 0);
	assert.equal(c.quietWhenActiveMs, 3600000);
	assert.equal(c.maxConcurrent, 1);
	assert.equal(c.timeoutMs, 1000);
	assert.equal(c.platform, 'auto');
	assert.equal(c.macMode, 'auto');
	assert.equal(c.enabled, true);
	assert.equal(c.title, DEFAULT_CONFIG.title);
});
test('effectivePlatform chooses auto or forced', () => {
	assert.equal(effectivePlatform(DEFAULT_CONFIG, 'darwin'), 'darwin');
	assert.equal(effectivePlatform(DEFAULT_CONFIG, 'win32'), 'win32');
	assert.equal(effectivePlatform(DEFAULT_CONFIG, 'linux'), 'unsupported');
	assert.equal(effectivePlatform(normalizeConfig({ platform: 'darwin' }), 'win32'), 'darwin');
});
test('dataDir uses DSH_HOME or ~/.dsh', () => {
	assert.equal(dataDir({ DSH_HOME: '/tmp/dsh-home' }), '/tmp/dsh-home/dsh-smart-notifier');
	assert.equal(dataDir({}), `${process.env.HOME}/.dsh/dsh-smart-notifier`);
});

// --- state helpers ---
test('isSubagentSession detects origin and parentSession', () => {
	assert.equal(isSubagentSession({ header: { origin: 'subagent' } }), true);
	assert.equal(isSubagentSession({ header: { parentSession: 's1' } }), true);
	assert.equal(isSubagentSession({ header: { origin: 'root' } }), false);
	assert.equal(isSubagentSession(undefined), false);
});
test('textOfMessage joins only text blocks', () => {
	assert.equal(textOfMessage({ content: [{ type: 'text', text: 'a' }, { type: 'tool_use' }, { type: 'text', text: 'b' }] }), 'a\nb');
});

// --- session folding ---
function makeTracker(overrides = {}) {
	const emitted = [];
	const config = normalizeConfig(overrides);
	const tracker = new SessionTracker(config, (item) => emitted.push(item));
	return { emitted, tracker };
}
const session = { id: 's1', header: { origin: 'root' } };

test('turn/end completed raises one notification', () => {
	const { emitted, tracker } = makeTracker();
	tracker.handleSessionEvent(session, { type: 'turn/start', time: 1000, data: { turn: 1 } });
	tracker.handleSessionEvent(session, { type: 'turn/end', time: 5000, data: { turn: 1, reason: { kind: 'completed' } } });
	assert.equal(emitted.length, 1);
	assert.equal(emitted[0].title, DEFAULT_CONFIG.title);
	assert.equal(emitted[0].body, DEFAULT_CONFIG.bodyTurnEnd);
});
test('turn/end aborted does not notify', () => {
	const { emitted, tracker } = makeTracker();
	tracker.handleSessionEvent(session, { type: 'turn/end', time: 5000, data: { reason: { kind: 'aborted' } } });
	assert.equal(emitted.length, 0);
});
test('minTurnMs filters short turns', () => {
	const { emitted, tracker } = makeTracker({ minTurnMs: 3000 });
	tracker.handleSessionEvent(session, { type: 'turn/start', time: 1000, data: { turn: 1 } });
	tracker.handleSessionEvent(session, { type: 'turn/end', time: 2000, data: { reason: { kind: 'completed' } } });
	assert.equal(emitted.length, 0);
});
test('quietWhenActiveMs is passed to the notifier', () => {
	const { emitted, tracker } = makeTracker({ quietWhenActiveMs: 15000 });
	tracker.handleSessionEvent(session, { type: 'turn/end', time: 2000, data: { reason: { kind: 'completed' } } });
	assert.equal(emitted[0].skipIfIdleBelowMs, 15000);
});
test('question and approval notifications use distinct bodies', () => {
	const { emitted, tracker } = makeTracker();
	tracker.handleQuestion({ agent: { id: 's1', session }, questions: [{}] });
	tracker.handleApproval({ agent: { id: 's1', session }, toolName: 'bash' });
	assert.deepEqual(emitted.map((e) => e.body), [DEFAULT_CONFIG.bodyQuestion, DEFAULT_CONFIG.bodyApproval]);
});
test('approval coalesces within the same step', () => {
	const { emitted, tracker } = makeTracker();
	tracker.handleSessionEvent(session, { type: 'step/start', time: 100, data: { turn: 1, step: 2 } });
	tracker.handleApproval({ agent: { id: 's1', session }, toolName: 'bash' });
	tracker.handleApproval({ agent: { id: 's1', session }, toolName: 'write' });
	assert.equal(emitted.length, 1);
	tracker.handleSessionEvent(session, { type: 'step/end', time: 200, data: { turn: 1, step: 2 } });
	tracker.handleSessionEvent(session, { type: 'step/start', time: 300, data: { turn: 1, step: 3 } });
	tracker.handleApproval({ agent: { id: 's1', session }, toolName: 'bash' });
	assert.equal(emitted.length, 2);
});
test('suppressTurnEndAfterAsk suppresses only after an ask', () => {
	const { emitted, tracker } = makeTracker({ suppressTurnEndAfterAsk: true });
	tracker.handleQuestion({ agent: { id: 's1', session } });
	tracker.handleSessionEvent(session, { type: 'turn/end', time: 1000, data: { reason: { kind: 'completed' } } });
	assert.deepEqual(emitted.map((e) => e.body), [DEFAULT_CONFIG.bodyQuestion]);
	tracker.handleSessionEvent(session, { type: 'turn/end', time: 2000, data: { reason: { kind: 'completed' } } });
	assert.equal(emitted.length, 2);
});
test('subagent sessions never notify', () => {
	const { emitted, tracker } = makeTracker();
	const child = { id: 's2', header: { origin: 'subagent', parentSession: 's1' } };
	tracker.handleSessionEvent(child, { type: 'turn/end', time: 1000, data: { reason: { kind: 'completed' } } });
	tracker.handleQuestion({ agent: { id: 's2', session: child } });
	tracker.handleApproval({ agent: { id: 's2', session: child } });
	assert.equal(emitted.length, 0);
});
test('notify switches disable individual signals', () => {
	const { emitted, tracker } = makeTracker({ notifyOnTurnEnd: false, notifyOnQuestion: false, notifyOnApproval: false });
	tracker.handleSessionEvent(session, { type: 'turn/end', time: 1000, data: { reason: { kind: 'completed' } } });
	tracker.handleQuestion({ agent: { id: 's1', session } });
	tracker.handleApproval({ agent: { id: 's1', session } });
	assert.equal(emitted.length, 0);
});
test('custom titles and bodies are honored', () => {
	const { emitted, tracker } = makeTracker({ title: 'My AI', bodyTurnEnd: 'Done!', bodyQuestion: 'Pick one', bodyApproval: 'Approve?' });
	tracker.handleSessionEvent(session, { type: 'turn/end', time: 1000, data: { reason: { kind: 'completed' } } });
	tracker.handleQuestion({ agent: { id: 's1', session } });
	tracker.handleApproval({ agent: { id: 's1', session } });
	assert.deepEqual(emitted.map((e) => `${e.title}: ${e.body}`), ['My AI: Done!', 'My AI: Pick one', 'My AI: Approve?']);
});

// --- platform markup ---
test('xmlText escapes XML entities and strips forbidden controls', () => {
	assert.equal(xmlText('a<b>&"\'\u0000c'), 'a&lt;b&gt;&amp;&quot;&apos;c');
});
test('toastMarkup includes protocol activation and optional silent audio', () => {
	const active = toastMarkup('T', 'B', true, true);
	assert.match(active, /activationType="protocol" launch="dsh-smart-notifier:\/\/focus"/);
	assert.match(active, /<text id="1">T<\/text><text id="2">B<\/text>/);
	assert.ok(!active.includes('<audio'));
	const silent = toastMarkup('T & Co', '<done>', false, false);
	assert.ok(!silent.includes('activationType'));
	assert.match(silent, /T &amp; Co/);
	assert.match(silent, /&lt;done&gt;/);
	assert.match(silent, /<audio silent="true"\/>/);
});
test('appleScriptString and osascriptSource escape quotes', () => {
	assert.equal(appleScriptString('say "hi"\\there'), '"say \\"hi\\"\\\\there"');
	assert.equal(osascriptSource('T', 'B', true), 'display notification "B" with title "T" sound name "default"');
	assert.equal(osascriptSource('T', 'B', false), 'display notification "B" with title "T"');
});

// --- queue ---
await testAsync('notifier respects concurrency cap and idle gate', async () => {
	const sent = [];
	let idle = 1000;
	const backend = {
		async send(input) {
			sent.push(input.body);
			await new Promise((r) => setTimeout(r, 10));
		},
		async idleMs() { return idle; }
	};
	const notifier = createNotifier(normalizeConfig({ maxConcurrent: 1 }), backend, { logger: () => {} });
	for (let i = 0; i < 5; i++) notifier.notify({ title: 'T', body: `b${i}`, skipIfIdleBelowMs: 0 });
	assert.equal(notifier.inflight.size, 1);
	assert.equal(notifier.pending.length, 4);
	await new Promise((r) => setTimeout(r, 80));
	assert.deepEqual(sent, ['b0', 'b1', 'b2', 'b3', 'b4']);
	idle = 100;
	notifier.notify({ title: 'T', body: 'quiet', skipIfIdleBelowMs: 500 });
	await new Promise((r) => setTimeout(r, 20));
	assert.equal(sent.length, 5);
});

await testAsync('a failing backend is logged as a failure, not as dispatched', async () => {
	const lines = [];
	const backend = {
		async send() { throw new Error('every macOS notification channel failed'); }
	};
	const notifier = createNotifier(normalizeConfig({}), backend, {
		logger: (level, message) => lines.push(`${level}:${message}`)
	});
	notifier.notify({ title: 'T', body: 'B' });
	const keepAlive = setTimeout(() => {}, 500);
	await new Promise((r) => setTimeout(r, 50));
	clearTimeout(keepAlive);
	assert.ok(lines.some((l) => l.includes('delivery failed')), `expected a failure log, got ${JSON.stringify(lines)}`);
	assert.ok(!lines.some((l) => l.includes('dispatched')), 'must not claim success');
});

// --- Host apply with stub context ---
await testAsync('apply registers global listeners and always calls next()', async () => {
	const listeners = new Map();
	const ctx = {
		on(event, listener, options) {
			const arr = listeners.get(event) || [];
			arr.push({ listener, options });
			listeners.set(event, arr);
			return { [Symbol.dispose]: () => { arr.length = 0; } };
		},
		effect(fn) { return fn(); }
	};
	const sent = [];
	const backend = { async send(input) { sent.push(input); } };
	const result = apply(ctx, {}, { backend, platform: 'darwin', dataDir: '/tmp/dsh-smart-notifier-smoke', logger: () => {} });
	assert.equal(name, 'dsh-smart-notifier');
	for (const event of ['session/event', 'user-questions/request', 'approval/request', 'session/disposed']) {
		assert.ok(listeners.has(event), `missing listener for ${event}`);
		assert.deepEqual(listeners.get(event)[0].options, { global: true });
	}
	let nextCalls = 0;
	const next = async () => { nextCalls += 1; return 'ok'; };
	const questionListener = listeners.get('user-questions/request')[0].listener;
	assert.equal(await questionListener({ agent: { id: 's1', session } }, next), 'ok');
	const approvalListener = listeners.get('approval/request')[0].listener;
	assert.equal(await approvalListener({ agent: { id: 's1', session } }, next), 'ok');
	assert.equal(nextCalls, 2);
	await new Promise((r) => setTimeout(r, 30));
	assert.equal(sent.length, 2);
	// Unload disposes the root listeners.
	result.dispose();
	assert.equal(listeners.get('session/event').length, 0);
});

// --- permissions ---
test('permission config defaults are bounded', () => {
	const c = normalizeConfig({ permissionPromptCooldownMs: -1 });
	assert.equal(c.permissionCheck, true);
	assert.equal(c.permissionPrompt, true);
	assert.equal(c.permissionPromptCooldownMs, 0);
	assert.equal(normalizeConfig({ permissionCheck: false }).permissionCheck, false);
});
test('canPrompt respects cooldown', () => {
	const now = 1800000000000;
	assert.equal(canPrompt({}, 86400000, now), true);
	assert.equal(canPrompt({ lastPromptAt: now - 5000 }, 86400000, now), false);
	assert.equal(canPrompt({ lastPromptAt: now - 90000000 }, 86400000, now), true);
	assert.equal(canPrompt({ lastPromptAt: now - 5000 }, 0, now), true);
});
test('buildPromptPayload offers direct request when status is not-determined', () => {
	const payload = buildPromptPayload(DEFAULT_CONFIG, [{
		id: 'notifications', label: '系统通知', canRequest: true,
		settingsUrl: 'x-apple.systempreferences:com.apple.Notifications-Settings.extension',
		description: '尚未授权'
	}]);
	assert.equal(payload.canRequest, true);
	assert.equal(payload.primaryLabel, '允许通知');
	assert.equal(payload.secondaryLabel, '打开通知设置');
	assert.match(payload.message, /尚未授权/);
	assert.deepEqual(payload.missingIds, ['notifications']);
});
test('buildPromptPayload opens settings without request button when denied', () => {
	const payload = buildPromptPayload(DEFAULT_CONFIG, [{
		id: 'notifications', label: '系统通知', canRequest: false,
		settingsUrl: 'ms-settings:notifications', description: '已被拒绝'
	}]);
	assert.equal(payload.canRequest, false);
	assert.equal(payload.primaryLabel, '');
	assert.equal(payload.settingsUrl, 'ms-settings:notifications');
});
test('recordPrompt and readPromptState round trip', () => {
	const dir = '/tmp/dsh-smart-notifier-perm-smoke';
	recordPrompt(dir, 'dismissed', ['notifications'], 123456);
	assert.deepEqual(readPromptState(dir), {
		lastPromptAt: 123456, lastAction: 'dismissed', lastMissing: ['notifications']
	});
});
await testAsync('apply runs permission check after backend init', async () => {
	const listeners = new Map();
	const ctx = {
		on(event, listener, options) {
			const arr = listeners.get(event) || [];
			arr.push({ listener, options });
			listeners.set(event, arr);
			return { [Symbol.dispose]: () => { arr.length = 0; } };
		},
		effect(fn) { return fn(); }
	};
	let prompted = 0;
	const backend = {
		async init() {},
		async send() {},
		async checkPermissions() {
			return [{ id: 'notifications', label: '系统通知', granted: false, canRequest: false, description: 'test' }];
		},
		async promptPermission() { prompted += 1; return { action: 'dismissed' }; }
	};
	const result = apply(ctx, { permissionPromptCooldownMs: 0 }, {
		backend, platform: 'darwin', dataDir: '/tmp/dsh-smart-notifier-perm-apply-smoke', logger: () => {}
	});
	const keepAlive = setTimeout(() => {}, 2000);
	const check = await result.permissionCheck;
	clearTimeout(keepAlive);
	assert.equal(check.checked, true);
	assert.equal(check.prompted, true);
	assert.equal(prompted, 1);
	result.dispose();
});

await testAsync('a dialog that never appeared does not start the cooldown', async () => {
	const dir = '/tmp/dsh-smart-notifier-perm-unshown-smoke';
	rmSync(dir, { recursive: true, force: true });
	const ctx = { on() { return { [Symbol.dispose]: () => {} }; }, effect(fn) { return fn(); } };
	const backend = {
		async init() {},
		async send() {},
		async checkPermissions() {
			return [{ id: 'notifications', label: '系统通知', granted: false, canRequest: false, description: 'test' }];
		},
		async promptPermission() { return { action: 'not-shown' }; }
	};
	const result = apply(ctx, { permissionPromptCooldownMs: 86400000 }, {
		backend, platform: 'darwin', dataDir: dir, logger: () => {}
	});
	const keepAlive = setTimeout(() => {}, 2000);
	const check = await result.permissionCheck;
	clearTimeout(keepAlive);
	assert.equal(check.action, 'not-shown');
	assert.equal(check.prompted, false);
	// No state written, so the next start asks again instead of staying silent.
	assert.deepEqual(readPromptState(dir), {});
	result.dispose();
});

test('createLogger is a no-op when disabled', () => {
	const log = createLogger(false, '');
	assert.equal(typeof log, 'function');
	log('info', 'should not throw');
});

console.log(`smoke: ${passed} tests passed`);
