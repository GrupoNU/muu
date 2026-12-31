package expo.modules.muupush.core

import java.io.IOException
import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject

/** What the person did from a notice, on its way to the line of the app that does everything. */
class Act(
  val id: String,
  val verb: String,
  val signIn: String,
  val account: String,
  val emails: List<MailItem>,
  /** Of an answer. */
  val text: String?,
  val at: Long,
) {
  fun toJson(): JSONObject = JSONObject()
    .put("id", id)
    .put("verb", verb)
    .put("signIn", signIn)
    .put("account", account)
    .put("emails", JSONArray(emails.map(MailItem::toJson)))
    .putOpt("text", text)
    .put("at", at)

  companion object {
    const val ARCHIVE = "archive"
    const val DELETE = "delete"
    const val READ = "read"
    const val REPLY = "reply"

    fun read(bytes: ByteArray): Act? = try {
      val json = JSONObject(String(bytes, Charsets.UTF_8))
      val emails = json.getJSONArray("emails")
      Act(
        json.getString("id"),
        json.getString("verb"),
        json.getString("signIn"),
        json.getString("account"),
        (0 until emails.length()).mapNotNull { MailItem.fromJson(emails.getJSONObject(it)) },
        json.opt("text") as? String,
        json.getLong("at"),
      )
    } catch (_: JSONException) {
      null
    }
  }
}

private const val KEY = "acts"

/**
 * The box between a tap on a notice and the app, that may not be running.
 *
 * An act is on the disk, sealed, before anything says that it was done, and stays until the app
 * says that it is in `own.db`. The app may take one twice if it is closed between the two, and
 * for that each one has a name that is always the same: the app makes with it something that
 * done twice is done once (src/push/acts.ts).
 *
 * Only one engine takes from here. The system can have two for a moment when the app is
 * loaded again, and each one would do it.
 */
class Acts(private val shelf: Shelf, private val seal: Seal) {
  private var owner: Any? = null

  /** False when it is there already: a second tap is not a second act. */
  @Synchronized
  @Throws(IOException::class)
  fun add(act: Act): Boolean {
    if (checked(act.id) in shelf.names()) return false
    shelf.write(act.id, seal.close(KEY, act.toJson().toString().toByteArray()))
    return true
  }

  /** Oldest first. Empty for who is not the owner; whoever asks first is, until it leaves. */
  @Synchronized
  @Throws(IOException::class)
  fun take(who: Any): List<Act> {
    if (owner == null) owner = who
    if (owner !== who) return emptyList()
    return all().sortedBy { it.at }
  }

  @Synchronized
  fun leave(who: Any) {
    if (owner === who) owner = null
  }

  @Synchronized
  @Throws(IOException::class)
  fun done(id: String) = shelf.delete(checked(id))

  @get:Synchronized
  val isEmpty: Boolean
    get() = try {
      shelf.names().isEmpty()
    } catch (_: IOException) {
      false
    }

  /** Of a sign-in that leaves. What does not open goes too: nobody could do it. */
  @Synchronized
  fun eraseOf(signIn: String): Boolean = try {
    for (id in shelf.names()) if (read(id)?.signIn.let { it == null || it == signIn }) shelf.delete(id)
    shelf.names().none { read(it)?.signIn == signIn }
  } catch (_: Exception) {
    false
  }

  private fun all(): List<Act> = shelf.names().mapNotNull(::read)

  private fun read(id: String): Act? = shelf.read(id)?.let { seal.open(KEY, it) }?.let(Act::read)
}
