package com.puppetry.client

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ClientConfigTest {
    @Test
    fun acceptsHttpAndHttpsUrls() {
        assertEquals(
            "https://un-halt.com/thread/controller.html",
            ClientConfig.normalizeControllerUrl("https://un-halt.com/thread/controller.html")
        )
        assertEquals(
            "http://192.168.1.10:8787/thread/controller.html",
            ClientConfig.normalizeControllerUrl("  http://192.168.1.10:8787/thread/controller.html ")
        )
    }

    @Test
    fun rejectsNonHttpSchemesAndGarbage() {
        assertNull(ClientConfig.normalizeControllerUrl(null))
        assertNull(ClientConfig.normalizeControllerUrl("   "))
        assertNull(ClientConfig.normalizeControllerUrl("javascript:alert(1)"))
        assertNull(ClientConfig.normalizeControllerUrl("ftp://example.com/x"))
        assertNull(ClientConfig.normalizeControllerUrl("not a url"))
        assertNull(ClientConfig.normalizeControllerUrl("https://"))
    }

    @Test
    fun hostOfIsCaseInsensitive() {
        assertEquals("un-halt.com", ClientConfig.hostOf("https://UN-HALT.com/thread/controller.html"))
        assertNull(ClientConfig.hostOf(":::bad:::"))
    }

    @Test
    fun sameSiteOnlyForSameHost() {
        val controller = "https://un-halt.com/thread/controller.html"
        assertTrue(ClientConfig.isSameSite("https://un-halt.com/thread/assets/controller.js", controller))
        assertFalse(ClientConfig.isSameSite("https://github.com/foo", controller))
        assertFalse(ClientConfig.isSameSite("https://evil.un-halt.com.evil.com/", controller))
        assertFalse(ClientConfig.isSameSite("about:blank", controller))
    }

    @Test
    fun defaultUrlIsHttps() {
        assertTrue(ClientConfig.DEFAULT_CONTROLLER_URL.startsWith("https://"))
    }
}
