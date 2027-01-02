package expo.modules.muupush

import android.Manifest
import android.content.Context
import android.content.Intent
import android.os.Build
import android.provider.Settings
import androidx.core.app.NotificationManagerCompat
import expo.modules.interfaces.permissions.Permissions
import expo.modules.kotlin.Promise
import expo.modules.kotlin.exception.CodedException
import expo.modules.kotlin.functions.Coroutine
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import expo.modules.muupush.core.AccountInfo
import expo.modules.muupush.core.Act
import expo.modules.muupush.core.Base64Url
import expo.modules.muupush.core.Renewal
import java.lang.ref.WeakReference
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext
import org.json.JSONArray

internal class NoTransportException : CodedException("ERR_NO_TRANSPORT", "Nobody brings notices to this app", null)

internal class TransportException(cause: Throwable) : CodedException("ERR_TRANSPORT", "The phone could not be registered (${cause.javaClass.simpleName})", null)

/**
 * The system keeps on the screen by itself, with what was typed, a notice that goes right after
 * somebody answered from it. It would go on saying that the answer is on its way.
 */
private const val AFTER_TYPING_MS = 1_500L

/**
 * What the app asks of the notices (src/push/native.ts). No private key passes through here, nor
 * anything of a notice but what the person did with it.
 */
class MuuPushModule : Module() {
  private val context: Context
    get() = requireNotNull(appContext.reactContext).applicationContext

  private val push: Push
    get() = Push.of(context)

  override fun definition() = ModuleDefinition {
    Name("MuuPush")
    Events("onToken", "onVerification", "onOpening")

    OnCreate {
      current = WeakReference(this@MuuPushModule)
    }
    OnDestroy {
      push.acts.leave(this@MuuPushModule)
      if (current?.get() === this@MuuPushModule) current = null
    }

    // -------------------------------------------------------------------------
    // the phone
    // -------------------------------------------------------------------------

    /** `none`: this app was built without. `play-services`: the phone does not have what brings them. */
    Function("obstacle") {
      val transport = transport
      if (transport == null) "none" else transport.obstacle(context)
    }
    AsyncFunction("token") { promise: Promise ->
      val transport = transport ?: throw NoTransportException()
      transport.token(context) { said -> said.fold({ promise.resolve(it) }, { promise.reject(TransportException(it)) }) }
    }
    AsyncFunction("forgetToken") { promise: Promise ->
      val transport = transport
      if (transport == null) promise.resolve(null)
      else transport.forget(context) { said -> said.fold({ promise.resolve(null) }, { promise.reject(TransportException(it)) }) }
    }
    Function("isAllowed") {
      NotificationManagerCompat.from(context).areNotificationsEnabled()
    }
    /** Whether the system would ask. Before Android 13 there is nothing to ask. */
    AsyncFunction("ask") { promise: Promise ->
      if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) promise.resolve(null)
      else Permissions.askForPermissionsWithPermissionsManager(appContext.permissions, promise, Manifest.permission.POST_NOTIFICATIONS)
    }
    Function("openSettings") {
      val intent = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, context.packageName)
      else Intent("android.settings.APP_NOTIFICATION_SETTINGS").putExtra("app_package", context.packageName).putExtra("app_uid", context.applicationInfo.uid)
      context.startActivity(intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
    }

    // -------------------------------------------------------------------------
    // the subscriptions
    // -------------------------------------------------------------------------

    AsyncFunction("subscriptions").Coroutine { ->
      onDisk { push.subscriptions.run { tidy(); all() }.map { mapOf("id" to it.id, "signIn" to it.signIn, "code" to it.code, "isRevoked" to it.isRevoked, "isBehind" to it.isBehind(System.currentTimeMillis())) } }
    }
    AsyncFunction("create").Coroutine { signIn: String, accounts: String ->
      onDisk {
        val made = push.subscriptions.create(signIn, AccountInfo.list(JSONArray(accounts)))
        mapOf("id" to made.id, "p256dh" to Base64Url.encode(made.keys.public), "auth" to Base64Url.encode(made.keys.auth))
      }
    }
    /** The server took its proof: from here no other is kept. */
    AsyncFunction("proved").Coroutine { id: String ->
      onDisk { push.subscriptions.prove(id) }
    }
    /** What is known now of the accounts of a sign-in, for what its notices say and offer. */
    AsyncFunction("describe").Coroutine { signIn: String, accounts: String ->
      inTurn {
        val list = AccountInfo.list(JSONArray(accounts))
        for (one in push.subscriptions.all()) if (one.signIn == signIn) push.subscriptions.change(one.id) { it.with(accounts = list) }
        // Of those that something can arrive for, and it may not be any more.
        push.notices.prepare(places())
        push.notices.keepChannels(places())
      }
    }
    /** The app asked the server, and the session is good. */
    AsyncFunction("notRevoked").Coroutine { signIn: String ->
      onDisk {
        for (one in push.subscriptions.all()) if (one.signIn == signIn && one.isRevoked) push.subscriptions.change(one.id) { it.with(isRevoked = false) }
        // What was said on the screen was not true.
        push.notices.notRevoked()
      }
    }
    AsyncFunction("erase").Coroutine { id: String ->
      onDisk { push.subscriptions.erase(id) }
    }
    /** Off the screen, with nothing else touched. */
    AsyncFunction("clear").Coroutine { signIn: String ->
      inTurn {
        push.notices.erase(signIn)
        push.notices.keepChannels(places())
        settleRenewal()
      }
    }
    /** Everything of a sign-in: its keys, what is on the screen, its channels, and what was done and not taken yet. True when nothing is left. */
    AsyncFunction("eraseSignIn").Coroutine { signIn: String ->
      inTurn {
        // The keys first: from then on nothing that arrives can be read. And each one, whatever became of the one before.
        listOf(
          { push.subscriptions.eraseOf(signIn) },
          { push.notices.erase(signIn).let { true } },
          { push.acts.eraseOf(signIn) },
          { push.notices.keepChannels(places()) },
          { settleRenewal().let { true } },
        ).map { step ->
          try {
            step()
          } catch (_: Exception) {
            false
          }
        }.all { it }
      }
    }
    Function("configure") { removal: String, renewAt: Double ->
      push.settings.edit().putString("removal", removal).apply()
      push.renewAt = Renewal.dayOf(renewAt)
      RenewJob.keep(context, push.renewAt)
    }

    /** Somebody has the app in front of them. */
    Function("used") {
      push.usedAt = System.currentTimeMillis()
    }
    /** Nobody used this phone for so long that its sessions are left to end. */
    Function("isUnused") {
      push.isUnused(System.currentTimeMillis())
    }

    // -------------------------------------------------------------------------
    // what is done from a notice, and with it
    // -------------------------------------------------------------------------

    AsyncFunction("acts").Coroutine { ->
      onDisk { push.acts.take(this@MuuPushModule).map { it.toJson().toString() } }
    }
    AsyncFunction("actDone").Coroutine { id: String ->
      onDisk { push.acts.done(id) }
    }
    /**
     * How an answer goes. `waiting` is said on the notice it was written on. `late`, `check` and
     * `failed`: it is a draft, and a notice of its own opens it. `sent` and `over`: there is
     * nothing more to say of it. And of anything else, `failed`.
     */
    AsyncFunction("say").Coroutine { act: String, how: String ->
      val one = requireNotNull(Act.read(act.toByteArray()))
      if (one.verb == Act.REPLY) delay((one.at + AFTER_TYPING_MS - System.currentTimeMillis()).coerceIn(0, AFTER_TYPING_MS))
      inTurn {
        val place = Acting.placeOf(push, one.signIn, one.account) ?: return@inTurn
        val thread = one.emails.lastOrNull()?.threadId ?: return@inTurn
        if (one.verb != Act.REPLY) return@inTurn push.notices.acted(place, thread, one.emails, push.notices.text(R.string.muu_push_act_failed))
        if (how == "waiting") return@inTurn push.notices.acted(place, thread, one.emails, push.notices.text(R.string.muu_push_waiting))
        // Only what was answered: more may have arrived in that conversation since.
        push.notices.seen(place, one.emails.map { it.id }.toSet())
        push.notices.kept(place, one.id, when (how) {
          "sent", "over" -> null
          "late" -> R.string.muu_push_kept_late
          "check" -> R.string.muu_push_kept_check
          else -> R.string.muu_push_kept_failed
        })
      }
    }
    /** There is something that its server does not have, and the phone is asked for a moment when there is a connection. */
    Function("setWaiting") { isWaiting: Boolean ->
      Engine.isWaiting = isWaiting
      if (isWaiting) LaterJob.schedule(context)
    }
    /** What a tap on a notice asks to open, once. */
    Function("opening") {
      OpenActivity.take()
    }
    AsyncFunction("seen").Coroutine { signIn: String, account: String, ids: List<String> ->
      inTurn { Acting.placeOf(push, signIn, account)?.let { push.notices.seen(it, ids.toSet()) } }
    }
  }

  /** With the last subscription, what comes back for them goes too. The app may be closed before it says so. */
  private fun settleRenewal() {
    push.renewAt = Renewal.dayLeft(push.renewAt, push.subscriptions.all().isNotEmpty())
    RenewJob.keep(context, push.renewAt)
  }

  /** Those that something can arrive for. */
  private fun places(): List<Place> = push.subscriptions.all().flatMap { one -> one.accounts.map { Place(one.signIn, it) } }

  /** [Push.turn]: nothing arrives, nor is touched, in the middle. */
  private suspend fun <T> inTurn(work: () -> T): T = onDisk { synchronized(push.turn, work) }

  private suspend fun <T> onDisk(work: () -> T): T = withContext(Dispatchers.IO) { work() }

  companion object {
    private var current: WeakReference<MuuPushModule>? = null

    /** Nobody hears it when the app is not running: what counts is on the disk, and this only says to look. */
    fun tell(event: String, about: Map<String, String?>) {
      try {
        current?.get()?.sendEvent(event, about)
      } catch (_: Exception) {
        // It is closing.
      }
    }
  }
}
