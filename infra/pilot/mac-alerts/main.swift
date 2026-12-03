import AppKit
import UserNotifications

// A stable, local-only app identity. No remote messages, URLs or dynamic text.
final class AlertApp: NSObject, NSApplicationDelegate, UNUserNotificationCenterDelegate {
    let center = UNUserNotificationCenter.current()
    let action = CommandLine.arguments.dropFirst().first ?? "status"
    let messages = [
        "failure": "Не удалось получить или проверить резервную копию пилота. Проверьте локальный статус.",
        "recovery": "Получение и проверка зашифрованной копии снова успешны. Расшифрование не проверялось.",
        "status_write_failed": "Не удалось записать статус резервирования. Старый файл статуса не доказывает исправность.",
        "test": "Тест уведомлений пилота. Это учебная тревога; реальные резервные копии не изменялись."
    ]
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
            guard let message = self.messages[self.action] else { self.finish(["error": "invalid_event"], 2); return }
            guard allowed else { self.finish(state.merging(["request_accepted": false]) { _, new in new }, 2); return }
            let content = UNMutableNotificationContent()
            content.title = "SORA.Earth - резервные копии"
            content.body = message
            content.sound = .default
            let request = UNNotificationRequest(identifier: "sora-pilot-" + UUID().uuidString, content: content, trigger: nil)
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
