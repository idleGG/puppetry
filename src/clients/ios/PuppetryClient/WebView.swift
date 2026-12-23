import SwiftUI
import WebKit
import UniformTypeIdentifiers

struct WebView: UIViewRepresentable {
    let urlString: String
    let reloadID: UUID
    @Binding var isLoading: Bool

    func makeCoordinator() -> Coordinator {
        Coordinator(urlString: urlString, reloadID: reloadID, isLoading: $isLoading)
    }

    func makeUIView(context: Context) -> WKWebView {
        let config = WKWebViewConfiguration()
        config.userContentController.add(context.coordinator, name: "puppetry")
        config.allowsInlineMediaPlayback = true
        config.defaultWebpagePreferences.allowsContentJavaScript = true

        let webView = WKWebView(frame: .zero, configuration: config)
        webView.navigationDelegate = context.coordinator
        webView.uiDelegate = context.coordinator
        webView.allowsBackForwardNavigationGestures = true
        webView.scrollView.keyboardDismissMode = .interactive
        webView.backgroundColor = UIColor(red: 0.937, green: 0.937, blue: 0.937, alpha: 1)
        context.coordinator.webView = webView
        context.coordinator.load(urlString, in: webView)
        return webView
    }

    func updateUIView(_ webView: WKWebView, context: Context) {
        context.coordinator.urlString = urlString
        context.coordinator.isLoading = $isLoading
        if context.coordinator.reloadID != reloadID {
            context.coordinator.reloadID = reloadID
            context.coordinator.load(urlString, in: webView)
        }
    }

    static func dismantleUIView(_ uiView: WKWebView, coordinator: Coordinator) {
        uiView.configuration.userContentController.removeScriptMessageHandler(forName: "puppetry")
        uiView.stopLoading()
    }
}

final class Coordinator: NSObject, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler, UIDocumentPickerDelegate {
    var urlString: String
    var reloadID: UUID
    var isLoading: Binding<Bool>
    weak var webView: WKWebView?
    private var filePickerCompletion: (([URL]?) -> Void)?

    init(urlString: String, reloadID: UUID, isLoading: Binding<Bool>) {
        self.urlString = urlString
        self.reloadID = reloadID
        self.isLoading = isLoading
        super.init()
    }

    func load(_ urlString: String, in webView: WKWebView) {
        guard let url = URL(string: urlString) else { return }
        isLoading.wrappedValue = true
        webView.load(URLRequest(url: url))
    }

    private var bridgeScript: String {
        guard let path = Bundle.main.url(forResource: "puppetry-bridge", withExtension: "js"),
              let script = try? String(contentsOf: path, encoding: .utf8) else {
            return ""
        }
        return script
    }

    // MARK: - Navigation

    func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
        isLoading.wrappedValue = true
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        isLoading.wrappedValue = false
        let script = bridgeScript
        if !script.isEmpty {
            webView.evaluateJavaScript(script, completionHandler: nil)
        }
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        isLoading.wrappedValue = false
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        isLoading.wrappedValue = false
    }

    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = navigationAction.request.url else {
            decisionHandler(.allow)
            return
        }
        let scheme = url.scheme?.lowercased() ?? ""
        if scheme != "http" && scheme != "https" {
            decisionHandler(.allow)
            return
        }
        if ClientConfig.isSameSite(target: url.absoluteString, controller: urlString) {
            decisionHandler(.allow)
        } else {
            UIApplication.shared.open(url)
            decisionHandler(.cancel)
        }
    }

    // MARK: - JS bridge

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.name == "puppetry", let raw = message.body as? String,
              let parsed = BridgeMessage.parse(raw) else { return }
        switch parsed {
        case let .saveFile(name, mime, base64):
            saveFile(name: name, mime: mime, base64: base64)
        case let .toast(text):
            showAlert(title: nil, message: text)
        case .ready, .unknown:
            break
        }
    }

    private func saveFile(name: String, mime: String, base64: String) {
        guard let data = Data(base64Encoded: base64, options: .ignoreUnknownCharacters) else {
            showAlert(title: "保存失败", message: "下载数据无效")
            return
        }
        do {
            let docs = try FileManager.default.url(for: .documentDirectory, in: .userDomainMask,
                                                    appropriateFor: nil, create: true)
            let downloads = docs.appendingPathComponent("Downloads", isDirectory: true)
            try FileManager.default.createDirectory(at: downloads, withIntermediateDirectories: true)
            let target = downloads.appendingPathComponent(name)
            try data.write(to: target, options: .atomic)
            showAlert(title: "已保存",
                      message: "已保存到「文件」App → PuppetryClient → Downloads → \(name)（\(data.count) 字节）")
        } catch {
            showAlert(title: "保存失败", message: error.localizedDescription)
        }
    }

    private func showAlert(title: String?, message: String) {
        DispatchQueue.main.async {
            guard let vc = Coordinator.topViewController() else { return }
            let alert = UIAlertController(title: title, message: message, preferredStyle: .alert)
            alert.addAction(UIAlertAction(title: "好", style: .default))
            vc.present(alert, animated: true)
        }
    }

    // MARK: - JS dialogs (WKWebView does not show them by default)

    func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping () -> Void) {
        guard let vc = Coordinator.topViewController() else {
            completionHandler()
            return
        }
        let alert = UIAlertController(title: nil, message: message, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: "好", style: .default) { _ in completionHandler() })
        vc.present(alert, animated: true)
    }

    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) {
        guard let vc = Coordinator.topViewController() else {
            completionHandler(false)
            return
        }
        let alert = UIAlertController(title: nil, message: message, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: "取消", style: .cancel) { _ in completionHandler(false) })
        alert.addAction(UIAlertAction(title: "确定", style: .default) { _ in completionHandler(true) })
        vc.present(alert, animated: true)
    }

    // MARK: - File chooser

    func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping ([URL]?) -> Void) {
        filePickerCompletion = completionHandler
        let picker = UIDocumentPickerViewController(forOpeningContentTypes: [UTType.item], asCopy: true)
        picker.delegate = self
        picker.allowsMultipleSelection = parameters.allowsMultipleSelection
        Coordinator.topViewController()?.present(picker, animated: true)
    }

    func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
        filePickerCompletion?(urls)
        filePickerCompletion = nil
    }

    func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) {
        filePickerCompletion?(nil)
        filePickerCompletion = nil
    }

    // MARK: - Helpers

    static func topViewController() -> UIViewController? {
        let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
        let windows = scenes.flatMap { $0.windows }
        let window = windows.first(where: { $0.isKeyWindow }) ?? windows.first
        var top = window?.rootViewController
        while let presented = top?.presentedViewController {
            top = presented
        }
        return top
    }
}
