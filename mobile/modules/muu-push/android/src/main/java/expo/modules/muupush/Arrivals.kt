package expo.modules.muupush

import android.content.Context
import android.util.Log
import expo.modules.muupush.core.Host
import expo.modules.muupush.core.Renewal
import expo.modules.muupush.core.Taking
import expo.modules.muupush.core.Verdict
import java.io.File

/**
 * The one way in for what Google hands over. Everything here works without the app: no
 * JavaScript, no database and no network (docs/specs/L2-mobile-store.md §12.2). What is done
 * with each one is in [Taking].
 */
object Arrivals {
  /** `isVisible`: it was sent to be shown. Then something always is. */
  fun take(context: Context, version: String?, sealed: String?, isVisible: Boolean) {
    val push = Push.of(context)
    // With an account that leaves at this moment, it is before or after, and never in the middle.
    synchronized(push.turn) {
      Taking(push.subscriptions, push.acts, Screen(context, push), System::currentTimeMillis)
        .take(version, sealed, isVisible, isErasing(context), if (push.isUnused(System.currentTimeMillis())) Renewal.NEVER else push.renewAt)
    }
  }

  /** An order to erase that EraseFirst could not finish: whose mail this is, nobody has to see here. */
  private fun isErasing(context: Context): Boolean = File(context.noBackupFilesDir, "mail/.erase").list()?.isNotEmpty() == true
}

private class Screen(private val context: Context, private val push: Push) : Host {
  override fun show(verdict: Verdict) {
    when (verdict) {
      is Verdict.Mail -> Place(verdict.of.signIn, verdict.account).let { place ->
        // One that says nothing of any mail, and was sent to be shown all the same.
        if (verdict.notice.emails.isEmpty() && verdict.notice.omitted == 0) push.notices.neutral() else push.notices.mail(place, verdict.notice)
      }
      is Verdict.Picture -> push.notices.keepOnly(Place(verdict.of.signIn, verdict.account), verdict.picture)
      is Verdict.SendFailed -> push.notices.sendFailed(Place(verdict.of.signIn, verdict.account))
      is Verdict.DeviceAdded -> push.notices.deviceAdded(Place(verdict.of.signIn, verdict.account))
      is Verdict.Revoked -> {
        // What is on the screen of it is not to be read any more. If there was nothing to close, the app shows it again.
        push.notices.erase(verdict.of.signIn)
        push.notices.revoked(verdict.of.accounts.firstOrNull()?.address)
      }
      else -> Unit
    }
  }

  override fun neutral() = push.notices.neutral()
  override fun later() = LaterJob.ensure(context)
  override fun now() = ActService.start(context)
  override fun verified(id: String) = MuuPushModule.tell("onVerification", mapOf("id" to id))

  override fun failed(error: Exception) {
    Log.w("MuuPush", "Something arrived and went wrong (${error.javaClass.simpleName})")
  }
}
