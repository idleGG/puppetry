package com.puppetry.client

import org.json.JSONObject

/** 注入脚本 → 原生的消息。 */
sealed class BridgeMessage {
    data class SaveFile(val name: String, val mime: String, val base64: String) : BridgeMessage()
    data class Toast(val message: String) : BridgeMessage()
    data class Ready(val url: String) : BridgeMessage()
}

/**
 * 解析 `window.PuppetryNative.postMessage(json)` 收到的 JSON；纯 Kotlin，可单测。
 */
object NativeBridge {
    private val INVALID_FILE_CHARS = Regex("[\\\\/:*?\"<>|\\u0000-\\u001f]")

    fun parseMessage(raw: String?): BridgeMessage? {
        if (raw.isNullOrBlank()) return null
        return try {
            val obj = JSONObject(raw)
            when (obj.optString("type")) {
                "saveFile" -> BridgeMessage.SaveFile(
                    name = safeFileName(obj.optString("name")),
                    mime = obj.optString("mime").ifEmpty { "application/octet-stream" },
                    base64 = obj.optString("base64"),
                )
                "toast" -> BridgeMessage.Toast(obj.optString("message", ""))
                "ready" -> BridgeMessage.Ready(obj.optString("url", ""))
                else -> null
            }
        } catch (e: Exception) {
            null
        }
    }

    /** 只保留文件名本身，剔除路径分隔符与 Windows/Android 非法字符，避免路径穿越。 */
    fun safeFileName(name: String?): String {
        val base = (name ?: "").substringAfterLast('/').substringAfterLast('\\')
        val cleaned = base.replace(INVALID_FILE_CHARS, "_").trim().trim('.')
        val result = if (cleaned.isEmpty()) "download.bin" else cleaned.take(120)
        return result.ifEmpty { "download.bin" }
    }
}
