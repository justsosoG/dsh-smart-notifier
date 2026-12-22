/**
 * macOS notification backend.
 *
 * Two modes:
 *   - `branded` (preferred): a small self-contained Swift helper app bundled
 *     with the plugin posts UNUserNotificationCenter notifications under its
 *     own bundle ID and icon, and focuses DeepSeek Harness when clicked.
 *   - `osascript` fallback: `/usr/bin/osascript display notification`, which
 *     works without any permission setup on every macOS version (attributed to
 *     Script Editor, no click handler).
 *
 * `auto` uses the branded helper when authorized, tries it once when
 * not-determined (so the user can grant permission), and falls back to
 * osascript otherwise.
 */

import { execFile } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { prunePromptFiles, writePromptFile } from '../permissions.js';

const execFileAsync = promisify(execFile);
export const HELPER_BUNDLE_ID = 'fun.qinghuan.dshSmartNotifier';
const HARNESS_BUNDLE_ID = 'com.deepseek.dsh';
export const NOTIFICATION_SETTINGS_URL = 'x-apple.systempreferences:com.apple.Notifications-Settings.extension';

export function packageRoot() {
	return dirname(dirname(dirname(fileURLToPath(import.meta.url))));
}

/** Quote a literal string for an AppleScript string expression. */
export function appleScriptString(value) {
	return `"${String(value === undefined || value === null ? '' : value)
		.replace(/\\/g, '\\\\')
		.replace(/"/g, '\\"')
		.replace(/\r|\n/g, ' ')}"`;
}

/** Build the osascript fallback command. */
export function osascriptSource(title, body, sound = true) {
	const audio = sound ? ' sound name "default"' : '';
	return `display notification ${appleScriptString(body)} with title ${appleScriptString(title)}${audio}`;
}

/** Replace CFBundleDisplayName in a staged Info.plist without touching the compiled binary. */
function setDisplayName(plistPath, displayName) {
	let xml = readFileSync(plistPath, 'utf8');
	const escaped = String(displayName).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
	const pattern = /(<key>CFBundleDisplayName<\/key>\s*<string>)([^<]*)(<\/string>)/;
	if (pattern.test(xml)) {
		xml = xml.replace(pattern, `$1${escaped}$3`);
	} else {
		xml = xml.replace('</dict>', `  <key>CFBundleDisplayName</key>\n  <string>${escaped}</string>\n</dict>`);
	}
	writeFileSync(plistPath, xml, 'utf8');
}

/** Stage the helper app into a stable user-owned directory and register it with LaunchServices. */
export async function stageHelper(config, dataDir, log = () => {}) {
	if (process.platform !== 'darwin') return { ok: false, reason: 'not-macos' };
	const source = join(packageRoot(), 'macos', 'Notifier.app');
	const binary = join(source, 'Contents', 'MacOS', 'Notifier');
	if (!existsSync(binary)) {
		log('warn', 'macos: bundled helper binary missing; using osascript fallback', { source });
		return { ok: false, reason: 'helper-missing' };
	}
	const target = join(dataDir, 'macos', 'Notifier.app');
	if (!existsSync(target)) {
		try {
			mkdirSync(dirname(target), { recursive: true });
			cpSync(source, target, { recursive: true });
		} catch (error) {
			log('warn', 'macos: could not stage helper app', String(error));
			return { ok: false, reason: 'stage-failed' };
		}
	}
	const plist = join(target, 'Contents', 'Info.plist');
	const iconTarget = join(target, 'Contents', 'Resources', 'AppIcon.icns');
	try {
		// Always refresh the staged copy so rebuilt helper binaries take effect.
		cpSync(source, target, { recursive: true });
		if (config.registerAppId) setDisplayName(plist, config.title);
		const icon = config.icon || join(packageRoot(), 'icon.icns');
		if (existsSync(icon)) cpSync(icon, iconTarget);
		await execFileAsync('/usr/bin/codesign', ['-s', '-', '--force', '--deep', target], { timeout: 10000 });
		const lsregister = '/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister';
		if (existsSync(lsregister)) {
			await execFileAsync(lsregister, ['-f', target], { timeout: 10000 });
		}
		log('info', 'macos: helper app staged', { target, bundleId: HELPER_BUNDLE_ID });
		return { ok: true, target, binary: join(target, 'Contents', 'MacOS', 'Notifier') };
	} catch (error) {
		log('warn', 'macos: helper staging failed; using osascript fallback', String(error));
		return { ok: false, reason: 'setup-failed', target };
	}
}

/** Ask the helper for its current notification authorization status. */
export async function authorizationStatus(binary) {
	if (!binary || !existsSync(binary)) return 'unavailable';
	try {
		const { stdout } = await execFileAsync(binary, ['--status'], { timeout: 5000 });
		const status = stdout.trim();
		if (status === 'authorized' || status === 'denied' || status === 'not-determined') return status;
		return 'unavailable';
	} catch {
		return 'unavailable';
	}
}

/** Keyboard/mouse idle time in milliseconds from IOHIDSystem. */
export async function idleMs() {
	try {
		const { stdout } = await execFileAsync('/usr/bin/ioreg', ['-c', 'IOHIDSystem'], { timeout: 5000 });
		const match = /"HIDIdleTime"\s*=\s*(\d+)/.exec(stdout);
		if (match) return Number(match[1]) / 1e6;
	} catch { /* fall through */ }
	return Infinity;
}

/** Run a short-lived notification command; resolve to true only on exit code 0. */
function runDetached(command, args, timeoutMs, log) {
	return execFileAsync(command, args, { timeout: timeoutMs, maxBuffer: 64 * 1024 })
		.then(() => true)
		.catch((error) => {
			log('warn', 'macos: notification process failed', String(error && error.message ? error.message : error));
			return false;
		});
}

/** Build the macOS backend for a normalized config and data directory. */
export function createMacosBackend(config, dataDir, log = () => {}) {
	let helper = null;
	let statusPromise = null;

	function init() {
		if (!statusPromise) {
			statusPromise = (async () => {
				if (config.macMode !== 'osascript' && config.registerAppId) {
					helper = await stageHelper(config, dataDir, log);
				} else {
					const bundled = join(packageRoot(), 'macos', 'Notifier.app', 'Contents', 'MacOS', 'Notifier');
					const staged = join(dataDir, 'macos', 'Notifier.app', 'Contents', 'MacOS', 'Notifier');
					const binary = existsSync(staged) ? staged : bundled;
					helper = existsSync(binary) ? { ok: true, binary } : { ok: false, reason: 'disabled' };
				}
				const status = helper.ok ? await authorizationStatus(helper.binary) : 'unavailable';
				log('info', 'macos: helper status', { ok: helper.ok, status, mode: config.macMode });
				return status;
			})();
		}
		return statusPromise;
	}

	async function sendWithHelper(input) {
		const args = [
			input.title,
			input.body,
			`--sound=${config.sound ? '1' : '0'}`,
			`--focus=${config.focusOnClick ? '1' : '0'}`,
			`--target=${HARNESS_BUNDLE_ID}`
		];
		return runDetached(helper.binary, args, config.timeoutMs, log);
	}

	async function sendWithOsascript(input) {
		return runDetached('/usr/bin/osascript', ['-e', osascriptSource(input.title, input.body, config.sound)], config.timeoutMs, log);
	}

	return {
		init,
		idleMs,
		async checkPermissions() {
			await init();
			if (config.macMode === 'osascript') {
				return [{
					id: 'notifications',
					label: '系统通知',
					granted: true,
					canRequest: false,
					description: `已使用 osascript 兜底通道（署名由系统决定）`
				}];
			}
			const status = helper.ok ? await authorizationStatus(helper.binary) : 'unavailable';
			const items = [];
			if (!helper.ok) {
				items.push({
					id: 'helper',
					label: '通知助手',
					granted: false,
					canRequest: false,
					description: '助手 App 未就绪，请确认 macos/Notifier.app 存在或运行 npm run build:mac'
				});
			}
			items.push({
				id: 'notifications',
				label: '系统通知',
				granted: status === 'authorized',
				canRequest: status === 'not-determined',
				status,
				settingsUrl: NOTIFICATION_SETTINGS_URL,
				description: status === 'authorized'
					? '已授权'
					: status === 'denied'
						? '已被系统拒绝，请在「系统设置 → 通知」中允许 DeepSeek Harness'
						: status === 'not-determined'
							? '尚未授权，点击「允许通知」即可开启'
							: '无法读取授权状态，请在「系统设置 → 通知」中确认'
			});
			return items;
		},
		async promptPermission(payload) {
			await init();
			if (!helper.ok) return { action: 'unavailable' };
			const path = writePromptFile(dataDir, payload);
			prunePromptFiles(dataDir);
			try {
				const { stdout } = await execFileAsync(helper.binary, ['--prompt', path], {
					timeout: Math.max(config.timeoutMs, 120000),
					maxBuffer: 64 * 1024
				});
				const action = stdout.trim() || 'dismissed';
				return { action };
			} catch (error) {
				log('warn', 'macos: permission dialog failed', String(error && error.message ? error.message : error));
				return { action: 'failed' };
			}
		},
		async send(input) {
			if (config.macMode === 'osascript') {
				if (await sendWithOsascript(input)) return;
				throw new Error('osascript notification failed');
			}
			await init();
			if (!helper.ok) {
				if (await sendWithOsascript(input)) return;
				throw new Error('osascript notification failed');
			}
			if (config.macMode === 'branded') {
				if (await sendWithHelper(input)) return;
				throw new Error('branded helper notification failed');
			}
			const status = await authorizationStatus(helper.binary);
			if (status === 'authorized') {
				if (await sendWithHelper(input)) return;
			} else if (status === 'not-determined') {
				// Give the helper one chance to show the system permission
				// prompt; when it exits non-zero, fall back so the user still
				// gets a banner.
				if (await sendWithHelper(input)) return;
			}
			if (await sendWithOsascript(input)) return;
			throw new Error('every macOS notification channel failed');
		}
	};
}
