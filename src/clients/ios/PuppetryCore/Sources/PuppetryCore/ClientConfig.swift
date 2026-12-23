import Foundation

/// 纯逻辑：控制端地址的校验与同源判断（iOS 壳 / 单元测试共用）。
public enum ClientConfig {
    public static let defaultControllerURL = "https://un-halt.com/thread/controller.html"

    /// 只接受 http/https 且带 host 的绝对 URL；返回去掉首尾空白的原文，非法返回 nil。
    public static func normalizeControllerURL(_ raw: String?) -> String? {
        guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
            return nil
        }
        guard let comps = URLComponents(string: trimmed),
              let scheme = comps.scheme?.lowercased(),
              scheme == "http" || scheme == "https",
              let host = comps.host, !host.isEmpty else {
            return nil
        }
        return trimmed
    }

    /// 提取 host（小写）；非法返回 nil。
    public static func host(of url: String?) -> String? {
        guard let s = url?.trimmingCharacters(in: .whitespacesAndNewlines), !s.isEmpty,
              let comps = URLComponents(string: s), let host = comps.host, !host.isEmpty else {
            return nil
        }
        return host.lowercased()
    }

    /// 与当前控制端同 host 才允许继续在 WKWebView 内导航，其余链接交给系统浏览器。
    public static func isSameSite(target: String?, controller: String?) -> Bool {
        guard let t = host(of: target), let c = host(of: controller) else { return false }
        return t == c
    }
}
