package expo.modules.muupush

import android.app.Activity
import android.app.KeyguardManager
import android.app.Service
import android.app.job.JobInfo
import android.app.job.JobParameters
import android.app.job.JobScheduler
import android.app.job.JobService
import android.content.BroadcastReceiver
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.os.Bundle
import android.os.IBinder
import android.os.PowerManager
import android.util.Log
import androidx.core.app.RemoteInput
import com.facebook.react.ReactApplication
import com.facebook.react.ReactInstanceEventListener
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.ReactContext
import com.facebook.react.bridge.UiThreadUtil
import com.facebook.react.jstasks.HeadlessJsTaskConfig
import com.facebook.react.jstasks.HeadlessJsTaskContext
import com.facebook.react.jstasks.HeadlessJsTaskEventListener
import expo.modules.muupush.core.Act
import expo.modules.muupush.core.Base64Url
import expo.modules.muupush.core.MailItem
import expo.modules.muupush.core.Renewal
import java.security.MessageDigest
import org.json.JSONArray

/** From a tap on a notice to the box, and to the app that takes from it. */
internal object Acting {
  fun take(context: Context, intent: Intent) = try {
    act(context, intent)
  } catch (error: Exception) {
    Log.w("MuuPush", "A tap on a notice failed (${error.javaClass.simpleName})")
    Unit
  }

  private fun act(context: Context, intent: Intent) {
    val push = Push.of(context)
    val verb = intent.getStringExtra("verb") ?: return
    val thread = intent.getStringExtra("thread") ?: return
    val list = JSONArray(intent.getStringExtra("emails") ?: return)
    val emails = (0 until list.length()).mapNotNull { MailItem.fromJson(list.getJSONObject(it)) }
    if (emails.isEmpty()) return
    val text = if (verb == Act.REPLY) RemoteInput.getResultsFromIntent(intent)?.getCharSequence(REPLY)?.toString()?.trim() else null
    /** Of an account that left meanwhile, nothing is put back on the screen. */
    fun say(note: String?) = synchronized(push.turn) { placeOf(push, intent)?.let { push.notices.acted(it, thread, emails, note) } ?: Unit }
    if (verb == Act.REPLY && text.isNullOrEmpty()) return say("")
    // The system asked already. If one did not, nothing is written by who only has the phone in their hand.
    if (staysLocked(context)) return say(push.notices.text(R.string.muu_push_locked))
    push.usedAt = System.currentTimeMillis()
    try {
      synchronized(push.turn) {
        val place = placeOf(push, intent) ?: return
        // The same tap has the same name, and what is typed is each time another thing.
        val id = if (text != null) push.newName() else nameOf(verb, place, emails)
        push.acts.add(Act(id, verb, place.signIn, place.info.id, emails, text, System.currentTimeMillis()))
      }
    } catch (error: Exception) {
      Log.w("MuuPush", "What was done could not be written down (${error.javaClass.simpleName})")
      return say(push.notices.text(if (text != null) R.string.muu_push_reply_failed else R.string.muu_push_act_failed))
    }
    // Only now, that it is on the disk.
    say(if (text != null) push.notices.text(R.string.muu_push_sending) else null)
    ActService.start(context)
  }

  /** Right after the person unlocks it, the system goes on saying for a moment that it is locked. */
  private fun staysLocked(context: Context): Boolean {
    val keyguard = context.getSystemService(Context.KEYGUARD_SERVICE) as KeyguardManager
    for (times in 0 until 30) {
      if (!keyguard.isDeviceLocked) return false
      Thread.sleep(100)
    }
    return true
  }

  /** The notice of a conversation, or that of the account, went by itself. */
  fun left(push: Push, signIn: String?, account: String?, thread: String?) = synchronized(push.turn) {
    placeOf(push, signIn, account)?.let { push.notices.left(it, thread) }
  }

  private fun placeOf(push: Push, intent: Intent): Place? = placeOf(push, intent.getStringExtra("signIn"), intent.getStringExtra("account"))

  /** Undefined for one that left: its notices do nothing any more. */
  fun placeOf(push: Push, signIn: String?, account: String?): Place? = try {
    push.subscriptions.all().filter { it.signIn == signIn }.firstNotNullOfOrNull { it.account(account.orEmpty()) }?.let { Place(signIn.orEmpty(), it) }
  } catch (_: Exception) {
    null
  }

  private fun nameOf(verb: String, place: Place, emails: List<MailItem>): String =
    Base64Url.encode(MessageDigest.getInstance("SHA-256").digest((listOf(verb, place.group) + emails.map { it.id }).joinToString("\n").toByteArray())).take(32)
}

/** Only the system calls it, with what a notice of ours holds. */
class ActReceiver : BroadcastReceiver() {
  override fun onReceive(context: Context, intent: Intent) {
    val waiting = goAsync()
    // The Keystore may take its time, and this is the thread of the screen.
    Thread {
      try {
        when (intent.action) {
          ACT -> Acting.take(context, intent)
          GONE -> Acting.left(Push.of(context), intent.getStringExtra("signIn"), intent.getStringExtra("account"), intent.getStringExtra("thread"))
        }
      } catch (error: Exception) {
        Log.w("MuuPush", "A tap on a notice failed (${error.javaClass.simpleName})")
      } finally {
        waiting.finish()
      }
    }.start()
  }

  companion object {
    const val ACT = "expo.modules.muupush.ACT"
    const val GONE = "expo.modules.muupush.GONE"
  }
}

/** Before Android 12, what makes the system ask to unlock the phone. It shows nothing. */
class ActActivity : Activity() {
  override fun onCreate(state: Bundle?) {
    super.onCreate(state)
    val (context, asked) = applicationContext to intent
    Thread { Acting.take(context, asked) }.start()
    finish()
  }
}

/**
 * A tap on a notice, on its way to the app. The app is opened as from its icon, and what it
 * has to show waits here, in the memory of the process: in the intent, any other app could
 * write one.
 */
class OpenActivity : Activity() {
  override fun onCreate(state: Bundle?) {
    super.onCreate(state)
    val (signIn, account, email, thread) = listOf("signIn", "account", "email", "thread").map(intent::getStringExtra)
    if (signIn != null && account != null) {
      waiting = mapOf("signIn" to signIn, "account" to account, "email" to email, "draft" to intent.getStringExtra("draft"))
      val context = applicationContext
      Thread { Acting.left(Push.of(context), signIn, account, if (email == null) null else thread) }.start()
    }
    packageManager.getLaunchIntentForPackage(packageName)?.let(::startActivity)
    MuuPushModule.tell("onOpening", emptyMap())
    finish()
  }

  companion object {
    @Volatile
    private var waiting: Map<String, String?>? = null

    /** Once: the app shows it, and going back does not bring it again. */
    @Synchronized
    fun take(): Map<String, String?>? = waiting.also { waiting = null }
  }
}

/**
 * Runs the task "MuuPush" of the app (src/push/task.ts), with or without its screens.
 *
 * **In the one engine that there is.** React Native keeps one for the whole process, the
 * screens use that same one when somebody opens the app meanwhile, and every part of this app
 * is in one process. That is what makes one line of each account, and one renewal of its
 * session at a time, be true also here (docs/specs/L2-mobile-store.md §12.2).
 */
internal object Engine {
  /** The app said that something is left to do when there is a connection. */
  @Volatile
  var isWaiting = false

  fun run(context: Context, seconds: Int, onEnd: () -> Unit) {
    UiThreadUtil.runOnUiThread {
      val host = (context.applicationContext as? ReactApplication)?.reactHost
      if (host == null) {
        onEnd()
        return@runOnUiThread
      }
      val now = host.currentReactContext
      if (now != null) start(now, seconds, onEnd)
      else {
        host.addReactInstanceEventListener(object : ReactInstanceEventListener {
          override fun onReactContextInitialized(context: ReactContext) {
            host.removeReactInstanceEventListener(this)
            start(context, seconds, onEnd)
          }
        })
        host.start()
      }
    }
  }

  private fun start(context: ReactContext, seconds: Int, onEnd: () -> Unit) {
    val tasks = HeadlessJsTaskContext.getInstance(context)
    UiThreadUtil.runOnUiThread {
      var id = -1
      tasks.addTaskEventListener(object : HeadlessJsTaskEventListener {
        override fun onHeadlessJsTaskStart(taskId: Int) = Unit

        override fun onHeadlessJsTaskFinish(taskId: Int) {
          if (taskId != id) return
          tasks.removeTaskEventListener(this)
          onEnd()
        }
      })
      id = tasks.startTask(HeadlessJsTaskConfig("MuuPush", Arguments.createMap(), seconds * 1000L, true))
    }
  }
}

private const val SECONDS = 25

/** Keeps the process for as long as the app takes. The system lets it begin because somebody touched a notice, or one arrived. */
class ActService : Service() {
  private var running = 0
  private var awake: PowerManager.WakeLock? = null

  override fun onBind(intent: Intent?): IBinder? = null

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    running += 1
    if (awake == null) {
      awake = (getSystemService(Context.POWER_SERVICE) as PowerManager).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "muu:push").apply { acquire((SECONDS + 15) * 1000L) }
    }
    Engine.run(this, SECONDS) {
      running -= 1
      val push = Push.of(this)
      if (!Engine.isWaiting && push.acts.isEmpty) LaterJob.cancel(this)
      if (running == 0) stopSelf()
    }
    return START_NOT_STICKY
  }

  override fun onDestroy() {
    awake?.let { if (it.isHeld) it.release() }
    awake = null
    super.onDestroy()
  }

  companion object {
    /** With a job behind it, that the system does not forget: this may be closed at any moment. */
    fun start(context: Context) {
      LaterJob.schedule(context)
      try {
        context.startService(Intent(context, ActService::class.java))
      } catch (_: IllegalStateException) {
        // The system does not let it begin now. The job does.
      }
    }
  }
}

/** What is left, when there is a connection. It asks for nothing while there is none, and does not repeat by itself. */
class LaterJob : JobService() {
  override fun onStartJob(params: JobParameters): Boolean {
    Engine.run(this, SECONDS) { jobFinished(params, Engine.isWaiting || !Push.of(this).acts.isEmpty) }
    return true
  }

  override fun onStopJob(params: JobParameters): Boolean = true

  companion object {
    private const val ID = 0x4d757501

    private fun scheduler(context: Context) = context.getSystemService(Context.JOB_SCHEDULER_SERVICE) as JobScheduler

    /** One that waits, or that is running, stays as it is: with another in its place, mail that keeps arriving would put it off for ever. */
    fun ensure(context: Context) {
      if (scheduler(context).getPendingJob(ID) == null) schedule(context)
    }

    fun schedule(context: Context) {
      val job = JobInfo.Builder(ID, ComponentName(context, LaterJob::class.java))
        .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY)
        .setMinimumLatency(60_000)
        .setBackoffCriteria(60_000, JobInfo.BACKOFF_POLICY_EXPONENTIAL)
        .build()
      scheduler(context).schedule(job)
    }

    fun cancel(context: Context) = scheduler(context).cancel(ID)
  }
}

/** To subscribe again it also waits for what the server sends to prove it. */
private const val RENEW_SECONDS = 60

/**
 * Comes back for the subscriptions when nothing arrives and nobody opens the app: they would end at
 * 90 days without a word. It is once a day and stays when the phone is turned off. It looks at a date,
 * and only from that day on runs the app, that is who asks the servers. On a phone that nobody used in
 * 90 days it does nothing.
 */
class RenewJob : JobService() {
  override fun onStartJob(params: JobParameters): Boolean {
    val (push, now) = Push.of(this) to System.currentTimeMillis()
    if (!Renewal.isDue(push.renewAt, now) || push.isUnused(now)) return false
    Engine.run(this, RENEW_SECONDS) { jobFinished(params, false) }
    return true
  }

  /** What was left halfway is found and finished by the next one, tomorrow. */
  override fun onStopJob(params: JobParameters): Boolean = false

  companion object {
    private const val ID = 0x4d757502
    private const val DAY = 86_400_000L

    /** One that is there stays: with another in its place, opening the app each day would put it off for ever. */
    fun keep(context: Context, renewAt: Long) {
      val scheduler = context.getSystemService(Context.JOB_SCHEDULER_SERVICE) as JobScheduler
      if (!Renewal.isKept(renewAt)) return scheduler.cancel(ID)
      if (scheduler.getPendingJob(ID) != null) return
      val job = JobInfo.Builder(ID, ComponentName(context, RenewJob::class.java))
        .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY)
        .setPeriodic(DAY)
        .setPersisted(true)
        .build()
      scheduler.schedule(job)
    }
  }
}
