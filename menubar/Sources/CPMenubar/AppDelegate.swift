import AppKit
import CPMenubarCore
import UserNotifications

@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate, UNUserNotificationCenterDelegate {
    var open: (URL) -> Void = { NSWorkspace.shared.open($0) }

    // Before launching ends, or a click that starts the app is lost
    func applicationWillFinishLaunching(_ notification: Notification) {
        UNUserNotificationCenter.current().delegate = self
    }

    func applicationWillTerminate(_ notification: Notification) {
        RunningWorker.shared.stop()
    }

    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse) async {
        guard response.actionIdentifier == UNNotificationDefaultActionIdentifier else { return }
        let url = NotificationRequest.taskURL(from: response.notification.request.content.userInfo)
        await openTask(url)
    }

    func openTask(_ url: URL?) {
        if let url { open(url) }
    }
}
