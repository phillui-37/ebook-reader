package xyz.kgy.yeanreader.externalwebview

import android.annotation.SuppressLint
import android.app.Activity
import android.graphics.Color
import android.view.View
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.JavascriptInterface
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
import java.util.concurrent.ConcurrentHashMap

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
}

@TauriPlugin
class ExternalWebViewPlugin(private val activity: Activity) : Plugin(activity) {
    private var webView: WebView? = null
    private var headerHeight = 48.0
    private val pendingEval = ConcurrentHashMap<String, Invoke>()

    private inner class YeanJsBridge {
        @JavascriptInterface
        fun postResult(reqId: String, ok: Boolean, payload: String) {
            val inv = pendingEval.remove(reqId) ?: return
            if (ok) {
                inv.resolve(JSObject().apply { put("value", payload) })
            } else {
                inv.reject(payload)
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
        view.webChromeClient = WebChromeClient()
        view.webViewClient = object : WebViewClient() {
            override fun onPageFinished(view: WebView, url: String) {
                CookieManager.getInstance().flush()
                trigger("external-reader-navigated", JSObject().apply {
                    put("url", url)
                    put("pageTitle", view.title ?: JSONObject.NULL)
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
        (view.parent as? ViewGroup)?.removeView(view)
        parent.addView(
            view,
            FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT
            ).apply { topMargin = dpToPx(headerHeight) }
        )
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
                    view.visibility = View.GONE
                }
            }
            invoke.resolve(JSObject())
        }
    }

    @Command
    fun close(invoke: Invoke) {
        activity.runOnUiThread {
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
            if (view == null) {
                invoke.reject("External WebView is not open")
            } else {
                val reqId = UUID.randomUUID().toString()
                pendingEval[reqId] = invoke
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
                view.evaluateJavascript(wrapped, null)
            }
        }
    }
}
