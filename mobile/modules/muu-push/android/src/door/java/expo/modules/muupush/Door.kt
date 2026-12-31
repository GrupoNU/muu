package expo.modules.muupush

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

/**
 * A way in for tests, in builds that say that they are not for real mail and in no other
 * (tools/withPush.js). It gives what Google would give, sealed, to the same place. Only
 * the shell of the phone can call it: it asks for a permission that no app can have.
 *
 *   adb shell am broadcast -n <app>/expo.modules.muupush.Door --es v 1 --es m <sealed> [--ez silent true]
 */
class Door : BroadcastReceiver() {
  override fun onReceive(context: Context, intent: Intent) {
    val waiting = goAsync()
    Thread {
      Arrivals.take(context, intent.getStringExtra("v"), intent.getStringExtra("m"), !intent.getBooleanExtra("silent", false))
      waiting.finish()
    }.start()
  }
}
