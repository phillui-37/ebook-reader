package xyz.kgyproduction.shuyu

import android.content.Intent
import android.content.res.Configuration
import android.os.Bundle
import androidx.activity.OnBackPressedCallback
import androidx.activity.enableEdgeToEdge
import xyz.kgyproduction.shuyu.externalwebview.ExternalWebViewPlugin

class MainActivity : TauriActivity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
    ExternalWebViewPlugin.handleIncomingIntent(this, intent)
    onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
      override fun handleOnBackPressed() {
        if (ExternalWebViewPlugin.forActivity(this@MainActivity)?.requestBack() != true) {
          moveTaskToBack(true)
        }
      }
    })
  }

  override fun onNewIntent(intent: Intent) {
    super.onNewIntent(intent)
    setIntent(intent)
    ExternalWebViewPlugin.handleIncomingIntent(this, intent)
  }

  override fun onPause() {
    ExternalWebViewPlugin.forActivity(this)?.lifecycle("paused")
    super.onPause()
  }

  override fun onResume() {
    super.onResume()
    ExternalWebViewPlugin.forActivity(this)?.applySystemBars()
    ExternalWebViewPlugin.forActivity(this)?.lifecycle("resumed")
  }

  override fun onWindowFocusChanged(hasFocus: Boolean) {
    super.onWindowFocusChanged(hasFocus)
    if (hasFocus) {
      ExternalWebViewPlugin.forActivity(this)?.applySystemBars()
    }
  }

  override fun onConfigurationChanged(newConfig: Configuration) {
    super.onConfigurationChanged(newConfig)
    ExternalWebViewPlugin.forActivity(this)?.lifecycle("resized")
  }
}
