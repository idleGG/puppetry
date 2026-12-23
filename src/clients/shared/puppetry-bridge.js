/**
 * Puppetry 原生客户端注入桥（Android / iOS / 鸿蒙 共用同一份）。
 *
 * 三端原生壳都用 WebView 加载现有 Web 控制端（`/thread/controller.html`）。本脚本由
 * 原生壳在页面加载完成后注入，负责三件 WebView 做不来的事：
 *
 * 1. App 化样式：隐藏站点 topbar / footer / 标题区，只保留 `#puppetry-app`。
 * 2. 下载桥：Web 控制端用 `<a download href=blob:...>` 触发下载；WebView 不支持 blob
 *    下载，这里在捕获阶段拦截，把文件读成 base64 交给原生保存。
 * 3. 就绪通知：`{type:"ready"}` 交给原生（可用于日志/状态）。
 *
 * 原生 → JS 的约定：原生需要实现 `window.PuppetryNative.postMessage(string)`
 * （Android：addJavascriptInterface；鸿蒙：javaScriptProxy；iOS：WKScriptMessageHandler
 * 注入的 shim 也会挂到 `window.PuppetryNative.postMessage`）。
 */
(function () {
    'use strict';

    if (window.__puppetryNativeBridge) { return; }
    window.__puppetryNativeBridge = true;

    function send(payload) {
        try {
            var text = JSON.stringify(payload);
            if (window.PuppetryNative && typeof window.PuppetryNative.postMessage === 'function') {
                window.PuppetryNative.postMessage(text);
            } else if (window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.puppetry) {
                window.webkit.messageHandlers.puppetry.postMessage(text);
            }
        } catch (err) { /* 原生桥不可用：忽略（浏览器环境里本脚本不该被注入） */ }
    }

    // 1) App 化样式：站点 chrome 隐藏，只留 Puppetry 应用本体。
    try {
        var style = document.createElement('style');
        style.id = 'puppetry-native-style';
        style.textContent = [
            'html, body { height: 100%; margin: 0; }',
            'body { background: var(--unhalt-background, #efefef); -webkit-text-size-adjust: 100%; }',
            '.site-shell { min-height: 100vh !important; padding: 0 !important; }',
            '.site-shell > .container { width: auto !important; max-width: none !important; padding: 0 !important; margin: 0 !important; }',
            '.site-shell > .container > header.topbar,',
            '.site-shell > .container > footer.footer,',
            '.site-shell > .container > section.panel.section { display: none !important; }',
            '#puppetry-app { margin: 0 !important; padding: 0 !important; min-height: 0 !important; }',
            '.puppetry-layout { padding: 8px 10px 12px !important; }'
        ].join('\n');
        document.head.appendChild(style);
    } catch (err) { /* ignore */ }

    // 2) blob:/data: 下载 → 交给原生保存。
    document.addEventListener('click', function (event) {
        var target = event.target;
        var anchor = target && target.closest ? target.closest('a[download]') : null;
        if (!anchor) { return; }
        var href = anchor.getAttribute('href') || '';
        if (href.indexOf('blob:') !== 0 && href.indexOf('data:') !== 0) { return; }

        event.preventDefault();
        if (event.stopImmediatePropagation) { event.stopImmediatePropagation(); }
        else { event.stopPropagation(); }

        var name = anchor.getAttribute('download') || 'download.bin';
        fetch(href).then(function (res) { return res.blob(); }).then(function (blob) {
            var reader = new FileReader();
            reader.onload = function () {
                var dataUrl = String(reader.result || '');
                var comma = dataUrl.indexOf(',');
                if (comma < 0) { throw new Error('读取结果为空'); }
                send({
                    type: 'saveFile',
                    name: name,
                    mime: blob.type || 'application/octet-stream',
                    base64: dataUrl.slice(comma + 1)
                });
            };
            reader.onerror = function () { send({ type: 'toast', message: '下载失败：读取文件失败' }); };
            reader.readAsDataURL(blob);
        }).catch(function (err) {
            send({ type: 'toast', message: '下载失败：' + (err && err.message ? err.message : String(err)) });
        });
    }, true);

    // 3) 就绪通知。
    send({ type: 'ready', url: location.href });
})();
