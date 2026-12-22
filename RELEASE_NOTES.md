# Release notes

## 1.1.0

- Automatic permission check on activation: detects missing OS notification
  permissions and shows a native guidance dialog to authorize or open settings.
- macOS: dialog can request authorization directly when status is
  `not-determined`, and opens System Settings when the system denied it.
- Windows: checks the notification master switch, the per-app switch, the
  AppUserModelID registration, and the click protocol; opens
  `ms-settings:notifications` from the dialog.
- Dialogs require an explicit click (no default Return binding), `Esc` means
  "Later", and a dialog that failed to appear never starts the cooldown.
- New `permissionCheck`, `permissionPrompt`, `permissionPromptCooldownMs`
  settings, and `npm run permissions` for a manual re-check.

## 1.0.0

- Initial cross-platform release for Windows and macOS.
- Native notifications for turn completion, user questions, and approval requests.
- Windows: WinRT toast via PowerShell, HKCU AppUserModelID branding, click-to-focus protocol.
- macOS: bundled universal Swift helper (`UNUserNotificationCenter`, click delegate) with `osascript` fallback.
- Configurable titles/bodies, short-turn filter, active-user quiet window, approval coalescing, subagent suppression.
- 22 offline smoke tests plus a real-notification self-test tool.
