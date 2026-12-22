#!/usr/bin/env node
/**
 * Build the universal macOS helper app shipped in `macos/Notifier.app`.
 *
 * Requires macOS with Xcode Command Line Tools (`swiftc`, `lipo`, `iconutil`).
 * The resulting binary runs on both Apple Silicon and Intel Macs; users do not
 * need Swift installed to run the plugin.
 */

import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const app = join(root, 'macos', 'Notifier.app');
const contents = join(app, 'Contents');
const binaries = [
	{ target: 'arm64-apple-macos11', out: join(root, 'macos', '.Notifier-arm64') },
	{ target: 'x86_64-apple-macos11', out: join(root, 'macos', '.Notifier-x86_64') }
];

function run(cmd, args) {
	execFileSync(cmd, args, { stdio: 'inherit' });
}

if (process.platform !== 'darwin') {
	console.error('Build the macOS helper on macOS with Xcode Command Line Tools.');
	process.exit(1);
}

try {
	execFileSync('/usr/bin/xcrun', ['--find', 'swiftc'], { stdio: 'ignore' });
} catch {
	console.error('swiftc not found. Install Xcode Command Line Tools: xcode-select --install');
	process.exit(1);
}

rmSync(app, { recursive: true, force: true });
mkdirSync(join(contents, 'MacOS'), { recursive: true });
mkdirSync(join(contents, 'Resources'), { recursive: true });

const swift = join(root, 'macos', 'Notifier.swift');
for (const { target, out } of binaries) {
	console.log(`Compiling ${target}...`);
	run('/usr/bin/xcrun', ['swiftc', '-O', '-target', target, swift, '-o', out]);
}
console.log('Creating universal binary...');
run('/usr/bin/lipo', ['-create', ...binaries.map((b) => b.out), '-output', join(contents, 'MacOS', 'Notifier')]);
for (const { out } of binaries) rmSync(out, { force: true });

const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleName</key><string>DeepSeek Harness</string>
  <key>CFBundleDisplayName</key><string>DeepSeek Harness</string>
  <key>CFBundleIdentifier</key><string>fun.qinghuan.dshSmartNotifier</string>
  <key>CFBundleExecutable</key><string>Notifier</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>1.0.0</string>
  <key>CFBundleVersion</key><string>1</string>
  <key>LSUIElement</key><true/>
  <key>CFBundleIconFile</key><string>AppIcon.icns</string>
</dict></plist>
`;
writeFileSync(join(contents, 'Info.plist'), plist, 'utf8');

const icon = join(root, 'icon.icns');
if (existsSync(icon)) cpSync(icon, join(contents, 'Resources', 'AppIcon.icns'));
run('/usr/bin/codesign', ['-s', '-', '--force', '--deep', app]);
console.log(`Built ${app}`);
