import XCTest
@testable import PuppetryCore

final class ClientConfigTests: XCTestCase {
    func testAcceptsHttpAndHttps() {
        XCTAssertEqual(
            "https://un-halt.com/thread/controller.html",
            ClientConfig.normalizeControllerURL("https://un-halt.com/thread/controller.html")
        )
        XCTAssertEqual(
            "http://192.168.1.10:8787/thread/controller.html",
            ClientConfig.normalizeControllerURL("  http://192.168.1.10:8787/thread/controller.html ")
        )
    }

    func testRejectsNonHttpSchemes() {
        XCTAssertNil(ClientConfig.normalizeControllerURL(nil))
        XCTAssertNil(ClientConfig.normalizeControllerURL("   "))
        XCTAssertNil(ClientConfig.normalizeControllerURL("javascript:alert(1)"))
        XCTAssertNil(ClientConfig.normalizeControllerURL("ftp://example.com/x"))
        XCTAssertNil(ClientConfig.normalizeControllerURL("not a url"))
        XCTAssertNil(ClientConfig.normalizeControllerURL("https://"))
    }

    func testSameSite() {
        let controller = "https://un-halt.com/thread/controller.html"
        XCTAssertTrue(ClientConfig.isSameSite(target: "https://un-halt.com/thread/assets/controller.js", controller: controller))
        XCTAssertFalse(ClientConfig.isSameSite(target: "https://github.com/x", controller: controller))
        XCTAssertFalse(ClientConfig.isSameSite(target: "https://evil.un-halt.com.evil.com/", controller: controller))
        XCTAssertFalse(ClientConfig.isSameSite(target: "about:blank", controller: controller))
    }
}

final class BridgeMessageTests: XCTestCase {
    func testParsesSaveFile() {
        let raw = #"{"type":"saveFile","name":"报告.md","mime":"text/markdown","base64":"aGVsbG8="}"#
        XCTAssertEqual(
            BridgeMessage.parse(raw),
            .saveFile(name: "报告.md", mime: "text/markdown", base64: "aGVsbG8=")
        )
    }

    func testParsesToastAndReady() {
        XCTAssertEqual(BridgeMessage.parse(#"{"type":"toast","message":"hello"}"#), .toast("hello"))
        XCTAssertEqual(
            BridgeMessage.parse(#"{"type":"ready","url":"https://un-halt.com/thread/controller.html"}"#),
            .ready(url: "https://un-halt.com/thread/controller.html")
        )
    }

    func testIgnoresInvalid() {
        XCTAssertNil(BridgeMessage.parse("not-json"))
        XCTAssertEqual(BridgeMessage.parse(#"{"type":"nope"}"#), .unknown)
        XCTAssertNil(BridgeMessage.parse(""))
    }

    func testSafeFileName() {
        XCTAssertEqual(BridgeMessage.safeFileName("../../etc/passwd"), "passwd")
        XCTAssertEqual(BridgeMessage.safeFileName("a:b*c.txt"), "a_b_c.txt")
        XCTAssertEqual(BridgeMessage.safeFileName(""), "download.bin")
        XCTAssertEqual(BridgeMessage.safeFileName(nil), "download.bin")
        XCTAssertEqual(BridgeMessage.safeFileName("...."), "download.bin")
        XCTAssertEqual(BridgeMessage.safeFileName(#"C:\Users\x\evil.txt"#), "evil.txt")
    }
}
