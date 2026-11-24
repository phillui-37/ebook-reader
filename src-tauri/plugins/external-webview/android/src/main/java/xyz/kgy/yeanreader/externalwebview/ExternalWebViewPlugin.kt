package xyz.kgy.yeanreader.externalwebview

import android.app.Activity
import android.graphics.Color
import android.view.View
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.WebChromeClient
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import app.tauri.plugin.JSObject
import app.tauri.annotation.Command
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.Plugin
import org.json.JSONObject

@TauriPlugin
class ExternalWebViewPlugin(private val activity: Activity) : Plugin(activity) {
    private var webView: WebView? = null
    private var headerHeight = 48.0

    private fun dpToPx(dp: Double): Int =
        (dp * activity.resources.displayMetrics.density + 0.5).toInt()

    private fun ensureWebView(): WebView {
        webView?.let { return it }
        val view = WebView(activity)
        view.setBackgroundColor(Color.WHITE)
        view.settings.javaScriptEnabled = true
        view.settings.domStorageEnabled = true
        view.settings.userAgentString = view.settings.userAgentString.replace("; wv", "")
        CookieManager.getInstance().setAcceptCookie(true)
        CookieManager.getInstance().setAcceptThirdPartyCookies(view, true)
        view.webChromeClient = WebChromeClient()
        view.webViewClient = object : WebViewClient() {
            override fun onPageFinished(view: WebView, url: String) {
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
        parent.addView(view, FrameLayout.LayoutParams(
            FrameLayout.LayoutParams.MATCH_PARENT,
            FrameLayout.LayoutParams.MATCH_PARENT
        ).apply { topMargin = dpToPx(headerHeight) })
    }

    @Command
    fun open(invoke: Invoke) {
        val url = invoke.getString("url")
        headerHeight = invoke.getDouble("headerHeightLogical") ?: 48.0
        activity.runOnUiThread {
            val view = ensureWebView()
            attach(view)
            view.visibility = View.VISIBLE
            view.loadUrl(url)
            invoke.resolve(url)
        }
    }

    @Command
    fun setVisible(invoke: Invoke) {
        headerHeight = invoke.getDouble("headerHeightLogical") ?: headerHeight
        val visible = invoke.getBoolean("visible")
        activity.runOnUiThread {
            webView?.let { view ->
                if (visible) {
                    attach(view)
                    view.visibility = View.VISIBLE
                } else {
                    view.visibility = View.GONE
                }
            }
            invoke.resolve()
        }
    }

    @Command
    fun close(invoke: Invoke) {
        activity.runOnUiThread {
            webView?.let { view ->
                (view.parent as? ViewGroup)?.removeView(view)
                view.stopLoading()
                view.destroy()
            }
            webView = null
            invoke.resolve()
        }
    }

    @Command
    fun evalJs(invoke: Invoke) {
        val script = invoke.getString("script")
        activity.runOnUiThread {
            val view = webView
            if (view == null) {
                invoke.reject("External WebView is not open")
            } else {
                view.evaluateJavascript(script) { result ->
                    invoke.resolve(result ?: "null")
                }
            }
        }
    }
}
