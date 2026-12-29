import AppKit
import UserNotifications

// A stable, local-only app identity. No remote messages, URLs or dynamic text.
final class AlertApp: NSObject, NSApplicationDelegate, UNUserNotificationCenterDelegate {
    let center = UNUserNotificationCenter.current()
    let action = CommandLine.arguments.dropFirst().first ?? "status"
    // Fixed messages and bounded numbers only. Never display arbitrary server text.
    func message() -> String? {
        let args = Array(CommandLine.arguments.dropFirst(2))
        guard args.count == 6 else { return nil }
        let numbers = args.compactMap { Int($0) }
        guard numbers.count == args.count, numbers.allSatisfy({ (0...60).contains($0) }) else { return nil }
        let (days, affected, losing, expired, scored, total) =
            (numbers[0], numbers[1], numbers[2], numbers[3], numbers[4], numbers[5])
        guard total == 33, affected <= total, expired <= total, scored <= total,
              losing <= min(affected, scored) else { return nil }
        switch action {
        case "due", "preview":
            return "До истечения данных осталось \(days) дн. Затронуто стран — \(affected) из \(total). Без обновления оценку потеряют \(losing)."
        case "expired":
            return "Данные устарели для \(expired) из \(total) стран. Доступно оценок — \(scored). Проверьте источники."
        case "coverage":
            return "Карта показывает оценки для \(scored) из \(total) стран. Проверьте полноту данных."
        case "failure":
            return "Две проверки карты подряд завершились без достоверного результата. Проверьте доступность сайта и данные."
        case "recovery":
            return "Проверка карты снова проходит. Доступно оценок — \(scored) из \(total)."
        default: return nil
        }
    }

    func finish(_ value: [String: Any], _ code: Int32, delay: Double = 0) {
        DispatchQueue.main.asyncAfter(deadline: .now() + delay) {
            if let data = try? JSONSerialization.data(withJSONObject: value, options: [.sortedKeys]),
               let text = String(data: data, encoding: .utf8) { print(text) }
            fflush(stdout)
            exit(code)
        }
    }
    func authorization(_ value: UNAuthorizationStatus) -> String {
        switch value {
        case .authorized: return "authorized"
        case .denied: return "denied"
        case .notDetermined: return "not_determined"
        case .provisional: return "provisional"
        default: return "unknown"
        }
    }
    func applicationDidFinishLaunching(_ notification: Notification) {
        center.delegate = self
        if action == "preview" {
            guard let body = message() else { finish(["error": "invalid_event"], 2); return }
            finish(["preview": body], 0)
            return
        }
        if action == "authorize" {
            NSApp.activate(ignoringOtherApps: true)
            center.requestAuthorization(options: [.alert, .sound]) { granted, error in
                self.finish(["authorization_granted": granted, "error": error != nil], granted && error == nil ? 0 : 2)
            }
            return
        }
        center.getNotificationSettings { settings in
            let allowed = settings.authorizationStatus == .authorized && settings.alertSetting == .enabled
            let state: [String: Any] = ["authorization": self.authorization(settings.authorizationStatus),
                                       "alerts_enabled": settings.alertSetting == .enabled,
                                       "notification_center_enabled": settings.notificationCenterSetting == .enabled]
            if self.action == "status" { self.finish(state, allowed ? 0 : 2); return }
            guard let message = self.message() else { self.finish(["error": "invalid_event"], 2); return }
            guard allowed else { self.finish(state.merging(["request_accepted": false]) { _, new in new }, 2); return }
            let content = UNMutableNotificationContent()
            content.title = "SORA.Earth — карта стран"
            content.body = message
            content.sound = .default
            let request = UNNotificationRequest(identifier: "sora-map-" + UUID().uuidString, content: content, trigger: nil)
            self.center.add(request) { error in
                self.finish(state.merging(["request_accepted": error == nil, "user_receipt": "unconfirmed"]) { _, new in new }, error == nil ? 0 : 3, delay: 2)
            }
        }
    }
    func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification,
                                withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void) {
        completionHandler([.banner, .list, .sound])
    }
}
let app = NSApplication.shared
let delegate = AlertApp()
app.delegate = delegate
app.setActivationPolicy(.accessory)
app.run()
