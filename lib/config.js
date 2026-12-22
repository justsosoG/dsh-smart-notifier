import { homedir } from 'node:os';

/** Default configuration values; the profile patch layer overrides any of them. */
export const DEFAULT_CONFIG = Object.freeze({
	enabled: true,
	notifyOnTurnEnd: true,
	notifyOnQuestion: true,
	notifyOnApproval: true,
	/** Fold the completion toast into the ask/approval toast when a turn needed attention. */
	suppressTurnEndAfterAsk: false,
	/** Skip completion toasts for turns shorter than this many milliseconds (0 = no filter). */
	minTurnMs: 0,
	/** Skip completion toasts when keyboard/mouse activity happened within this window (0 = no gate). */
	quietWhenActiveMs: 0,
	/** Notification sender name; also used as the Windows AUMID display name. */
	title: 'DeepSeek Harness',
	bodyTurnEnd: '任务完成',
	bodyQuestion: '任务操作待确认',
	bodyApproval: '任务待授权',
	/** Clicking the notification banner brings the DeepSeek Harness window forward. */
	focusOnClick: true,
	/** Play the system notification sound. */
	sound: true,
	/** Force a notification backend; `auto` follows process.platform. */
	platform: 'auto',
	/** macOS backend: `auto` prefers the branded helper, falling back to osascript. */
	macMode: 'auto',
	/** Register the Windows AppUserModelID / stage the macOS helper app. */
	registerAppId: true,
	/** Windows AppUserModelID used to show the toast. */
	appId: 'DeepSeek.Harness.SmartNotifier',
	/** Optional explicit icon path (PNG/ICNS). Empty string auto-detects. */
	icon: '',
	timeoutMs: 15000,
	maxConcurrent: 3,
	/** Check OS notification permissions on activation and guide the user if missing. */
	permissionCheck: true,
	permissionPrompt: true,
	/** Do not re-show the guidance dialog for this long after the user chose "Later" (0 = always). */
	permissionPromptCooldownMs: 86400000,
	log: true,
	probe: false
});

/** Escape hatch when branding is unwanted: let PowerShell own the toast identity. */
export const POWERSHELL_APP_ID = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe';

/** Factory for the plugin's own file-backed config directory (`$DSH_HOME/dsh-smart-notifier`). */
export function dataDir(env = process.env) {
	const base = typeof env.DSH_HOME === 'string' && env.DSH_HOME.trim().length > 0
		? env.DSH_HOME.trim()
		: joinPath(homedir(), '.dsh');
	return joinPath(base, 'dsh-smart-notifier');
}

function joinPath(a, b) {
	return `${String(a).replace(/[\\/]+$/, '')}/${b}`;
}

function boolAt(config, key) {
	if (config === null || typeof config !== 'object') return DEFAULT_CONFIG[key];
	return typeof config[key] === 'boolean' ? config[key] : DEFAULT_CONFIG[key];
}

function numberAt(config, key, min, max) {
	if (config === null || typeof config !== 'object') return DEFAULT_CONFIG[key];
	const raw = config[key];
	if (typeof raw !== 'number' || !Number.isFinite(raw)) return DEFAULT_CONFIG[key];
	return Math.min(max, Math.max(min, raw));
}

function stringAt(config, key) {
	if (config === null || typeof config !== 'object') return DEFAULT_CONFIG[key];
	const raw = config[key];
	return typeof raw === 'string' && raw.trim().length > 0 ? raw.trim() : DEFAULT_CONFIG[key];
}

function enumAt(config, key, allowed) {
	if (config === null || typeof config !== 'object') return DEFAULT_CONFIG[key];
	const raw = config[key];
	return typeof raw === 'string' && allowed.includes(raw) ? raw : DEFAULT_CONFIG[key];
}

/** Normalize a hand-edited row config into exact, bounded runtime values. */
export function normalizeConfig(config) {
	return {
		enabled: boolAt(config, 'enabled'),
		notifyOnTurnEnd: boolAt(config, 'notifyOnTurnEnd'),
		notifyOnQuestion: boolAt(config, 'notifyOnQuestion'),
		notifyOnApproval: boolAt(config, 'notifyOnApproval'),
		suppressTurnEndAfterAsk: boolAt(config, 'suppressTurnEndAfterAsk'),
		minTurnMs: numberAt(config, 'minTurnMs', 0, 3600000),
		quietWhenActiveMs: numberAt(config, 'quietWhenActiveMs', 0, 3600000),
		title: stringAt(config, 'title'),
		bodyTurnEnd: stringAt(config, 'bodyTurnEnd'),
		bodyQuestion: stringAt(config, 'bodyQuestion'),
		bodyApproval: stringAt(config, 'bodyApproval'),
		focusOnClick: boolAt(config, 'focusOnClick'),
		sound: boolAt(config, 'sound'),
		platform: enumAt(config, 'platform', ['auto', 'win32', 'darwin']),
		macMode: enumAt(config, 'macMode', ['auto', 'branded', 'osascript']),
		registerAppId: boolAt(config, 'registerAppId'),
		appId: stringAt(config, 'appId'),
		icon: config !== null && typeof config === 'object' && typeof config.icon === 'string'
			? config.icon.trim()
			: DEFAULT_CONFIG.icon,
		timeoutMs: numberAt(config, 'timeoutMs', 1000, 120000),
		maxConcurrent: Math.max(1, Math.floor(numberAt(config, 'maxConcurrent', 1, 16))),
		permissionCheck: boolAt(config, 'permissionCheck'),
		permissionPrompt: boolAt(config, 'permissionPrompt'),
		permissionPromptCooldownMs: numberAt(config, 'permissionPromptCooldownMs', 0, 604800000),
		log: boolAt(config, 'log'),
		probe: boolAt(config, 'probe')
	};
}

/** Resolve the effective notification platform for this process. */
export function effectivePlatform(config, runtimePlatform = process.platform) {
	if (config.platform === 'win32' || config.platform === 'darwin') return config.platform;
	if (runtimePlatform === 'win32' || runtimePlatform === 'darwin') return runtimePlatform;
	return 'unsupported';
}
