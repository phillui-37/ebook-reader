package xyz.kgy.yeanreader.externalwebview

import android.annotation.SuppressLint
import android.app.Activity
import android.graphics.Color
import android.os.Handler
import android.os.Looper
import android.view.View
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.JavascriptInterface
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebChromeClient
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import org.json.JSONObject
import java.util.UUID
import java.lang.ref.WeakReference

@InvokeArg
class OpenArgs {
    var url: String = ""
    var headerHeightLogical: Double = 48.0
}

@InvokeArg
class SetVisibleArgs {
    var visible: Boolean = true
    var headerHeightLogical: Double = 48.0
}

@InvokeArg
class EvalJsArgs {
    var script: String = ""
    var timeoutMs: Long = 10_250
}

@InvokeArg
class BackResultArgs {
    var requestId: Int = 0
    var handled: Boolean = false
    var accepted: Boolean = false
}

@TauriPlugin
class ExternalWebViewPlugin(private val activity: Activity) : Plugin(activity) {
    companion object {
        private var active: WeakReference<ExternalWebViewPlugin>? = null

        fun forActivity(activity: Activity): ExternalWebViewPlugin? =
            active?.get()?.takeIf { it.activity === activity }
    }

    override fun load(webView: WebView) {
        active = WeakReference(this)
    }

    private var nextBackId = 0
    private data class PendingBack(val id: Int, val timeout: Runnable)
    private var pendingBack: PendingBack? = null
    private var foreground = true

    private fun completeBack(id: Int, handled: Boolean) {
        val pending = pendingBack ?: return
        if (pending.id != id) return
        pendingBack = null
        handler.removeCallbacks(pending.timeout)
        if (!handled && foreground) activity.moveTaskToBack(true)
    }

    fun requestBack(): Boolean {
        if (pendingBack != null) return true
        if (!hasListener("app-back-requested")) return false
        val id = ++nextBackId
        val timeout = Runnable { completeBack(id, handled = false) }
        pendingBack = PendingBack(id, timeout)
        handler.postDelayed(timeout, 1_500L)
        trigger("app-back-requested", JSObject().apply { put("requestId", id) })
        return true
    }

    fun lifecycle(state: String) {
        when (state) {
            "paused" -> {
                foreground = false
                pendingBack?.let { completeBack(it.id, handled = true) }
            }
            "resumed" -> foreground = true
            "resized" -> webView?.let { attach(it) }
        }
        trigger("app-lifecycle-state", JSObject().apply { put("state", state) })
    }

    @Command
    fun goBack(invoke: Invoke) {
        activity.runOnUiThread {
            val view = webView
            val handled = view != null && view.visibility == View.VISIBLE && view.canGoBack()
            if (handled) view?.goBack()
            invoke.resolve(JSObject().apply { put("handled", handled) })
        }
    }

    @Command
    fun notifyBackUnhandled(invoke: Invoke) {
        val args = invoke.parseArgs(BackResultArgs::class.java)
        activity.runOnUiThread {
            if (args.accepted) {
                pendingBack?.takeIf { it.id == args.requestId }?.let {
                    handler.removeCallbacks(it.timeout)
                }
            } else {
                completeBack(args.requestId, args.handled)
            }
            invoke.resolve(JSObject())
        }
    }

    private var webView: WebView? = null
    private var headerHeight = 48.0
    private data class PendingEval(val invoke: Invoke, val timeout: Runnable)

    // Serialize registration and every completion path on the main looper.
    private val handler = Handler(Looper.getMainLooper())
    private val pendingEvals = mutableMapOf<String, PendingEval>()

    private fun takeEval(reqId: String): Invoke? {
        val pending = pendingEvals.remove(reqId) ?: return null
        handler.removeCallbacks(pending.timeout)
        return pending.invoke
    }

    private fun rejectPendingEvals(reason: String) {
        for (reqId in pendingEvals.keys.toList()) {
            takeEval(reqId)?.reject(reason)
        }
    }

    private inner class YeanJsBridge {
        @JavascriptInterface
        fun postResult(reqId: String, ok: Boolean, payload: String) {
            handler.post {
                val invoke = takeEval(reqId) ?: return@post
                if (ok) {
                    invoke.resolve(JSObject().apply { put("value", payload) })
                } else {
                    invoke.reject(payload)
                }
            }
        }
    }

    private fun dpToPx(dp: Double): Int =
        (dp * activity.resources.displayMetrics.density + 0.5).toInt()

    @SuppressLint("SetJavaScriptEnabled")
    private fun ensureWebView(): WebView {
        webView?.let { return it }
        val view = WebView(activity)
        view.setBackgroundColor(Color.WHITE)
        view.settings.javaScriptEnabled = true
        view.settings.domStorageEnabled = true
        view.settings.databaseEnabled = true
        view.settings.userAgentString = view.settings.userAgentString.replace("; wv", "")
        view.addJavascriptInterface(YeanJsBridge(), "__YeanAndroidBridge")
        CookieManager.getInstance().setAcceptCookie(true)
        CookieManager.getInstance().setAcceptThirdPartyCookies(view, true)
        view.addOnAttachStateChangeListener(object : View.OnAttachStateChangeListener {
            override fun onViewAttachedToWindow(view: View) = Unit

            override fun onViewDetachedFromWindow(view: View) {
                if (webView === view) rejectPendingEvals("External WebView detached")
            }
        })
        view.webChromeClient = WebChromeClient()
        view.webViewClient = object : WebViewClient() {
            override fun onPageStarted(view: WebView, url: String, favicon: android.graphics.Bitmap?) {
                if (webView !== view) return
                rejectPendingEvals("External WebView navigated")
                trigger("external-reader-navigated", JSObject().apply {
                    put("url", url)
                    put("phase", "started")
                })
            }

            override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
                if (webView === view) {
                    rejectPendingEvals("External WebView renderer exited")
                    webView = null
                }
                (view.parent as? ViewGroup)?.removeView(view)
                view.destroy()
                return true
            }

            override fun onPageFinished(view: WebView, url: String) {
                CookieManager.getInstance().flush()
                trigger("external-reader-navigated", JSObject().apply {
                    put("url", url)
                    put("pageTitle", view.title ?: JSONObject.NULL)
                    put("phase", "finished")
                })
            }

            override fun doUpdateVisitedHistory(view: WebView, url: String, isReload: Boolean) {
                trigger("external-reader-navigated", JSObject().apply {
                    put("url", url)
                    put("pageTitle", view.title ?: JSONObject.NULL)
                })
            }
        }
        webView = view
        return view
    }

    private fun attach(view: WebView) {
        val parent = activity.findViewById<FrameLayout>(android.R.id.content)
        val params = FrameLayout.LayoutParams(
            FrameLayout.LayoutParams.MATCH_PARENT,
            FrameLayout.LayoutParams.MATCH_PARENT
        ).apply { topMargin = dpToPx(headerHeight) }
        if (view.parent === parent) {
            view.layoutParams = params
        } else {
            (view.parent as? ViewGroup)?.removeView(view)
            parent.addView(view, params)
        }
    }

    @Command
    fun currentUrl(invoke: Invoke) {
        activity.runOnUiThread {
            val current = webView?.url
            invoke.resolve(JSObject().apply {
                put("value", current ?: JSONObject.NULL)
            })
        }
    }

    @Command
    fun open(invoke: Invoke) {
        val args = invoke.parseArgs(OpenArgs::class.java)
        headerHeight = if (args.headerHeightLogical > 0.0) args.headerHeightLogical else 48.0
        activity.runOnUiThread {
            val view = ensureWebView()
            attach(view)
            view.visibility = View.VISIBLE
            if (view.url != args.url) {
                view.loadUrl(args.url)
            }
            invoke.resolve(JSObject().apply { put("value", args.url) })
        }
    }

    @Command
    fun setVisible(invoke: Invoke) {
        val args = invoke.parseArgs(SetVisibleArgs::class.java)
        if (args.headerHeightLogical > 0.0) {
            headerHeight = args.headerHeightLogical
        }
        activity.runOnUiThread {
            webView?.let { view ->
                if (args.visible) {
                    attach(view)
                    view.visibility = View.VISIBLE
                } else {
                    view.visibility = View.INVISIBLE
                }
            }
            invoke.resolve(JSObject())
        }
    }

    @Command
    fun close(invoke: Invoke) {
        activity.runOnUiThread {
            rejectPendingEvals("External WebView closed")
            CookieManager.getInstance().flush()
            webView?.let { view ->
                (view.parent as? ViewGroup)?.removeView(view)
                view.stopLoading()
                view.destroy()
            }
            webView = null
            invoke.resolve(JSObject())
        }
    }

    @Command
    fun evalJs(invoke: Invoke) {
        val args = invoke.parseArgs(EvalJsArgs::class.java)
        activity.runOnUiThread {
            val view = webView
            if (view == null || !view.isAttachedToWindow) {
                invoke.reject("External WebView is not attached")
            } else {
                val reqId = UUID.randomUUID().toString()
                val timeout = Runnable { takeEval(reqId)?.reject("Timed out waiting for Android WebView script result") }
                pendingEvals[reqId] = PendingEval(invoke, timeout)
                handler.postDelayed(timeout, args.timeoutMs)
                val escapedId = JSONObject.quote(reqId)
                val wrapped = """
                    (async () => {
                      try {
                        const __v = await (
                          ${args.script}
                        );
                        window.__YeanAndroidBridge.postResult($escapedId, true, JSON.stringify(__v));
                      } catch (__e) {
                        window.__YeanAndroidBridge.postResult($escapedId, false, String(__e && __e.message ? __e.message : __e));
                      }
                    })();
                """.trimIndent()
                try {
                    view.evaluateJavascript(wrapped, null)
                } catch (error: RuntimeException) {
                    takeEval(reqId)?.reject(error.message ?: "Could not evaluate Android WebView script")
                }
            }
        }
    }
}
