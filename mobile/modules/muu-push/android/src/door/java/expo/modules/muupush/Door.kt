package expo.modules.muupush

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.ApplicationInfo

/**
 * A way in for tests, in builds that say that they are not for real mail and in no other
 * (tools/withPush.js). It gives what Google would give, sealed, to the same place. It asks
 * for a permission that the shell of the phone has, and that the system gives to few apps or
 * somebody could give with adb. So it does nothing either in an app that cannot be debugged,
 * as are all those that a store takes.
 *
 *   adb shell am broadcast -n <app>/expo.modules.muupush.Door --es v 1 --es m <sealed> [--ez silent true]
 */
class Door : BroadcastReceiver() {
  override fun onReceive(context: Context, intent: Intent) {
    if (context.applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE == 0) return
    val waiting = goAsync()
    Thread {
      Arrivals.take(context, intent.getStringExtra("v"), intent.getStringExtra("m"), !intent.getBooleanExtra("silent", false))
      waiting.finish()
    }.start()
  }
}
