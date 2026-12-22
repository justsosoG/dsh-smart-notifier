/**
 * Permission detection and guided authorization dialogs.
 *
 * Runs once when the plugin activates: checks the platform's notification
 * permissions, and when something is missing shows a native dialog that either
 * requests authorization directly (macOS, not-determined) or opens the OS
 * settings pane (macOS denied / Windows notification settings).
 *
 * A cooldown prevents the dialog from reappearing on every restart after the
 * user chose "Later".
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const STATE_FILE = 'permission-state.json';
const PROMPT_DIR = 'prompt';
/** Outcomes where the user never saw or answered the dialog; these must not snooze. */
const UNSHOWN_ACTIONS = new Set(['not-shown', 'failed', 'timeout', 'unavailable', 'unknown']);

export function readPromptState(dir) {
	try {
		const raw = readFileSync(join(dir, STATE_FILE), 'utf8');
		const parsed = JSON.parse(raw);
		return parsed && typeof parsed === 'object' ? parsed : {};
	} catch {
		return {};
	}
}

export function recordPrompt(dir, action, missingIds, now = Date.now()) {
	try {
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, STATE_FILE), JSON.stringify({
			lastPromptAt: now,
			lastAction: action,
			lastMissing: missingIds
		}, null, 2), 'utf8');
	} catch {
		/* snooze state is best-effort */
	}
}

export function canPrompt(state, cooldownMs, now = Date.now()) {
	if (!Number.isFinite(cooldownMs) || cooldownMs <= 0) return true;
	const last = state.lastPromptAt;
	return typeof last !== 'number' || now - last >= cooldownMs;
}

/** Build the human-readable dialog payload from the missing permission items. */
export function buildPromptPayload(config, missing) {
	const lines = missing.map((item) => `• ${item.label}：${item.description || '未开启'}`);
	const firstRequestable = missing.find((item) => item.canRequest);
	const settingsUrl = missing.find((item) => typeof item.settingsUrl === 'string' && item.settingsUrl.length > 0)?.settingsUrl || '';
	const message = [
		`「${config.title}」任务通知还缺少以下权限，收到消息时可能不会弹出横幅：`,
		...lines,
		firstRequestable
			? '点击「允许通知」即可授权；若系统未弹出确认框，请到系统设置中开启。'
			: '点击「打开通知设置」后，找到对应通知项并开启允许通知。'
	].join('\n\n');
	return {
		title: '任务通知需要授权',
		message,
		primaryLabel: firstRequestable ? '允许通知' : '',
		secondaryLabel: settingsUrl ? (firstRequestable ? '打开通知设置' : '打开通知设置') : '',
		cancelLabel: '稍后',
		settingsUrl,
		canRequest: Boolean(firstRequestable),
		missingIds: missing.map((item) => item.id)
	};
}

/** Write a UTF-8 prompt payload file; returns its absolute path. */
export function writePromptFile(dir, payload) {
	const promptDir = join(dir, PROMPT_DIR);
	mkdirSync(promptDir, { recursive: true });
	const stamp = `${process.pid}-${Date.now()}`;
	const path = join(promptDir, `payload-${stamp}.json`);
	writeFileSync(path, JSON.stringify(payload), 'utf8');
	return path;
}

/** Keep the prompt payload directory small. */
export function prunePromptFiles(dir, maxFiles = 20) {
	try {
		const promptDir = join(dir, PROMPT_DIR);
		if (!existsSync(promptDir)) return;
		const files = [];
		for (const name of readdirSync(promptDir)) {
			if (!name.startsWith('payload-') || !name.endsWith('.json')) continue;
			const full = join(promptDir, name);
			try { files.push({ full, mtimeMs: statSync(full).mtimeMs }); } catch { /* ignore */ }
		}
		if (files.length > maxFiles) {
			files.sort((a, b) => b.mtimeMs - a.mtimeMs);
			for (const file of files.slice(maxFiles)) {
				try { unlinkSync(file.full); } catch { /* already gone */ }
			}
		}
	} catch { /* best-effort */ }
}

/**
 * Check permissions and optionally show the native guidance dialog.
 * Never throws: a permission failure must not prevent activation.
 */
export async function ensurePermissions(config, backend, dir, log = () => {}) {
	if (!config.enabled || !config.permissionCheck) return { checked: false, missing: [] };
	try {
		const checks = typeof backend.checkPermissions === 'function'
			? await backend.checkPermissions()
			: [];
		const missing = checks.filter((item) => !item.granted);
		log('info', 'permissions: checked', { missing: missing.map((item) => item.id) });
		if (missing.length === 0) return { checked: true, missing: [], prompted: false };
		if (!config.permissionPrompt || typeof backend.promptPermission !== 'function') {
			return { checked: true, missing, prompted: false };
		}
		const state = readPromptState(dir);
		if (!canPrompt(state, config.permissionPromptCooldownMs)) {
			log('info', 'permissions: dialog skipped (cooldown)', { lastPromptAt: state.lastPromptAt });
			return { checked: true, missing, prompted: false };
		}
		const payload = buildPromptPayload(config, missing);
		const result = await backend.promptPermission(payload, missing);
		const action = result && typeof result.action === 'string' ? result.action : 'unknown';
		// Only a real user decision may start the cooldown. When the dialog never
		// appeared, the next start must try again instead of staying silent.
		if (!UNSHOWN_ACTIONS.has(action)) {
			recordPrompt(dir, action, payload.missingIds);
		}
		log('info', 'permissions: guidance dialog result', { missing: payload.missingIds, action });
		return { checked: true, missing, prompted: !UNSHOWN_ACTIONS.has(action), action };
	} catch (error) {
		log('warn', 'permissions: check failed', String(error && error.message ? error.message : error));
		return { checked: false, missing: [], error: String(error) };
	}
}
