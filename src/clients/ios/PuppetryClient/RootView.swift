import SwiftUI
import WebKit

struct RootView: View {
    @AppStorage("controller_url") private var controllerURL: String = ClientConfig.defaultControllerURL
    @State private var showSettings = false
    @State private var reloadID = UUID()
    @State private var isLoading = false

    private let brand = Color(red: 21 / 255, green: 74 / 255, blue: 165 / 255)
    private let brandDark = Color(red: 16 / 255, green: 58 / 255, blue: 130 / 255)
    private let pageBackground = Color(red: 0.937, green: 0.937, blue: 0.937)

    var body: some View {
        VStack(spacing: 0) {
            header
            ZStack(alignment: .top) {
                WebView(urlString: controllerURL, reloadID: reloadID, isLoading: $isLoading)
                if isLoading {
                    ProgressView()
                        .padding(.top, 18)
                }
            }
        }
        .background(pageBackground.ignoresSafeArea())
        .sheet(isPresented: $showSettings) {
            SettingsView(controllerURL: $controllerURL, reloadID: $reloadID)
        }
    }

    private var header: some View {
        HStack(spacing: 4) {
            Text("Puppetry")
                .font(.system(size: 19, weight: .bold))
                .foregroundColor(.white)
            Spacer()
            Button(action: { reloadID = UUID() }) {
                Image(systemName: "arrow.clockwise")
                    .font(.system(size: 17, weight: .semibold))
                    .foregroundColor(.white)
                    .frame(width: 44, height: 44)
            }
            .accessibilityLabel("刷新")
            Button(action: { showSettings = true }) {
                Image(systemName: "gearshape")
                    .font(.system(size: 17, weight: .semibold))
                    .foregroundColor(.white)
                    .frame(width: 44, height: 44)
            }
            .accessibilityLabel("设置")
        }
        .padding(.leading, 16)
        .padding(.trailing, 4)
        .frame(height: 50)
        .background(brand.ignoresSafeArea(edges: .top))
    }
}

struct SettingsView: View {
    @Binding var controllerURL: String
    @Binding var reloadID: UUID
    @Environment(\.dismiss) private var dismiss
    @State private var draft: String = ""
    @State private var errorMessage: String?

    var body: some View {
        NavigationView {
            Form {
                Section(header: Text("控制端页面地址")) {
                    TextField("https://…/thread/controller.html", text: $draft)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .keyboardType(.URL)
                    Text("默认指向 un-halt.com 的 Web 控制端；本机联调可填局域网地址（需允许 HTTP）。")
                        .font(.footnote)
                        .foregroundColor(.secondary)
                }
                if let errorMessage = errorMessage {
                    Section {
                        Text(errorMessage).foregroundColor(.red)
                    }
                }
                Section {
                    Button("保存并加载") { save() }
                }
                Section {
                    Button("清除本地数据") { clearLocalData() }
                        .foregroundColor(.red)
                }
                Section(header: Text("关于")) {
                    Text("Puppetry Client 0.1.0")
                    Text("原生壳 + Web 控制端（WebView）。配对身份与配对记录保存在本机 WebView 的 IndexedDB。")
                        .font(.footnote)
                        .foregroundColor(.secondary)
                }
            }
            .navigationTitle("设置")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("取消") { dismiss() }
                }
            }
            .onAppear { draft = controllerURL }
        }
    }

    private func save() {
        guard let normalized = ClientConfig.normalizeControllerURL(draft) else {
            errorMessage = "地址需为 http:// 或 https:// 开头的完整 URL"
            return
        }
        errorMessage = nil
        controllerURL = normalized
        reloadID = UUID()
        dismiss()
    }

    private func clearLocalData() {
        let store = WKWebsiteDataStore.default()
        store.removeData(ofTypes: WKWebsiteDataStore.allWebsiteDataTypes(), modifiedSince: .distantPast) {
            DispatchQueue.main.async {
                reloadID = UUID()
                dismiss()
            }
        }
    }
}

