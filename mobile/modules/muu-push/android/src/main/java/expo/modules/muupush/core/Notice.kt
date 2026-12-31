package expo.modules.muupush.core

import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject

private const val MOST_EMAILS = 40
private const val MOST_ID = 255

/** A mail, as a notice tells it. [from] and [subject] are null when the server does not send them. */
class MailItem(
  val id: String,
  val threadId: String,
  val mailboxIds: List<String>,
  val receivedAt: String?,
  val from: String?,
  val subject: String?,
) {
  /** The server says who and what about nobody: only how many (docs/specs/L2-push.md §6.8). */
  val isRedacted: Boolean get() = from == null && subject == null

  fun toJson(): JSONObject = JSONObject()
    .put("id", id)
    .put("threadId", threadId)
    .put("mailboxIds", JSONArray(mailboxIds))
    .putOpt("receivedAt", receivedAt)
    .putOpt("from", from)
    .putOpt("subject", subject)

  companion object {
    fun fromJson(json: JSONObject): MailItem? {
      val id = json.id("id") ?: return null
      val folders = json.optJSONArray("mailboxIds") ?: JSONArray()
      return MailItem(id, json.id("threadId") ?: id, List(folders.length()) { folders.optString(it) }, json.text("receivedAt"), json.text("from"), json.text("subject"))
    }
  }
}

/** How many are not read, and which of those that were told still count. */
class Picture(val account: String, val count: Int?, val at: Long, val live: Set<String>?)

/** What was inside a notice. The account is what the server says, and whoever takes it looks at it. */
sealed class Notice {
  class Verification(val code: String) : Notice()

  class Mail(val account: String, val seq: Long?, val emails: List<MailItem>, val omitted: Int, val count: Int?, val isReturned: Boolean) : Notice()

  class Count(val picture: Picture) : Notice()

  class SendFailed(val account: String, val seq: Long?) : Notice()

  class DeviceAdded(val account: String, val seq: Long?) : Notice()

  /** A hint, and not an order: the app asks its server (§6.5). */
  class SessionRevoked(val seq: Long?) : Notice()

  /** Of a server newer than this app. */
  class Unknown(val account: String?, val seq: Long?) : Notice()

  companion object {
    fun read(plain: ByteArray): Notice {
      val json = try {
        JSONObject(String(plain, Charsets.UTF_8))
      } catch (_: JSONException) {
        return Unknown(null, null)
      }
      val account = json.id("accountId")
      val seq = json.optLong("muu:seq", 0).takeIf { it > 0 }
      return when (json.optString("@type")) {
        "PushVerification" -> json.text("verificationCode")?.let(::Verification)
        "EmailPush" -> account?.let { mail(json, it, seq, false) }
        "EmailCount" -> account?.let { picture(json, it) }?.let(::Count)
        "MuuNotice" -> when (json.optString("kind")) {
          "session.revoked" -> SessionRevoked(seq)
          "mail.returned" -> account?.let { mail(json, it, seq, true) }
          "send.failed" -> account?.let { SendFailed(it, seq) }
          "device.added" -> account?.let { DeviceAdded(it, seq) }
          else -> null
        }
        else -> null
      } ?: Unknown(account, seq)
    }

    private fun mail(json: JSONObject, account: String, seq: Long?, isReturned: Boolean): Notice {
      val list = json.optJSONArray("emails") ?: JSONArray()
      val emails = (0 until minOf(list.length(), MOST_EMAILS)).mapNotNull { email(list.optJSONObject(it)) }
      val omitted = json.optInt("muu:omitted", 0).coerceAtLeast(0)
      return Mail(account, seq, emails, omitted, json.optJSONObject("emailCount")?.countOrNull(), isReturned)
    }

    private fun email(json: JSONObject?): MailItem? {
      val id = json?.id("id") ?: return null
      val folders = json.optJSONObject("mailboxIds")
      val sender = json.optJSONArray("from")?.optJSONObject(0)
      return MailItem(
        id,
        json.id("threadId") ?: id,
        folders?.keys()?.asSequence()?.filter { folders.optBoolean(it) }?.toList().orEmpty(),
        json.text("receivedAt"),
        if (json.isNull("from")) null else Words.sender(sender?.text("name"), sender?.text("email")),
        if (json.has("subject")) Words.line(json.text("subject")) else null,
      )
    }

    private fun picture(json: JSONObject, account: String): Picture? {
      val at = json.text("updated")?.let(Instant::micros) ?: return null
      val live = json.optJSONArray("muu:live")
      // Without the list, or with one that is cut, nobody knows which ones left.
      val whole = live != null && !json.optBoolean("muu:liveTruncated", true)
      return Picture(account, json.countOrNull(), at, if (whole) List(live!!.length()) { live.optString(it) }.toSet() else null)
    }
  }
}

private fun JSONObject.text(name: String): String? = opt(name) as? String

private fun JSONObject.id(name: String): String? = text(name)?.takeIf { it.isNotEmpty() && it.length <= MOST_ID }

private fun JSONObject.countOrNull(): Int? = optInt("count", -1).takeIf { it >= 0 }

/** The dates of JMAP, in UTC. Not with `java.time`: Android 7 does not have it. */
object Instant {
  private val FORM = Regex("""(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d):(\d\d)(?:\.(\d{1,9}))?Z""")

  fun micros(text: String): Long? {
    val parts = FORM.matchEntire(text)?.groupValues ?: return null
    val (year, month, day, hour, minute, second) = parts.drop(1).take(6).map(String::toLong)
    if (month !in 1..12 || day !in 1..31 || hour > 23 || minute > 59 || second > 60) return null
    val micros = parts[7].padEnd(6, '0').take(6).toLong()
    return ((days(year, month, day) * 24 + hour) * 60 + minute) * 60_000_000 + second * 1_000_000 + micros
  }

  fun millis(text: String?): Long? = text?.let(::micros)?.div(1000)

  private operator fun <T> List<T>.component6(): T = this[5]

  /** Days since 1970, by the count of eras of 400 years. */
  private fun days(year: Long, month: Long, day: Long): Long {
    val y = if (month <= 2) year - 1 else year
    val era = Math.floorDiv(y, 400L)
    val ofEra = y - era * 400
    val ofYear = (153 * (month + (if (month > 2) -3 else 9)) + 2) / 5 + day - 1
    return era * 146097 + ofEra * 365 + ofEra / 4 - ofEra / 100 + ofYear - 719468
  }
}
