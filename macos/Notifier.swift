// dsh-smart-notifier macOS helper.
//
// Posts a UNUserNotificationCenter notification under its own bundle identity
// (display name + icon), brings DeepSeek Harness to the front when clicked, and
// shows a native permission-guidance dialog when notifications are disabled.
//
// Modes:
//   --status                          print authorization status, exit 0
//   --request-auth                    ask for notification permission, print status
//   --prompt <payload.json>           show NSAlert guidance dialog, print action
//   <title> <body> [--sound=0|1]      post a notification (exit 0 on success,
//                  [--focus=0|1]      exit 2 when notifications are denied)
//   (no arguments)                    click activation: focus Harness
//
// Build a universal binary with `node tools/build-macos-helper.mjs`.

import AppKit
import Foundation
import UserNotifications

private struct PromptPayload: Codable {
    let title: String
    let message: String
    let primaryLabel: String?
    let secondaryLabel: String?
    let cancelLabel: String?
    let settingsUrl: String?
    let canRequest: Bool
}

final class NotificationDelegate: NSObject, UNUserNotificationCenterDelegate {
    var focusOnClick = true
    var targetBundleId: String?

    func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        willPresent notification: UNNotification,
        withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void
    ) {
        completionHandler([.banner, .sound])
    }

    func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse,
        withCompletionHandler completionHandler: @escaping () -> Void
    ) {
        if focusOnClick {
            focusHarness(targetBundleId)
        }
        completionHandler()
    }
}

private func focusHarness(_ bundleId: String?) {
    var apps: [NSRunningApplication] = []
    if let bundleId = bundleId {
        apps = NSRunningApplication.runningApplications(withBundleIdentifier: bundleId)
    }
    if apps.isEmpty {
        apps = NSRunningApplication.runningApplications(withBundleIdentifier: "com.deepseek.dsh")
    }
    if apps.isEmpty {
        apps = NSWorkspace.shared.runningApplications.filter { app in
            guard let name = app.localizedName else { return false }
            return name.contains("DeepSeek Harness") || name.contains("DeepSeek")
        }
    }
    for app in apps {
        app.activate(options: [.activateAllWindows])
    }
}

private func statusName(_ status: UNAuthorizationStatus) -> String {
    switch status {
    case .authorized: return "authorized"
    case .denied: return "denied"
    case .notDetermined: return "not-determined"
    case .provisional: return "authorized"
    @unknown default: return "authorized"
    }
}

private let center = UNUserNotificationCenter.current()
private let delegate = NotificationDelegate()
center.delegate = delegate

private func currentStatus() -> String {
    let sem = DispatchSemaphore(value: 0)
    var result = "unavailable"
    center.getNotificationSettings { settings in
        result = statusName(settings.authorizationStatus)
        sem.signal()
    }
    _ = sem.wait(timeout: .now() + 3)
    return result
}

private func requestAuth() -> String {
    let sem = DispatchSemaphore(value: 0)
    var granted = false
    center.requestAuthorization(options: [.alert, .sound]) { ok, _ in
        granted = ok
        sem.signal()
    }
    _ = sem.wait(timeout: .now() + 5)
    return granted ? "authorized" : currentStatus()
}

private func openSettings(_ urlString: String) {
    guard let url = URL(string: urlString) else { return }
    NSWorkspace.shared.open(url)
}

private func runPrompt(_ payloadPath: String) {
    guard let data = FileManager.default.contents(atPath: payloadPath),
          let payload = try? JSONDecoder().decode(PromptPayload.self, from: data) else {
        fputs("invalid prompt payload\n", stderr)
        exit(4)
    }
    let app = NSApplication.shared
    app.setActivationPolicy(.accessory)

    let alert = NSAlert()
    alert.messageText = payload.title
    alert.informativeText = payload.message
    alert.alertStyle = .informational

    var actions: [String] = []
    if payload.canRequest {
        actions.append("request")
        alert.addButton(withTitle: payload.primaryLabel ?? "允许通知").keyEquivalent = ""
    }
    if let settingsUrl = payload.settingsUrl, !settingsUrl.isEmpty {
        actions.append("settings")
        alert.addButton(withTitle: payload.secondaryLabel ?? "打开系统设置").keyEquivalent = ""
    }
    actions.append("dismiss")
    // Escape means "Later". Every other button has an empty key equivalent, so
    // a stray Return typed into another window cannot authorize or open
    // settings on the user's behalf; the dialog requires an explicit click.
    alert.addButton(withTitle: payload.cancelLabel ?? "稍后").keyEquivalent = "\u{1b}"

    fputs("prompt: showing dialog buttons=\(actions)\n", stderr)

    // Activation only takes effect after a run-loop turn; without this spin the
    // modal can close instantly when another app grabs focus back, and the
    // user would never see the guidance. Retry a suspiciously fast return.
    var response = NSApplication.ModalResponse.alertFirstButtonReturn
    var shown = false
    for attempt in 1...3 {
        app.activate(ignoringOtherApps: true)
        RunLoop.current.run(until: Date().addingTimeInterval(0.45))
        let started = Date()
        response = alert.runModal()
        let elapsed = Date().timeIntervalSince(started)
        fputs("prompt: attempt \(attempt) closed raw=\(response.rawValue) after \(elapsed)s\n", stderr)
        if elapsed >= 0.35 {
            shown = true
            break
        }
    }
    guard shown else {
        // The dialog never stayed up; report it so the caller does not record a
        // snooze for a decision the user never made.
        print("not-shown")
        return
    }

    let index = response.rawValue - NSApplication.ModalResponse.alertFirstButtonReturn.rawValue
    guard index >= 0 && index < actions.count else {
        print("dismissed")
        return
    }
    switch actions[index] {
    case "request":
        let status = requestAuth()
        if status == "authorized" {
            print("requested:authorized")
        } else {
            if let url = payload.settingsUrl { openSettings(url) }
            print("requested:\(status)")
        }
    case "settings":
        if let url = payload.settingsUrl { openSettings(url) }
        print("opened-settings")
    default:
        print("dismissed")
    }
}

let args = Array(CommandLine.arguments.dropFirst())

if args.count == 1 && args[0] == "--status" {
    print(currentStatus())
    exit(0)
}

if args.count == 1 && args[0] == "--request-auth" {
    print(requestAuth())
    exit(0)
}

if args.count == 2 && args[0] == "--prompt" {
    runPrompt(args[1])
    exit(0)
}

if args.count >= 2 {
    let title = args[0]
    let body = args[1]
    for arg in args.dropFirst(2) {
        if arg.hasPrefix("--focus=") { delegate.focusOnClick = arg == "--focus=1" }
        if arg.hasPrefix("--target=") { delegate.targetBundleId = String(arg.dropFirst("--target=".count)) }
    }
    let wantsSound = !args.contains("--sound=0")

    guard requestAuth() == "authorized" else {
        fputs("notifications not authorized\n", stderr)
        exit(2)
    }

    let content = UNMutableNotificationContent()
    content.title = title
    content.body = body
    if wantsSound { content.sound = .default }
    let request = UNNotificationRequest(identifier: UUID().uuidString, content: content, trigger: nil)

    let addSem = DispatchSemaphore(value: 0)
    var addError: Error?
    center.add(request) { error in
        addError = error
        addSem.signal()
    }
    _ = addSem.wait(timeout: .now() + 3)
    guard addError == nil else {
        fputs("notification add failed: \(String(describing: addError))\n", stderr)
        exit(3)
    }
    RunLoop.current.run(until: Date().addingTimeInterval(0.35))
    exit(0)
}

// Launched with no arguments: either the user clicked a notification (macOS
// relaunches the owning app) or someone opened the helper directly.
focusHarness(delegate.targetBundleId)
RunLoop.current.run(until: Date().addingTimeInterval(1.2))
