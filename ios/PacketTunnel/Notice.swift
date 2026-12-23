import Foundation
import UserNotifications

/// Says outside the app why the phone is offline or no longer behind the node. Without permission nothing shows.
enum Notice: String {
    case released, held, deadNode

    private static let outage = "protection", node = "node"

    private var text: (title: String, body: String) {
        switch self {
        case .released: ("代理没有恢复，已先直接上网", "有朝会继续重连，连上后自动切回代理。")
        case .held: ("网络已暂停", "代理没有恢复。打开有朝可以断开，直接上网。")
        case .deadNode: ("已自动重连，但节点不通", "打开有朝可以断开或更换节点。")
        }
    }

    func post() {
        let content = UNMutableNotificationContent()
        content.title = text.title
        content.body = text.body
        content.sound = .default
        UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: self == .deadNode ? Self.node : Self.outage, content: content, trigger: nil))
    }

    static func clear() { UNUserNotificationCenter.current().removeDeliveredNotifications(withIdentifiers: [outage, node]) }
    static func clearOutage() { UNUserNotificationCenter.current().removeDeliveredNotifications(withIdentifiers: [outage]) }
}
