import Foundation

/// 注入脚本 → 原生 的消息（与 `src/clients/shared/puppetry-bridge.js` 对齐）。
public enum BridgeMessage: Equatable {
    case saveFile(name: String, mime: String, base64: String)
    case toast(String)
    case ready(url: String)
    case unknown

    public static func parse(_ raw: String) -> BridgeMessage? {
        guard let data = raw.data(using: .utf8),
              let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let type = obj["type"] as? String else {
            return nil
        }
        switch type {
        case "saveFile":
            let name = safeFileName(obj["name"] as? String)
            let mime = (obj["mime"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? "application/octet-stream"
            let base64 = obj["base64"] as? String ?? ""
            return .saveFile(name: name, mime: mime, base64: base64)
        case "toast":
            return .toast(obj["message"] as? String ?? "")
        case "ready":
            return .ready(url: obj["url"] as? String ?? "")
        default:
            return .unknown
        }
    }

    /// 只保留文件名本身，剔除路径分隔符与非法字符，避免路径穿越。
    public static func safeFileName(_ name: String?) -> String {
        let base = (name ?? "").split(separator: "/", omittingEmptySubsequences: false).last.map(String.init) ?? ""
        let base2 = base.split(separator: "\\", omittingEmptySubsequences: false).last.map(String.init) ?? base
        let invalid = CharacterSet(charactersIn: "\\/:*?\"<>|\u{0}\u{1}\u{2}\u{3}\u{4}\u{5}\u{6}\u{7}\u{8}\u{9}\u{A}\u{B}\u{C}\u{D}\u{E}\u{F}\u{10}\u{11}\u{12}\u{13}\u{14}\u{15}\u{16}\u{17}\u{18}\u{19}\u{1A}\u{1B}\u{1C}\u{1D}\u{1E}\u{1F}")
        let cleaned = base2.components(separatedBy: invalid).joined(separator: "_")
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .trimmingCharacters(in: CharacterSet(charactersIn: "."))
        let limited = String(cleaned.prefix(120))
        return limited.isEmpty ? "download.bin" : limited
    }
}
