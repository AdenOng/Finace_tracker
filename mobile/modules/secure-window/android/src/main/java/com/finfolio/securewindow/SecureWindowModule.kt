package com.finfolio.securewindow

import android.view.WindowManager.LayoutParams.FLAG_SECURE
import expo.modules.kotlin.functions.Queues
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

/**
 * Keeps the app out of screenshots and the recent-apps preview. expo-screen-capture does this too,
 * but it also listens for screenshots, which Android announces to the user, and asks for photos.
 */
class SecureWindowModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("SecureWindow")

    AsyncFunction("setSecure") { secure: Boolean ->
      val window = appContext.throwingActivity.window
      if (secure) window.addFlags(FLAG_SECURE) else window.clearFlags(FLAG_SECURE)
    }.runOnQueue(Queues.MAIN)
  }
}
