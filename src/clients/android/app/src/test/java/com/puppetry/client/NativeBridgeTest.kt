package com.puppetry.client

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class NativeBridgeTest {
    @Test
    fun parsesSaveFileMessage() {
        val msg = NativeBridge.parseMessage(
            """{"type":"saveFile","name":"报告.md","mime":"text/markdown","base64":"aGVsbG8="}"""
        )
        assertTrue(msg is BridgeMessage.SaveFile)
        msg as BridgeMessage.SaveFile
        assertEquals("报告.md", msg.name)
        assertEquals("text/markdown", msg.mime)
        assertEquals("aGVsbG8=", msg.base64)
    }

    @Test
    fun parsesToastAndReady() {
        val toast = NativeBridge.parseMessage("""{"type":"toast","message":"hello"}""")
        assertEquals(BridgeMessage.Toast("hello"), toast)
        val ready = NativeBridge.parseMessage("""{"type":"ready","url":"https://un-halt.com/thread/controller.html"}""")
        assertTrue(ready is BridgeMessage.Ready)
    }

    @Test
    fun unknownOrInvalidMessagesAreIgnored() {
        assertNull(NativeBridge.parseMessage(null))
        assertNull(NativeBridge.parseMessage(""))
        assertNull(NativeBridge.parseMessage("not-json"))
        assertNull(NativeBridge.parseMessage("""{"type":"nope"}"""))
    }

    @Test
    fun safeFileNameStripsTraversalAndInvalidChars() {
        assertEquals("passwd", NativeBridge.safeFileName("../../etc/passwd"))
        assertEquals("a_b_c.txt", NativeBridge.safeFileName("a:b*c.txt"))
        assertEquals("download.bin", NativeBridge.safeFileName(""))
        assertEquals("download.bin", NativeBridge.safeFileName(null))
        assertEquals("download.bin", NativeBridge.safeFileName("...."))
        assertEquals("evil.txt", NativeBridge.safeFileName("C:\\Users\\x\\evil.txt"))
    }
}
