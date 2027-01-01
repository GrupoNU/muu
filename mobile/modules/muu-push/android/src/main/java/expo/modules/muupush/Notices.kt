package expo.modules.muupush

import android.annotation.SuppressLint
import android.app.ActivityManager
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationChannelGroup
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Bundle
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.app.RemoteInput
import expo.modules.muupush.core.AccountInfo
import expo.modules.muupush.core.Act
import expo.modules.muupush.core.Base64Url
import expo.modules.muupush.core.Instant
import expo.modules.muupush.core.MailItem
import expo.modules.muupush.core.Notice
import expo.modules.muupush.core.Picture
import java.security.MessageDigest
import org.json.JSONArray

private const val EMAILS = "muu.emails"
private const val MORE = "muu.more"
private const val RETURNED = "muu.returned"
/** Of what is not of an account that is known. */
private const val GENERAL = "general"
private const val MOST_TOGETHER = 20
private const val MOST_LINES = 6
internal const val REPLY = "muu.reply"

/** The account of a notice, by the sign-in it came through. */
class Place(val signIn: String, val info: AccountInfo) {
  /** What everything of it is called on the screen. */
  val group = "$signIn/${info.id}/"

  /**
   * And its channels, where the person chose their sound: the same after entering again. Not
   * the address itself, that the system would keep in its lists after the account left.
   */
  val channel: String = Base64Url.encode(MessageDigest.getInstance("SHA-256").digest("${info.server}\n${info.address.lowercase()}".toByteArray())).take(22)
}

/** One conversation on the screen: those of its mails that were told and still count. */
private class Shown(val emails: List<MailItem>, val isReturned: Boolean)

/**
 * What is on the screen, and nothing else is remembered of it: what each notice has inside is
 * read back from the system. So there is no list of senders and subjects on the disk.
 *
 * One notice for each conversation, together by account. With the phone locked and what is
 * private hidden, the system shows [counted] in their place, that only has a number.
 */
@SuppressLint("MissingPermission") // Without it nothing is shown, and that is what the person said.
class Notices(private val context: Context) {
  private val manager = NotificationManagerCompat.from(context)
  private val system = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager

  // ---------------------------------------------------------------------------
  // what arrives
  // ---------------------------------------------------------------------------

  @Synchronized
  fun mail(place: Place, notice: Notice.Mail) {
    val shown = shownOf(place)
    val fresh = notice.emails.filterNot { it.isRedacted }.groupBy { it.threadId }
    var isQuiet = isOnScreen()
    for ((thread, emails) in fresh) {
      val before = shown[thread]
      val now = Shown(
        ((before?.emails.orEmpty()).filter { old -> emails.none { it.id == old.id } } + emails).sortedBy { Instant.millis(it.receivedAt) ?: 0 }.takeLast(MOST_TOGETHER),
        notice.isReturned,
      )
      shown[thread] = now
      post(place, thread, now, isQuiet)
      // What arrives together sounds once.
      isQuiet = true
    }
    val unnamed = notice.emails.count { it.isRedacted } + notice.omitted
    // Asked once: what is posted here is there at the next question.
    val more = moreOf(place) + unnamed
    if (unnamed > 0) count(place, more, shown.isNotEmpty(), isQuiet)
    gather(place, shown, more, notice.count)
  }

  /** What was read, moved or thrown away somewhere else goes from here. Nothing sounds. */
  @Synchronized
  fun keepOnly(place: Place, picture: Picture) {
    val shown = shownOf(place)
    val live = picture.live
    if (live == null) {
      gather(place, shown, moreOf(place), picture.count)
      return
    }
    for ((thread, one) in shown.toList()) {
      // What came back is told also when it is read: that is not in the picture.
      if (one.isReturned) continue
      replace(place, thread, one, one.emails.filter { it.id in live }, shown)
    }
    val named = shown.values.flatMap { it.emails }.count { it.id in live }
    val more = minOf(moreOf(place), live.size - named)
    if (more <= 0) cancel(place.group + MORE_TAG) else if (more < moreOf(place)) count(place, more, shown.isNotEmpty(), true)
    gather(place, shown, maxOf(more, 0), picture.count)
  }

  /** The person saw these in the app, or did something with them there. */
  @Synchronized
  fun seen(place: Place, ids: Set<String>) {
    val shown = shownOf(place)
    for ((thread, one) in shown.toList()) replace(place, thread, one, one.emails.filterNot { it.id in ids }, shown)
    gather(place, shown, moreOf(place), null)
  }

  private fun replace(place: Place, thread: String, before: Shown, left: List<MailItem>, shown: MutableMap<String, Shown>) {
    if (left.size == before.emails.size) return
    if (left.isEmpty()) {
      shown.remove(thread)
      cancel(place.group + THREAD + thread)
    } else {
      shown[thread] = Shown(left, before.isReturned)
      post(place, thread, shown.getValue(thread), true)
    }
  }

  fun neutral() {
    val builder = NotificationCompat.Builder(context, general())
      .setContentTitle(text(R.string.muu_push_new))
      .setContentIntent(opening(null, null, null))
      .setOnlyAlertOnce(true)
      .setCategory(NotificationCompat.CATEGORY_EMAIL)
    notify("neutral", builder)
  }

  fun sendFailed(place: Place) = about(place, "failed", text(R.string.muu_push_send_failed), place.info.address)

  fun deviceAdded(place: Place) = about(place, "device", text(R.string.muu_push_device_added), context.getString(R.string.muu_push_device_added_body, place.info.address))

  fun revoked(address: String?) {
    val builder = NotificationCompat.Builder(context, general())
      .setContentTitle(text(R.string.muu_push_revoked))
      .setContentText(address ?: text(R.string.muu_push_revoked_body))
      .setContentIntent(opening(null, null, null))
      .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
    notify(REVOKED, builder)
  }

  fun notRevoked() = cancel(REVOKED)

  /** An answer that did not leave and is a draft, that this opens. Null: there is no reason to say it any more. */
  @Synchronized
  fun kept(place: Place, draft: String, why: Int?) {
    if (why == null) cancel("${place.group}draft/$draft") else about(place, "draft/$draft", text(R.string.muu_push_kept), text(why), draft)
  }

  private fun about(place: Place, what: String, title: String, body: String, draft: String? = null) {
    channels(place)
    val builder = NotificationCompat.Builder(context, ABOUT + place.channel)
      .setContentTitle(title)
      .setContentText(body)
      .setStyle(NotificationCompat.BigTextStyle().bigText(body))
      .setContentIntent(opening(place, null, what, draft))
      // Each one by itself. Android gathers those that say no group, and a tap on its pile opens
      // the app and nothing else, and takes all of them off the screen.
      .setGroup(place.group + what)
      .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
      .setPublicVersion(NotificationCompat.Builder(context, ABOUT + place.channel).setSmallIcon(R.drawable.muu_push_small).setContentTitle(title).build())
    notify(place.group + what, builder)
  }

  // ---------------------------------------------------------------------------
  // one conversation, and all of them together
  // ---------------------------------------------------------------------------

  private fun post(place: Place, thread: String, shown: Shown, isQuiet: Boolean, note: String? = null) {
    channels(place)
    val last = shown.emails.last()
    val names = shown.emails.mapNotNull { it.from?.ifEmpty { null } }.distinct()
    val subject = last.subject?.ifEmpty { null } ?: text(R.string.muu_push_no_subject)
    val title = names.joinToString(", ").ifEmpty { text(R.string.muu_push_new) }
    val builder = NotificationCompat.Builder(context, MAIL + place.channel)
      .setContentTitle(if (shown.emails.size > 1) "$title  ${shown.emails.size}" else title)
      .setContentText(subject)
      .setSubText(if (shown.isReturned) "${text(R.string.muu_push_returned)} · ${place.info.address}" else place.info.address)
      .setCategory(NotificationCompat.CATEGORY_EMAIL)
      .setGroup(place.group)
      .setGroupAlertBehavior(NotificationCompat.GROUP_ALERT_CHILDREN)
      .setNumber(shown.emails.size)
      .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
      .setPublicVersion(counted(place, shown.emails.size))
      .setContentIntent(opening(place, last.id, thread))
      .setDeleteIntent(gone(place, thread))
      .addExtras(Bundle().apply {
        putString(EMAILS, JSONArray(shown.emails.map(MailItem::toJson)).toString())
        putBoolean(RETURNED, shown.isReturned)
      })
    Instant.millis(last.receivedAt)?.let { builder.setWhen(it).setShowWhen(true) }
    if (note != null) builder.setContentText(note)
    if (shown.emails.size > 1) {
      builder.setStyle(shown.emails.takeLast(MOST_LINES).reversed().fold(NotificationCompat.InboxStyle()) { style, one -> style.addLine("${one.from.orEmpty()}  ${one.subject.orEmpty()}") })
    } else {
      builder.setStyle(NotificationCompat.BigTextStyle().bigText(note ?: subject))
    }
    for (action in actions(place, thread, shown)) builder.addAction(action)
    notify(place.group + THREAD + thread, builder, isQuiet)
  }

  /** Those that the server says nothing of, or that did not fit. */
  private fun count(place: Place, more: Int, isBesides: Boolean, isQuiet: Boolean) {
    channels(place)
    val words = if (isBesides) R.plurals.muu_push_more else R.plurals.muu_push_new_count
    val builder = NotificationCompat.Builder(context, MAIL + place.channel)
      .setContentTitle(context.resources.getQuantityString(words, more, more))
      .setSubText(place.info.address)
      .setCategory(NotificationCompat.CATEGORY_EMAIL)
      .setGroup(place.group)
      .setGroupAlertBehavior(NotificationCompat.GROUP_ALERT_CHILDREN)
      .setNumber(more)
      .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
      .setPublicVersion(counted(place, more))
      .setContentIntent(opening(place, null, MORE_TAG))
      .setDeleteIntent(gone(place, null))
      .addExtras(Bundle().apply { putInt(MORE, more) })
    notify(place.group + MORE_TAG, builder, isQuiet)
  }

  private fun counted(place: Place, count: Int): Notification = NotificationCompat.Builder(context, MAIL + place.channel)
    .setSmallIcon(R.drawable.muu_push_small)
    .setContentTitle(context.resources.getQuantityString(R.plurals.muu_push_new_count, count, count))
    .setCategory(NotificationCompat.CATEGORY_EMAIL)
    .build()

  /** The line that holds an account together. Android makes no sound for it. */
  private fun gather(place: Place, shown: Map<String, Shown>, more: Int, unread: Int?) {
    val total = shown.values.sumOf { it.emails.size } + more
    if (total == 0) {
      cancel(place.group)
      return
    }
    val lines = shown.values.flatMap { it.emails }.sortedByDescending { Instant.millis(it.receivedAt) ?: 0 }.take(MOST_LINES)
    val title = context.resources.getQuantityString(R.plurals.muu_push_new_count, total, total)
    val builder = NotificationCompat.Builder(context, MAIL + place.channel)
      .setContentTitle(title)
      .setStyle(lines.fold(NotificationCompat.InboxStyle().setBigContentTitle(title).setSummaryText(place.info.address)) { style, one -> style.addLine("${one.from.orEmpty()}  ${one.subject.orEmpty()}") })
      .setCategory(NotificationCompat.CATEGORY_EMAIL)
      .setGroup(place.group)
      .setGroupSummary(true)
      .setGroupAlertBehavior(NotificationCompat.GROUP_ALERT_CHILDREN)
      // Where the phone draws a number on the icon, the one of the account: what is not read.
      .setNumber(unread ?: total)
      .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
      .setPublicVersion(counted(place, total))
      .setContentIntent(opening(place, null, "all"))
    notify(place.group, builder, true)
  }

  /** One of them went by itself: a tap, or a finger. The line of the account does not stay alone. */
  @Synchronized
  fun left(place: Place, thread: String?) {
    val shown = shownOf(place)
    if (thread != null) {
      shown.remove(thread)
      cancel(place.group + THREAD + thread)
    }
    gather(place, shown, if (thread == null) 0 else moreOf(place), null)
  }

  // ---------------------------------------------------------------------------
  // what is done from here
  // ---------------------------------------------------------------------------

  /** What it says while the app does what was asked for, and if it could not. Empty: as it was. Null: it is done, and goes. */
  @Synchronized
  fun acted(place: Place, thread: String, emails: List<MailItem>, note: String?) {
    val shown = shownOf(place)
    if (note == null) {
      shown.remove(thread)
      cancel(place.group + THREAD + thread)
    } else {
      val now = shown[thread] ?: Shown(emails, false)
      shown[thread] = now
      // Posted again it stops waiting for what was typed.
      post(place, thread, now, true, note.ifEmpty { null })
    }
    gather(place, shown, moreOf(place), null)
  }

  private fun actions(place: Place, thread: String, shown: Shown): List<NotificationCompat.Action> = buildList {
    if (place.info.canWrite) add(action(place, thread, shown, Act.REPLY, R.string.muu_push_reply))
    if (Push.of(context).settings.getString("removal", Act.ARCHIVE) == Act.DELETE) add(action(place, thread, shown, Act.DELETE, R.string.muu_push_delete))
    else add(action(place, thread, shown, Act.ARCHIVE, R.string.muu_push_archive))
    add(action(place, thread, shown, Act.READ, R.string.muu_push_read))
  }

  /**
   * All of them write, so all of them are for who can unlock the phone. From Android 12 the
   * system asks. Before, it asks for whatever opens an activity, and for text on a locked
   * phone; and [Acting] looks again.
   */
  private fun action(place: Place, thread: String, shown: Shown, verb: String, title: Int): NotificationCompat.Action {
    val isReply = verb == Act.REPLY
    val isActivity = !isReply && Build.VERSION.SDK_INT < Build.VERSION_CODES.S
    val intent = Intent(context, if (isActivity) ActActivity::class.java else ActReceiver::class.java)
      .setAction(ActReceiver.ACT)
      .setData(Uri.fromParts("muu", "${place.group}$thread/$verb", null))
      .putExtra("verb", verb)
      .putExtra("signIn", place.signIn)
      .putExtra("account", place.info.id)
      .putExtra("thread", thread)
      .putExtra("emails", JSONArray(shown.emails.map(MailItem::toJson)).toString())
    // The system writes what was typed in it, so that one can be written on. It names who takes it.
    val changes = if (!isReply) PendingIntent.FLAG_IMMUTABLE else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) PendingIntent.FLAG_MUTABLE else 0
    val flags = PendingIntent.FLAG_UPDATE_CURRENT or changes
    val pending = if (isActivity) PendingIntent.getActivity(context, 0, intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK), flags) else PendingIntent.getBroadcast(context, 0, intent, flags)
    return NotificationCompat.Action.Builder(0, text(title), pending)
      .setAuthenticationRequired(true)
      .setShowsUserInterface(false)
      .setSemanticAction(
        when (verb) {
          Act.REPLY -> NotificationCompat.Action.SEMANTIC_ACTION_REPLY
          Act.ARCHIVE -> NotificationCompat.Action.SEMANTIC_ACTION_ARCHIVE
          Act.DELETE -> NotificationCompat.Action.SEMANTIC_ACTION_DELETE
          else -> NotificationCompat.Action.SEMANTIC_ACTION_MARK_AS_READ
        }
      )
      .apply { if (isReply) addRemoteInput(RemoteInput.Builder(REPLY).setLabel(text(title)).build()).setAllowGeneratedReplies(false) }
      .build()
  }

  private fun opening(place: Place?, email: String?, name: String?, draft: String? = null): PendingIntent {
    val intent = Intent(context, OpenActivity::class.java)
      .setData(Uri.fromParts("muu", "open/${place?.group.orEmpty()}${name.orEmpty()}", null))
      .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
      .putExtra("signIn", place?.signIn)
      .putExtra("account", place?.info?.id)
      .putExtra("email", email)
      .putExtra("thread", name)
      .putExtra("draft", draft)
    return PendingIntent.getActivity(context, 0, intent, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
  }

  private fun gone(place: Place, thread: String?): PendingIntent {
    val intent = Intent(context, ActReceiver::class.java)
      .setAction(ActReceiver.GONE)
      .setData(Uri.fromParts("muu", "gone/${place.group}${thread.orEmpty()}", null))
      .putExtra("signIn", place.signIn)
      .putExtra("account", place.info.id)
      .putExtra("thread", thread)
    return PendingIntent.getBroadcast(context, 0, intent, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
  }

  // ---------------------------------------------------------------------------
  // the system
  // ---------------------------------------------------------------------------

  private fun shownOf(place: Place): MutableMap<String, Shown> {
    val start = place.group + THREAD
    val out = linkedMapOf<String, Shown>()
    for (one in active()) {
      if (one.tag?.startsWith(start) != true) continue
      val extras = one.notification.extras
      val emails = try {
        JSONArray(extras.getString(EMAILS) ?: continue)
      } catch (_: org.json.JSONException) {
        continue
      }
      out[one.tag.removePrefix(start)] = Shown((0 until emails.length()).mapNotNull { MailItem.fromJson(emails.getJSONObject(it)) }, extras.getBoolean(RETURNED))
    }
    return out
  }

  private fun moreOf(place: Place): Int = active().find { it.tag == place.group + MORE_TAG }?.notification?.extras?.getInt(MORE) ?: 0

  private fun active() = try {
    system.activeNotifications.toList()
  } catch (_: RuntimeException) {
    // The system has them, and may not answer. Then each one starts from nothing.
    emptyList()
  }

  private fun notify(tag: String, builder: NotificationCompat.Builder, isQuiet: Boolean = isOnScreen()) {
    builder.setSmallIcon(R.drawable.muu_push_small).setAutoCancel(true)
    if (isQuiet) builder.setSilent(true)
    try {
      manager.notify(tag, ID, builder.build())
    } catch (_: SecurityException) {
      // The person said no.
    }
  }

  private fun cancel(tag: String) = manager.cancel(tag, ID)

  /** The mail is on the screen already: it is told, and without a sound. */
  private fun isOnScreen(): Boolean {
    val state = ActivityManager.RunningAppProcessInfo()
    ActivityManager.getMyMemoryState(state)
    return state.importance == ActivityManager.RunningAppProcessInfo.IMPORTANCE_FOREGROUND
  }

  private fun channels(place: Place) {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
    system.createNotificationChannelGroup(NotificationChannelGroup(place.channel, place.info.address))
    system.createNotificationChannels(listOf(
      NotificationChannel(MAIL + place.channel, text(R.string.muu_push_mail), NotificationManager.IMPORTANCE_HIGH).apply { group = place.channel },
      NotificationChannel(ABOUT + place.channel, text(R.string.muu_push_account), NotificationManager.IMPORTANCE_DEFAULT).apply { group = place.channel },
    ))
  }

  private fun general(): String {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      system.createNotificationChannel(NotificationChannel(GENERAL, text(R.string.muu_push_mail), NotificationManager.IMPORTANCE_DEFAULT))
    }
    return GENERAL
  }

  /** For the settings of the system to have them before the first one arrives. */
  fun prepare(places: List<Place>) = places.forEach(::channels)

  /**
   * The channels of these, and of no other account: they have its address in the settings of the
   * phone. With the same account back, the system gives back what the person chose for them. True when no other is left.
   */
  fun keepChannels(places: List<Place>): Boolean {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return true
    val kept = places.map { it.channel }.toSet()
    val others = { system.notificationChannelGroups.map { it.id }.filter { it !in kept } }
    others().forEach(system::deleteNotificationChannelGroup)
    return others().isEmpty()
  }

  /** Everything of a sign-in that is on the screen. */
  @Synchronized
  fun erase(signIn: String) {
    val all = try {
      system.activeNotifications
    } catch (_: RuntimeException) {
      // The system does not say which there are. Then all of them go, and not one stays that should not.
      return manager.cancelAll()
    }
    for (one in all) if (one.tag?.startsWith("$signIn/") == true) manager.cancel(one.tag, one.id)
  }

  fun text(id: Int): String = context.getString(id)

  private companion object {
    const val ID = 1
    const val THREAD = "t/"
    const val MORE_TAG = "more"
    const val REVOKED = "revoked"
    const val MAIL = "mail."
    const val ABOUT = "about."
  }
}
