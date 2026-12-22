/**
 * Windows notification backend: WinRT toast via PowerShell + HKCU branding and
 * click-to-focus protocol. No administrator privileges, no external packages.
 */

import { spawn } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { prunePromptFiles, writePromptFile } from '../permissions.js';
import { POWERSHELL_APP_ID } from '../config.js';

const PROTOCOL = 'dsh-smart-notifier';
const PS_ENV = 'DSH_SMART_NOTIFIER_PS';
const SPOOL_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const SPOOL_MAX_FILES = 300;

export function packageRoot() {
	return dirname(dirname(dirname(fileURLToPath(import.meta.url))));
}

export function powershellPath(configured = '') {
	if (typeof configured === 'string' && configured.trim().length > 0) return configured.trim();
	const override = typeof process.env[PS_ENV] === 'string' ? process.env[PS_ENV].trim() : '';
	if (override.length > 0) return override;
	const root = process.env.SystemRoot || 'C:\\Windows';
	return join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

/** Find the DeepSeek Harness icon PNG from process arguments, env, or install paths. */
export function harnessIconPath(env = process.env, argv = process.argv, execPath = process.execPath) {
	const candidates = [];
	const push = (value) => {
		if (typeof value === 'string' && value.trim().length > 0) candidates.push(value.trim());
	};
	push(env.DSH_SMART_NOTIFIER_ICON);
	if (env.DSH_INSTALL_DIR) push(join(env.DSH_INSTALL_DIR, 'resources', 'icon.png'));
	push(join(dirname(execPath), 'resources', 'icon.png'));
	for (const arg of argv) {
		if (typeof arg !== 'string') continue;
		const at = arg.toLowerCase().indexOf('app.asar');
		if (at < 0) continue;
		const root = arg.slice(0, at);
		push(join(root, 'resources', 'icon.png'));
		push(join(root, 'app.asar.unpacked', 'resources', 'icon.png'));
	}
	for (const base of [env.ProgramFiles, env['ProgramFiles(x86)']]) {
		if (base) {
			push(join(base, 'DeepSeek Harness', 'resources', 'icon.png'));
			push(join(base, 'dsh', 'resources', 'icon.png'));
		}
	}
	let dir = packageRoot();
	for (let depth = 0; depth < 6; depth++) {
		push(join(dir, 'resources', 'icon.png'));
		const parent = dirname(dir);
		if (parent === dir) break;
		dir = parent;
	}
	for (const candidate of candidates) {
		try {
			if (existsSync(candidate)) return candidate;
		} catch { /* keep looking */ }
	}
	return '';
}

/** Escape a value for a single-quoted PowerShell string literal. */
function psQuote(value) {
	return `'${String(value).replace(/'/g, "''")}'`;
}

/** Escape untrusted text for a Windows toast XML text node. */
export function xmlText(value) {
	return String(value === undefined || value === null ? '' : value)
		.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, '')
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;')
		.replace(/'/g, '&apos;');
}

/** Build the toast markup. `notify.ps1` loads this with LoadXml (namespace-safe). */
export function toastMarkup(title, body, focusOnClick, sound = true) {
	const attributes = focusOnClick ? ` activationType="protocol" launch="${PROTOCOL}://focus"` : '';
	const audio = sound ? '' : '<audio silent="true"/>';
	return `<toast${attributes}><visual><binding template="ToastText02">`
		+ `<text id="1">${xmlText(title)}</text>`
		+ `<text id="2">${xmlText(body)}</text>`
		+ '</binding></visual>' + audio + '</toast>';
}

/** Run a PowerShell command asynchronously, never blocking the Host event loop. */
function runPowerShell(shell, script, timeoutMs = 15000) {
	return new Promise((resolve) => {
		let child;
		try {
			child = spawn(shell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], {
				stdio: 'ignore',
				windowsHide: true
			});
		} catch (error) {
			resolve({ ok: false, error: String(error) });
			return;
		}
		let settled = false;
		const finish = (ok, error) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			resolve({ ok, error });
		};
		const timer = setTimeout(() => {
			try { child.kill(); } catch { /* already gone */ }
			finish(false, 'PowerShell timed out');
		}, timeoutMs);
		if (typeof timer.unref === 'function') timer.unref();
		child.on('error', (error) => finish(false, String(error)));
		child.on('exit', (code) => finish(code === 0, `exit code ${String(code)}`));
	});
}

/** Register the AppUserModelID so Windows shows our display name and icon. */
export function registerBrand(config, log = () => {}) {
	if (config.appId === '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe') {
		return Promise.resolve(false);
	}
	const icon = config.icon || harnessIconPath();
	const script = [
		`$key = 'HKCU:\\Software\\Classes\\AppUserModelId\\' + ${psQuote(config.appId)}`,
		'if (-not (Test-Path $key)) { New-Item -Path $key -Force | Out-Null }',
		`New-ItemProperty -Path $key -Name 'DisplayName' -Value ${psQuote(config.title)} -PropertyType String -Force | Out-Null`,
		icon ? `New-ItemProperty -Path $key -Name 'IconUri' -Value ${psQuote(icon)} -PropertyType String -Force | Out-Null` : '$null',
		"Write-Output 'ok'"
	].join('; ');
	return runPowerShell(powershellPath(), script).then(({ ok, error }) => {
		log(ok ? 'info' : 'warn', 'windows: AUMID registration', { appId: config.appId, icon, ok, error });
		return ok;
	});
}

/** Stage the click handler and register the `dsh-smart-notifier://` protocol. */
export function registerClickToFocus(config, targetDir, log = () => {}) {
	try {
		mkdirSync(targetDir, { recursive: true });
		const source = join(packageRoot(), 'lib');
		for (const file of ['focus-window.ps1', 'focus-launcher.vbs']) {
			const from = join(source, file);
			if (existsSync(from)) cpSync(from, join(targetDir, file));
		}
	} catch (error) {
		log('warn', 'windows: could not stage click handler', String(error));
		return Promise.resolve(false);
	}
	const launcher = join(targetDir, 'focus-launcher.vbs');
	if (!existsSync(launcher)) return Promise.resolve(false);
	const icon = config.icon || harnessIconPath();
	const script = [
		`$key = 'HKCU:\\Software\\Classes\\${PROTOCOL}'`,
		'if (-not (Test-Path $key)) { New-Item -Path $key -Force | Out-Null }',
		`Set-ItemProperty -Path $key -Name '(default)' -Value ${psQuote('URL:DeepSeek Harness Focus Protocol')}`,
		"New-ItemProperty -Path $key -Name 'URL Protocol' -Value '' -PropertyType String -Force | Out-Null",
		`New-ItemProperty -Path $key -Name 'DshSmartNotifierLibDir' -Value ${psQuote(targetDir)} -PropertyType String -Force | Out-Null`,
		icon
			? `$iconKey = Join-Path $key 'DefaultIcon'; if (-not (Test-Path $iconKey)) { New-Item -Path $iconKey -Force | Out-Null }; Set-ItemProperty -Path $iconKey -Name '(default)' -Value ${psQuote(icon)}`
			: '$null',
		`$cmdKey = Join-Path $key 'shell\\open\\command'`,
		'if (-not (Test-Path $cmdKey)) { New-Item -Path $cmdKey -Force | Out-Null }',
		`Set-ItemProperty -Path $cmdKey -Name '(default)' -Value ${psQuote(`wscript.exe //nologo "${launcher}"`)}`,
		"Write-Output 'ok'"
	].join('; ');
	return runPowerShell(powershellPath(), script).then(({ ok, error }) => {
		log(ok ? 'info' : 'warn', 'windows: click-to-focus registration', { protocol: PROTOCOL, ok, error });
		return ok;
	});
}

function pruneSpool(dir) {
	try {
		const now = Date.now();
		const entries = [];
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			if (!entry.isFile() || !/^payload-.*\.xml$/.test(entry.name)) continue;
			const full = join(dir, entry.name);
			const info = statSync(full, { throwIfNoEntry: false });
			if (!info) continue;
			if (now - info.mtimeMs > SPOOL_MAX_AGE_MS) {
				try { unlinkSync(full); } catch { /* already gone */ }
			} else {
				entries.push({ full, mtimeMs: info.mtimeMs });
			}
		}
		if (entries.length > SPOOL_MAX_FILES) {
			entries.sort((a, b) => b.mtimeMs - a.mtimeMs);
			for (const entry of entries.slice(SPOOL_MAX_FILES)) {
				try { unlinkSync(entry.full); } catch { /* already gone */ }
			}
		}
	} catch { /* spool pruning is best-effort */ }
}

/** Idle time from the last keyboard/mouse input, in milliseconds. */
export function idleMs(shell = powershellPath()) {
	const script = [
		"if (-not ('DshSmartNotifier.Idle' -as [type])) {",
		"Add-Type -Namespace DshSmartNotifier -Name Idle -MemberDefinition @'",
		'[StructLayout(LayoutKind.Sequential)] public struct LASTINPUTINFO { public uint cbSize; public uint dwTime; }',
		'[DllImport("user32.dll")] private static extern bool GetLastInputInfo(ref LASTINPUTINFO plii);',
		'public static uint IdleMilliseconds() { LASTINPUTINFO i = new LASTINPUTINFO(); i.cbSize = (uint)System.Runtime.InteropServices.Marshal.SizeOf(typeof(LASTINPUTINFO)); if (!GetLastInputInfo(ref i)) return uint.MaxValue; return unchecked((uint)Environment.TickCount - i.dwTime); }',
		"'@ }",
		'[DshSmartNotifier.Idle]::IdleMilliseconds()'
	].join(' ');
	return new Promise((resolve) => {
		let child;
		try {
			child = spawn(shell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], {
				stdio: ['ignore', 'pipe', 'ignore'],
				windowsHide: true
			});
		} catch {
			resolve(Infinity);
			return;
		}
		let out = '';
		child.stdout.on('data', (chunk) => { out += chunk; });
		child.on('error', () => resolve(Infinity));
		child.on('exit', (code) => {
			const value = Number(out.trim());
			resolve(code === 0 && Number.isFinite(value) ? value : Infinity);
		});
	});
}

const WINDOWS_SETTINGS_URL = 'ms-settings:notifications';

/** Read Windows notification permissions and HKCU registrations in one PowerShell call. */
export function checkWindowsPermissions(config, shell = powershellPath()) {
	const script = [
		'$toast = 1',
		"$p = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\PushNotifications'",
		'if (Test-Path $p) { $v = (Get-ItemProperty -Path $p -Name ToastEnabled -ErrorAction SilentlyContinue).ToastEnabled; if ($null -ne $v) { $toast = [int]$v } }',
		'$app = 1',
		"$appPath = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Notifications\\Settings\\' + " + psQuote(config.appId),
		'if (Test-Path $appPath) { $v = (Get-ItemProperty -Path $appPath -Name Enabled -ErrorAction SilentlyContinue).Enabled; if ($null -ne $v) { $app = [int]$v } }',
		"$aumid = if (Test-Path ('HKCU:\\Software\\Classes\\AppUserModelId\\' + " + psQuote(config.appId) + ')) { 1 } else { 0 }',
		"$proto = if (Test-Path 'HKCU:\\Software\\Classes\\dsh-smart-notifier\\shell\\open\\command') { 1 } else { 0 }",
		'Write-Output ("toast=$toast;app=$app;aumid=$aumid;proto=$proto")'
	].join('; ');
	return new Promise((resolve) => {
		let child;
		try {
			child = spawn(shell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], {
				stdio: ['ignore', 'pipe', 'ignore'],
				windowsHide: true
			});
		} catch {
			resolve({});
			return;
		}
		let out = '';
		child.stdout.on('data', (chunk) => { out += chunk; });
		child.on('error', () => resolve({}));
		child.on('exit', (code) => {
			if (code !== 0) return resolve({});
			const flags = {};
			for (const pair of out.trim().split(';')) {
				const [key, value] = pair.split('=');
				if (key && value !== undefined) flags[key.trim()] = Number(value.trim());
			}
			resolve(flags);
		});
	});
}

/** Show the WinForms permission guidance dialog via prompt.ps1. */
export function promptWindowsPermission(config, dataDir, payload, log = () => {}) {
	const shell = powershellPath();
	const script = join(packageRoot(), 'lib', 'prompt.ps1');
	const path = writePromptFile(dataDir, payload);
	prunePromptFiles(dataDir);
	const resultPath = join(dataDir, 'prompt', `result-${process.pid}-${Date.now()}.txt`);
	return new Promise((resolve) => {
		let child;
		try {
			child = spawn(shell, [
				'-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
				'-File', script, '-Payload', path, '-Result', resultPath
			], { stdio: 'ignore', windowsHide: true });
		} catch (error) {
			log('warn', 'windows: permission dialog failed to start', String(error));
			return resolve({ action: 'failed' });
		}
		const timer = setTimeout(() => {
			try { child.kill(); } catch { /* already gone */ }
			resolve({ action: 'timeout' });
		}, 120000);
		if (typeof timer.unref === 'function') timer.unref();
		child.on('error', () => { clearTimeout(timer); resolve({ action: 'failed' }); });
		child.on('exit', (code) => {
			clearTimeout(timer);
			let action = 'dismissed';
			try { action = readFileSync(resultPath, 'utf8').trim() || 'dismissed'; } catch { /* ignore */ }
			if (code !== 0) action = 'failed';
			resolve({ action });
		});
	});
}

/** Build the Windows backend for a normalized config and data directory. */
export function createWindowsBackend(config, dataDir, log = () => {}) {
	const shell = powershellPath();
	const script = join(packageRoot(), 'lib', 'notify.ps1');
	const spoolDir = join(dataDir, 'spool');
	let seq = 0;
	let ready;

	try {
		mkdirSync(spoolDir, { recursive: true });
	} catch (error) {
		log('error', 'windows: cannot create spool directory', String(error));
	}

	function init() {
		if (ready) return ready;
		const tasks = [];
		if (config.registerAppId) tasks.push(registerBrand(config, log));
		if (config.focusOnClick) tasks.push(registerClickToFocus(config, join(dataDir, 'lib'), log));
		ready = Promise.all(tasks).then(() => undefined);
		return ready;
	}

	return {
		init,
		idleMs: () => idleMs(shell),
		async checkPermissions() {
			const flags = await checkWindowsPermissions(config, shell);
			const items = [
				{
					id: 'toast-master',
					label: 'Windows 通知总开关',
					granted: flags.toast !== 0,
					canRequest: false,
					settingsUrl: WINDOWS_SETTINGS_URL,
					description: flags.toast === 0
						? '系统已关闭通知，请在「设置 → 系统 → 通知」中开启'
						: '已开启'
				},
				{
					id: 'toast-app',
					label: '应用通知权限',
					granted: flags.app !== 0,
					canRequest: false,
					settingsUrl: WINDOWS_SETTINGS_URL,
					description: flags.app === 0
						? `应用 ${config.appId} 的通知被禁用，请在通知设置中开启`
						: '已开启'
				}
			];
			if (config.registerAppId && config.appId !== POWERSHELL_APP_ID) {
				items.push({
					id: 'aumid',
					label: '通知署名注册',
					granted: flags.aumid === 1,
					canRequest: false,
					description: flags.aumid === 1 ? '已注册' : 'AppUserModelID 尚未注册，重启插件可重试'
				});
			}
			if (config.focusOnClick) {
				items.push({
					id: 'protocol',
					label: '点击激活协议',
					granted: flags.proto === 1,
					canRequest: false,
					description: flags.proto === 1 ? '已注册' : 'dsh-smart-notifier:// 协议尚未注册'
				});
			}
			return items;
		},
		promptPermission(payload) {
			return promptWindowsPermission(config, dataDir, payload, log);
		},
		send(input) {
			if (!existsSync(script)) {
				log('error', 'windows: notify.ps1 missing', script);
				return Promise.reject(new Error('notify.ps1 missing'));
			}
			pruneSpool(spoolDir);
			seq += 1;
			const stamp = `payload-${process.pid}-${Date.now()}-${seq}`;
			const markupPath = join(spoolDir, `${stamp}.xml`);
			const resultPath = join(spoolDir, `${stamp}.result.txt`);
			try {
				writeFileSync(markupPath, toastMarkup(input.title, input.body, config.focusOnClick, config.sound), 'utf8');
			} catch (error) {
				log('error', 'windows: failed to write toast markup', String(error));
				return Promise.reject(error);
			}
			const args = [
				'-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
				'-File', script, '-Markup', markupPath, '-AppId', config.appId, '-Result', resultPath
			];
			return new Promise((resolve, reject) => {
				let child;
				try {
					child = spawn(shell, args, { stdio: 'ignore', windowsHide: true });
				} catch (error) {
					log('error', 'windows: failed to start PowerShell', String(error));
					reject(error);
					return;
				}
				let settled = false;
				// Reject on failure so the queue records a real delivery failure
				// instead of logging every attempt as dispatched.
				const finish = (ok, level, message) => {
					if (settled) return;
					settled = true;
					clearTimeout(timer);
					if (level !== 'debug') log(level, message, { result: resultPath });
					if (ok) resolve();
					else reject(new Error(message));
				};
				const timer = setTimeout(() => {
					try { child.kill(); } catch { /* already gone */ }
					finish(false, 'warn', 'windows: PowerShell did not finish in time');
				}, config.timeoutMs);
				if (typeof timer.unref === 'function') timer.unref();
				child.on('error', (error) => finish(false, 'error', `windows: PowerShell failed to start (${String(error)})`));
				child.on('exit', (code) => finish(
					code === 0,
					code === 0 ? 'debug' : 'warn',
					`windows: PowerShell exited with code ${String(code)}`
				));
			});
		}
	};
}
