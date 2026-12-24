package com.puppetry.client

import android.annotation.SuppressLint
import android.app.Activity
import android.app.AlertDialog
import android.content.ActivityNotFoundException
import android.content.ContentValues
import android.content.Intent
import android.content.pm.ApplicationInfo
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.provider.MediaStore
import android.util.Base64
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.view.WindowInsets
import android.webkit.CookieManager
import android.webkit.JavascriptInterface
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebStorage
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.TextView
import android.widget.Toast
import java.io.File
import java.io.FileOutputStream
import java.io.IOException

/**
 * Puppetry Android 控制端原生壳。
 *
 * 设计：原生负责「应用壳」——标题栏、加载/重试、设置（控制端 URL）、文件选择、
 * 下载落盘、返回键与外链；内容由 Web 控制端（controller.html）在 WebView 内承载，
 * 与站点同源、自带 IndexedDB 身份存储与端到端加密逻辑。
 */
class MainActivity : Activity() {

    private lateinit var root: LinearLayout
    private lateinit var webView: WebView
    private lateinit var progress: ProgressBar
    private lateinit var errorPanel: LinearLayout
    private lateinit var errorText: TextView
    private var currentUrl: String = ClientConfig.DEFAULT_CONTROLLER_URL
    private var filePathCallback: ValueCallback<Array<Uri>>? = null

    private val bridgeScript: String by lazy {
        try {
            assets.open("puppetry-bridge.js").bufferedReader(Charsets.UTF_8).use { it.readText() }
        } catch (e: Exception) {
            ""
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        // 仅 debug 构建开启 WebView 远程调试（chrome://inspect 需要）。
        if ((applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE) != 0) {
            WebView.setWebContentsDebuggingEnabled(true)
        }
        val prefs = getSharedPreferences(ClientConfig.PREFS_NAME, MODE_PRIVATE)
        currentUrl = ClientConfig.normalizeControllerUrl(
            prefs.getString(ClientConfig.KEY_CONTROLLER_URL, ClientConfig.DEFAULT_CONTROLLER_URL)
        ) ?: ClientConfig.DEFAULT_CONTROLLER_URL

        buildUi()
        configureWebView()
        webView.loadUrl(currentUrl)
    }

    private fun dp(value: Int): Int = (value * resources.displayMetrics.density).toInt()

    private fun buildUi() {
        val primary = Color.parseColor("#154AA5")
        val primaryDark = Color.parseColor("#103A82")
        val background = Color.parseColor("#EFEFEF")

        root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundColor(primaryDark)
        }

        val topbar = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setBackgroundColor(primary)
            setPadding(dp(16), 0, dp(6), 0)
        }
        val title = TextView(this).apply {
            text = "Puppetry"
            setTextColor(Color.WHITE)
            textSize = 19f
            setTypeface(typeface, android.graphics.Typeface.BOLD)
        }
        topbar.addView(title, LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f))
        topbar.addView(
            textButton("刷新") { webView.reload() },
            LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, dp(44))
        )
        topbar.addView(
            textButton("设置") { showSettings() },
            LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, dp(44))
        )
        root.addView(topbar, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(52)))

        val content = FrameLayout(this).apply { setBackgroundColor(background) }

        webView = WebView(this).apply {
            layoutParams = FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
            )
        }
        content.addView(webView)

        progress = ProgressBar(this).apply {
            visibility = View.GONE
            layoutParams = FrameLayout.LayoutParams(
                dp(28), dp(28), Gravity.TOP or Gravity.CENTER_HORIZONTAL
            ).apply { topMargin = dp(18) }
        }
        content.addView(progress)

        errorPanel = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER
            visibility = View.GONE
            layoutParams = FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
            )
            setPadding(dp(24), dp(24), dp(24), dp(24))
        }
        errorText = TextView(this).apply {
            textSize = 14f
            setTextColor(Color.parseColor("#6A6A6A"))
            gravity = Gravity.CENTER
        }
        errorPanel.addView(errorText)
        val retry = textButton("重试", onPrimary = true) { webView.loadUrl(currentUrl) }.apply {
            text = "重试"
            setTextColor(Color.WHITE)
            setBackgroundColor(primary)
            setPadding(dp(20), dp(10), dp(20), dp(10))
        }
        errorPanel.addView(
            retry,
            LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply {
                topMargin = dp(14)
            }
        )
        content.addView(errorPanel)

        root.addView(content, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0).apply { weight = 1f })
        setContentView(root)

        if (Build.VERSION.SDK_INT >= 30) {
            window.setDecorFitsSystemWindows(false)
            root.setOnApplyWindowInsetsListener { view, insets ->
                val bars = insets.getInsets(WindowInsets.Type.systemBars())
                view.setPadding(0, bars.top, 0, 0)
                content.setPadding(0, 0, 0, bars.bottom)
                insets
            }
        }
    }

    private fun textButton(label: String, onPrimary: Boolean = false, onClick: () -> Unit): Button {
        return Button(this).apply {
            text = label
            isAllCaps = false
            textSize = 14f
            setTextColor(if (onPrimary) Color.WHITE else Color.WHITE)
            setBackgroundColor(Color.TRANSPARENT)
            minimumWidth = 0
            minimumHeight = 0
            setPadding(dp(10), 0, dp(10), 0)
            setOnClickListener { onClick() }
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun configureWebView() {
        webView.setBackgroundColor(Color.parseColor("#EFEFEF"))
        webView.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            databaseEnabled = true
            useWideViewPort = true
            loadWithOverviewMode = true
            builtInZoomControls = false
            displayZoomControls = false
            setSupportZoom(false)
            userAgentString = userAgentString + " PuppetryClient/0.1.0 (Android)"
        }
        webView.addJavascriptInterface(PuppetryBridge(), "PuppetryNative")

        webView.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean {
                val target = request?.url ?: return false
                if (ClientConfig.isSameSite(target.toString(), currentUrl)) return false
                return openExternally(target)
            }

            override fun onPageStarted(view: WebView?, url: String?, favicon: android.graphics.Bitmap?) {
                super.onPageStarted(view, url, favicon)
                progress.visibility = View.VISIBLE
                errorPanel.visibility = View.GONE
            }

            override fun onPageFinished(view: WebView?, url: String?) {
                super.onPageFinished(view, url)
                progress.visibility = View.GONE
                if (bridgeScript.isNotEmpty()) view?.evaluateJavascript(bridgeScript, null)
            }

            override fun onReceivedError(
                view: WebView?,
                request: WebResourceRequest?,
                error: WebResourceError?
            ) {
                if (request?.isForMainFrame == true) {
                    progress.visibility = View.GONE
                    errorText.text = "无法加载控制端页面\n${error?.description ?: "网络错误"}\n\n请检查网络或「设置」中的地址。"
                    errorPanel.visibility = View.VISIBLE
                }
            }
        }

        webView.webChromeClient = object : WebChromeClient() {
            override fun onProgressChanged(view: WebView?, newProgress: Int) {
                if (newProgress >= 100) progress.visibility = View.GONE
            }

            override fun onShowFileChooser(
                webView: WebView?,
                filePathCallback: ValueCallback<Array<Uri>>?,
                fileChooserParams: FileChooserParams?
            ): Boolean {
                this@MainActivity.filePathCallback?.onReceiveValue(null)
                this@MainActivity.filePathCallback = filePathCallback
                val intent = Intent(Intent.ACTION_GET_CONTENT).apply {
                    addCategory(Intent.CATEGORY_OPENABLE)
                    type = "*/*"
                }
                return try {
                    @Suppress("DEPRECATION")
                    startActivityForResult(
                        Intent.createChooser(intent, "选择要上传的文件"),
                        REQUEST_FILE_CHOOSER
                    )
                    true
                } catch (e: ActivityNotFoundException) {
                    this@MainActivity.filePathCallback = null
                    false
                }
            }
        }
    }

    private fun openExternally(uri: Uri): Boolean {
        return try {
            startActivity(Intent(Intent.ACTION_VIEW, uri))
            true
        } catch (e: ActivityNotFoundException) {
            true
        }
    }

    @Deprecated("Deprecated in Java")
    override fun onBackPressed() {
        if (webView.canGoBack()) {
            webView.goBack()
        } else {
            super.onBackPressed()
        }
    }

    @Deprecated("Deprecated in Java")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        if (requestCode == REQUEST_FILE_CHOOSER) {
            val uris: Array<Uri> = if (resultCode == RESULT_OK && data?.data != null) {
                arrayOf(data.data!!)
            } else {
                emptyArray()
            }
            filePathCallback?.onReceiveValue(uris)
            filePathCallback = null
        }
    }

    override fun onResume() {
        super.onResume()
        webView.onResume()
    }

    override fun onPause() {
        webView.onPause()
        super.onPause()
    }

    override fun onDestroy() {
        try {
            webView.destroy()
        } catch (e: Exception) { /* ignore */ }
        super.onDestroy()
    }

    private fun showSettings() {
        val prefs = getSharedPreferences(ClientConfig.PREFS_NAME, MODE_PRIVATE)
        val container = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(22), dp(8), dp(22), 0)
        }
        val input = EditText(this).apply {
            setText(currentUrl)
            hint = ClientConfig.DEFAULT_CONTROLLER_URL
            isSingleLine = true
            textSize = 14f
        }
        val hint = TextView(this).apply {
            text = "控制端页面地址。默认指向 un-halt.com 的 Web 控制端；本机联调可填局域网地址（需允许 HTTP）。"
            textSize = 12f
            setTextColor(Color.parseColor("#6A6A6A"))
            setPadding(0, dp(8), 0, 0)
        }
        container.addView(input)
        container.addView(hint)

        AlertDialog.Builder(this)
            .setTitle("设置")
            .setView(container)
            .setPositiveButton("保存") { _, _ ->
                val normalized = ClientConfig.normalizeControllerUrl(input.text.toString())
                if (normalized == null) {
                    Toast.makeText(this, "地址需为 http:// 或 https:// 开头的完整 URL", Toast.LENGTH_SHORT).show()
                    return@setPositiveButton
                }
                prefs.edit().putString(ClientConfig.KEY_CONTROLLER_URL, normalized).apply()
                currentUrl = normalized
                errorPanel.visibility = View.GONE
                webView.loadUrl(normalized)
            }
            .setNeutralButton("清除本地数据") { _, _ -> confirmClearData() }
            .setNegativeButton("取消", null)
            .show()
    }

    private fun confirmClearData() {
        AlertDialog.Builder(this)
            .setTitle("清除本地数据")
            .setMessage("将清除本机保存的配对身份与缓存（IndexedDB / localStorage / Cookie）。清除后需要重新配对受控端。继续？")
            .setPositiveButton("清除") { _, _ ->
                WebStorage.getInstance().deleteAllData()
                CookieManager.getInstance().removeAllCookies(null)
                webView.clearCache(true)
                webView.clearHistory()
                webView.clearFormData()
                Toast.makeText(this, "本地数据已清除", Toast.LENGTH_SHORT).show()
                webView.loadUrl(currentUrl)
            }
            .setNegativeButton("取消", null)
            .show()
    }

    private fun saveToDownloads(name: String, mime: String, bytes: ByteArray): String {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            val values = ContentValues().apply {
                put(MediaStore.Downloads.DISPLAY_NAME, name)
                put(MediaStore.Downloads.MIME_TYPE, mime)
                put(MediaStore.Downloads.IS_PENDING, 1)
            }
            val uri = contentResolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
                ?: throw IOException("无法创建下载条目")
            try {
                contentResolver.openOutputStream(uri)?.use { it.write(bytes) } ?: throw IOException("无法打开输出流")
                val done = ContentValues().apply { put(MediaStore.Downloads.IS_PENDING, 0) }
                contentResolver.update(uri, done, null, null)
            } catch (e: Exception) {
                contentResolver.delete(uri, null, null)
                throw e
            }
            return "下载/$name"
        }
        val dir = getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS) ?: filesDir
        if (!dir.exists()) dir.mkdirs()
        val file = File(dir, name)
        FileOutputStream(file).use { it.write(bytes) }
        return file.absolutePath
    }

    private inner class PuppetryBridge {
        @JavascriptInterface
        fun postMessage(raw: String?) {
            when (val msg = NativeBridge.parseMessage(raw)) {
                is BridgeMessage.SaveFile -> {
                    Thread {
                        try {
                            val bytes = Base64.decode(msg.base64, Base64.DEFAULT)
                            val saved = saveToDownloads(msg.name, msg.mime, bytes)
                            runOnUiThread {
                                Toast.makeText(this@MainActivity, "已保存：$saved", Toast.LENGTH_LONG).show()
                            }
                        } catch (e: Exception) {
                            runOnUiThread {
                                Toast.makeText(
                                    this@MainActivity,
                                    "保存失败：${e.message ?: "未知错误"}",
                                    Toast.LENGTH_LONG
                                ).show()
                            }
                        }
                    }.start()
                }
                is BridgeMessage.Toast -> runOnUiThread {
                    Toast.makeText(this@MainActivity, msg.message, Toast.LENGTH_SHORT).show()
                }
                is BridgeMessage.Ready -> { /* 页面就绪 */ }
                null -> {}
            }
        }
    }

    companion object {
        private const val REQUEST_FILE_CHOOSER = 1001
    }
}
