import AppKit
import SwiftUI
import WebKit

@MainActor
final class Backend: ObservableObject {
    static let shared = Backend()

    @Published var address: URL?
    @Published var error: String?
    private var process: Process?
    private var pipe: Pipe?
    private var output = ""
    private var isStopping = false

    private init() {}

    func start() {
        guard process == nil else { return }
        error = nil
        address = nil
        output = ""
        isStopping = false

        guard let appDirectory = Bundle.main.resourceURL?.appendingPathComponent("app", isDirectory: true),
              FileManager.default.fileExists(atPath: appDirectory.appendingPathComponent("server/index.mjs").path) else {
            error = "应用资源不完整，请重新构建桌面应用。"
            return
        }

        let dataDirectory = FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent("Library/Application Support/Claude Workbench", isDirectory: true)
        do {
            try FileManager.default.createDirectory(
                at: dataDirectory,
                withIntermediateDirectories: true,
                attributes: [.posixPermissions: 0o700]
            )
            try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: dataDirectory.path)
        } catch {
            self.error = "无法创建应用数据目录：\(error.localizedDescription)"
            return
        }

        let executableCandidates = [
            ProcessInfo.processInfo.environment["CLAUDE_WORKBENCH_NODE"],
            "/opt/homebrew/bin/node", "/usr/local/bin/node", "/usr/bin/node"
        ].compactMap { $0 }
        guard let node = executableCandidates.first(where: { FileManager.default.isExecutableFile(atPath: $0) }) else {
            error = "未找到 Node.js。请安装 Node.js 20 或更新版本，然后重新打开应用。"
            return
        }

        var environment = ProcessInfo.processInfo.environment
        environment["PATH"] = ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", environment["PATH"] ?? ""]
            .joined(separator: ":")
        environment["PORT"] = "0"
        environment["CLAUDE_WORKBENCH_DATA_DIR"] = dataDirectory.path

        let child = Process()
        child.executableURL = URL(fileURLWithPath: node)
        child.arguments = ["server/index.mjs"]
        child.currentDirectoryURL = appDirectory
        child.environment = environment
        let outputPipe = Pipe()
        child.standardOutput = outputPipe
        child.standardError = outputPipe
        process = child
        pipe = outputPipe

        outputPipe.fileHandleForReading.readabilityHandler = { [weak self] handle in
            let chunk = handle.availableData
            guard !chunk.isEmpty else { return }
            let text = String(decoding: chunk, as: UTF8.self)
            Task { @MainActor [weak self] in self?.consume(text) }
        }
        child.terminationHandler = { [weak self] task in
            Task { @MainActor [weak self] in
                guard let self, !self.isStopping else { return }
                self.address = nil
                self.error = "后端启动失败（退出码 \(task.terminationStatus)）。\n\(self.output.suffix(600))"
                self.process = nil
            }
        }
        do {
            try child.run()
        } catch {
            process = nil
            pipe = nil
            self.error = "无法启动 Node.js：\(error.localizedDescription)"
        }
    }

    private func consume(_ text: String) {
        output += text
        if output.count > 5000 { output = String(output.suffix(5000)) }
        guard address == nil else { return }
        guard let range = output.range(of: #"http://127\.0\.0\.1:\d+"#, options: .regularExpression),
              let url = URL(string: String(output[range])) else { return }
        address = url
    }

    func stop() {
        isStopping = true
        pipe?.fileHandleForReading.readabilityHandler = nil
        if let process, process.isRunning { process.terminate() }
        process = nil
        pipe = nil
    }
}

struct WorkbenchWebView: NSViewRepresentable {
    let address: URL

    func makeCoordinator() -> Coordinator { Coordinator() }

    func makeNSView(context: Context) -> WKWebView {
        let configuration = WKWebViewConfiguration()
        let controller = WKUserContentController()
        controller.add(context.coordinator, name: "native")
        controller.addUserScript(WKUserScript(
            source: "window.__CLAUDE_WORKBENCH_NATIVE__ = true;",
            injectionTime: .atDocumentStart,
            forMainFrameOnly: true
        ))
        configuration.userContentController = controller
        configuration.websiteDataStore = .default()

        let webView = WKWebView(frame: .zero, configuration: configuration)
        webView.underPageBackgroundColor = NSColor(red: 0.102, green: 0.106, blue: 0.098, alpha: 1)
        webView.navigationDelegate = context.coordinator
        context.coordinator.webView = webView
        webView.load(URLRequest(url: address))
        return webView
    }

    func updateNSView(_ webView: WKWebView, context: Context) {
        if webView.url == nil { webView.load(URLRequest(url: address)) }
    }

    final class Coordinator: NSObject, WKScriptMessageHandler, WKNavigationDelegate {
        weak var webView: WKWebView?

        func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction,
                     decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
            guard let url = navigationAction.request.url else { decisionHandler(.cancel); return }
            if url.host == "127.0.0.1", url.port == Backend.shared.address?.port {
                decisionHandler(.allow)
            } else {
                if navigationAction.navigationType == .linkActivated { NSWorkspace.shared.open(url) }
                decisionHandler(.cancel)
            }
        }

        func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
            guard let body = message.body as? [String: String], body["action"] == "chooseFolder" else { return }
            let panel = NSOpenPanel()
            panel.canChooseDirectories = true
            panel.canChooseFiles = false
            panel.allowsMultipleSelection = false
            panel.prompt = "选择项目"
            panel.begin { [weak self] response in
                guard response == .OK, let url = panel.url,
                      let data = try? JSONSerialization.data(withJSONObject: ["path": url.path]),
                      let json = String(data: data, encoding: .utf8) else { return }
                self?.webView?.evaluateJavaScript(
                    "window.dispatchEvent(new CustomEvent('native-folder-selected', { detail: \(json) }))"
                )
            }
        }
    }
}

struct ContentView: View {
    @ObservedObject private var backend = Backend.shared

    var body: some View {
        Group {
            if let address = backend.address {
                WorkbenchWebView(address: address)
            } else if let error = backend.error {
                VStack(spacing: 16) {
                    Image(systemName: "exclamationmark.triangle")
                        .font(.system(size: 34))
                        .foregroundStyle(.orange)
                    Text("无法启动 Claude Workbench").font(.title2)
                    Text(error).font(.callout).multilineTextAlignment(.center).foregroundStyle(.secondary)
                    Button("重试") { backend.start() }
                }
                .padding(40)
            } else {
                VStack(spacing: 17) {
                    ProgressView()
                    Text("正在启动 Claude Workbench…").font(.callout).foregroundStyle(.secondary)
                }
            }
        }
        .frame(minWidth: 900, minHeight: 600)
        .background(Color(red: 0.102, green: 0.106, blue: 0.098))
        .onAppear { backend.start() }
    }
}

@MainActor
final class ApplicationDelegate: NSObject, NSApplicationDelegate {
    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApp.appearance = NSAppearance(named: .darkAqua)
        if let iconURL = Bundle.main.resourceURL?.appendingPathComponent("AppIcon.png"),
           let icon = NSImage(contentsOf: iconURL) {
            NSApp.applicationIconImage = icon
        }
    }

    func applicationWillTerminate(_ notification: Notification) {
        Backend.shared.stop()
    }
}

@main
struct ClaudeWorkbenchApp: App {
    @NSApplicationDelegateAdaptor(ApplicationDelegate.self) private var delegate

    var body: some Scene {
        WindowGroup("Claude Workbench", id: "workbench") {
            ContentView()
        }
        .defaultSize(width: 1320, height: 850)
    }
}
