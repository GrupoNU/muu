package expo.modules.muupush

import android.content.Context
import android.util.Log
import expo.modules.muupush.core.Subscription
import expo.modules.muupush.core.Verdict
import java.io.File

/**
 * The one way in for what Google hands over. Everything here works without the app: no
 * JavaScript, no database and no network (docs/specs/L2-mobile-store.md §12.2).
 */
object Arrivals {
  /** `isVisible`: it was sent to be shown. Then something is always shown. */
  @Synchronized
  fun take(context: Context, version: String?, sealed: String?, isVisible: Boolean) {
    val push = Push.of(context)
    val verdict = try {
      if (isErasing(context)) Verdict.Neutral else push.incoming.read(version, sealed, isVisible)
    } catch (error: Exception) {
      // Without the reason's own words: they may name something.
      Log.w("MuuPush", "Something arrived that could not be read (${error.javaClass.simpleName})")
      Verdict.Neutral
    }
    if (verdict is Verdict.Neutral && !isVisible) return
    show(context, push, verdict)
    remember(context, push, verdict)
    if (push.settings.getLong("renewAt", Long.MAX_VALUE) < System.currentTimeMillis()) LaterJob.schedule(context)
  }

  /** An order to erase that EraseFirst could not finish: whose mail this is, nobody has to see here. */
  private fun isErasing(context: Context): Boolean = File(context.noBackupFilesDir, "mail/.erase").list()?.isNotEmpty() == true

  private fun show(context: Context, push: Push, verdict: Verdict) {
    when (verdict) {
      is Verdict.Nothing -> Unit
      is Verdict.Neutral -> push.notices.neutral()
      is Verdict.Mail -> Place(verdict.of.signIn, verdict.account).let { place ->
        // One that says nothing of any mail, and was sent to be shown all the same.
        if (verdict.notice.emails.isEmpty() && verdict.notice.omitted == 0) push.notices.neutral() else push.notices.mail(place, verdict.notice)
      }
      is Verdict.Picture -> push.notices.keepOnly(Place(verdict.of.signIn, verdict.account), verdict.picture)
      is Verdict.SendFailed -> push.notices.sendFailed(Place(verdict.of.signIn, verdict.account))
      is Verdict.DeviceAdded -> push.notices.deviceAdded(Place(verdict.of.signIn, verdict.account))
      is Verdict.Revoked -> {
        // What is on the screen of it is not to be read any more. If there was nothing to close, the app shows it again.
        push.notices.erase(verdict.of.signIn, emptyList())
        push.notices.revoked(verdict.of.accounts.firstOrNull()?.address)
      }
      // Nobody asked to see it. The app is open, or was a moment ago: it only asks for one then.
      is Verdict.Verify -> Unit
    }
  }

  /** After showing it. Closed between the two, it would be shown again in its own place. */
  private fun remember(context: Context, push: Push, verdict: Verdict) {
    fun change(of: Subscription, change: (Subscription) -> Subscription) = try {
      push.subscriptions.change(of.id, change)
    } catch (_: Exception) {
      // There is no room. Somebody could send it again, and it would be shown in its own place.
      null
    }
    when (verdict) {
      is Verdict.Mail -> verdict.notice.seq?.let { seq -> change(verdict.of) { it.with(seen = it.seen.with(seq)) } }
      is Verdict.SendFailed -> verdict.seq?.let { seq -> change(verdict.of) { it.with(seen = it.seen.with(seq)) } }
      is Verdict.DeviceAdded -> verdict.seq?.let { seq -> change(verdict.of) { it.with(seen = it.seen.with(seq)) } }
      is Verdict.Picture -> change(verdict.of) { it.with(seen = it.seen.with(verdict.picture)) }
      is Verdict.Verify -> {
        change(verdict.of) { it.with(code = verdict.code) }
        MuuPushModule.tell("onVerification", mapOf("id" to verdict.of.id))
      }
      is Verdict.Revoked -> {
        change(verdict.of) { one -> one.with(isRevoked = true, seen = verdict.seq?.let(one.seen::with) ?: one.seen) }
        ActService.start(context)
      }
      is Verdict.Nothing, is Verdict.Neutral -> Unit
    }
  }
}
