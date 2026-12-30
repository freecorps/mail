// Android system glue the app needs and Expo has no JS API for:
//
// - The home-screen widgets' snapshots (src/widgets/store.android.ts). The app writes each widget's JSON
//   (src/widgets/snapshot.ts) here; MailWidgets.kt draws it.
// - `setCover` (src/lib/system.ts): keeps the inbox out of the recent apps' thumbnail while the app lock is on. Before
//   Android 13 the only way is FLAG_SECURE, which also blocks screenshots.
package app.freecorps.mail.system

import android.app.Activity
import android.os.Build
import android.view.WindowManager
import expo.modules.kotlin.exception.Exceptions
import expo.modules.kotlin.functions.Coroutine
import expo.modules.kotlin.functions.Queues
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

class MailSystemModule : Module() {
  private var covered = false

  private fun cover(activity: Activity, on: Boolean) {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) activity.setRecentsScreenshotEnabled(!on)
    else if (on) activity.window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
    else activity.window.clearFlags(WindowManager.LayoutParams.FLAG_SECURE)
  }

  override fun definition() = ModuleDefinition {
    Name("MailSystem")

    AsyncFunction("setWidget") Coroutine { kind: String, json: String ->
      val context = appContext.reactContext?.applicationContext ?: throw Exceptions.ReactContextLost()
      MailWidgets.write(context, kind, json)
    }

    AsyncFunction("setCover") { on: Boolean ->
      covered = on
      appContext.currentActivity?.let { cover(it, on) }
      Unit
    }.runOnQueue(Queues.MAIN)

    // No activity when it was asked, or a new one since.
    OnActivityEntersForeground {
      if (covered) appContext.currentActivity?.let { cover(it, true) }
    }
  }
}
