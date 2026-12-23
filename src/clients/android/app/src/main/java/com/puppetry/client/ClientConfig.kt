package com.puppetry.client

import java.net.URI

/**
 * 纯 Kotlin 的客户端配置工具：可用 JVM 单元测试覆盖。
 */
object ClientConfig {
    /** 默认加载的 Web 控制端地址（与站点部署一致）。 */
    const val DEFAULT_CONTROLLER_URL = "https://un-halt.com/thread/controller.html"
    const val PREFS_NAME = "puppetry_client"
    const val KEY_CONTROLLER_URL = "controller_url"

    /**
     * 规范化并校验用户填写的控制端地址：
     * 只接受 http/https 且带 host 的绝对 URL；返回去掉首尾空白的原文，非法返回 null。
     */
    fun normalizeControllerUrl(raw: String?): String? {
        val trimmed = raw?.trim().orEmpty()
        if (trimmed.isEmpty()) return null
        return try {
            val uri = URI(trimmed)
            val scheme = uri.scheme?.lowercase()
            if ((scheme == "http" || scheme == "https") && !uri.host.isNullOrEmpty()) trimmed else null
        } catch (e: Exception) {
            null
        }
    }

    /** 提取 host（小写）；非法返回 null。 */
    fun hostOf(url: String?): String? {
        return try {
            URI(url?.trim().orEmpty()).host?.lowercase()
        } catch (e: Exception) {
            null
        }
    }

    /**
     * 控制端页面同源判定：与当前控制端同 host 才允许继续在 WebView 内导航，
     * 其余链接（如 GitHub、外链）交给系统浏览器。
     */
    fun isSameSite(targetUrl: String?, controllerUrl: String?): Boolean {
        val target = hostOf(targetUrl) ?: return false
        val controller = hostOf(controllerUrl) ?: return false
        return target == controller
    }
}
