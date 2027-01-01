package expo.modules.muupush.core

import java.io.IOException
import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject

/** Small files, one next to the other. */
interface Shelf {
  /** Throws when it cannot say: "I cannot read it" is not "there is none". */
  @Throws(IOException::class)
  fun names(): List<String>

  @Throws(IOException::class)
  fun read(name: String): ByteArray?

  /** The new one whole, or the one there was. On the disk when it returns. */
  @Throws(IOException::class)
  fun write(name: String, bytes: ByteArray)

  /** What is not there is not a failure. */
  @Throws(IOException::class)
  fun delete(name: String)
}

/** Seals with a key that does not leave the phone's hardware, one for each name. */
interface Seal {
  fun close(name: String, plain: ByteArray): ByteArray

  /** Null: the key is not there, or it did not seal this. */
  fun open(name: String, sealed: ByteArray): ByteArray?

  fun forget(name: String)

  fun names(): List<String>
}

/** What the notices of an account need to know of it, as the app said it last. */
class AccountInfo(val id: String, val server: String, val address: String, val canWrite: Boolean) {
  fun toJson(): JSONObject = JSONObject().put("id", id).put("server", server).put("address", address).put("canWrite", canWrite)

  companion object {
    fun fromJson(json: JSONObject) = AccountInfo(
      json.getString("id"),
      json.optString("server"),
      json.optString("address"),
      json.optBoolean("canWrite", false),
    )

    fun list(json: JSONArray): List<AccountInfo> = List(json.length()) { fromJson(json.getJSONObject(it)) }
  }
}

private const val DAY = 86_400_000L
private val NAME = Regex("[A-Za-z0-9_-]{1,64}")

/** What names a file or a key is never a way to another one. */
internal fun checked(id: String): String {
  require(NAME.matches(id)) { "Not a name" }
  return id
}

/** One subscription of a sign-in, with its keys and what was seen through it. */
class Subscription(
  val id: String,
  val signIn: String,
  val keys: PushKeys,
  val accounts: List<AccountInfo>,
  val seen: Seen,
  /** What the server sent to prove that this phone is there, for the app to give it back. */
  val code: String?,
  /** The server closed the session, by what it says: the app has to ask. */
  val isRevoked: Boolean,
  val madeAt: Long,
  /** How many arrived in a row that were not new. */
  val repeats: Int,
  /** The app gave the code back and the server took it: no other is waited for, and one that comes is one that somebody kept and sends again. */
  val isProved: Boolean = false,
) {
  /**
   * The server seems to count again from an earlier number, as after it was restored: what it
   * sends now cannot be told from what somebody kept and sends again. So nothing of it is shown,
   * then or later. The app makes another subscription, with other keys and nothing seen, and
   * what was kept of this one cannot be opened any more.
   *
   * Whoever carries the notices can bring this about too, by repeating them. That gets them
   * another subscription, and not more than one a day.
   */
  fun isBehind(now: Long): Boolean = repeats >= MOST_REPEATS && now - madeAt !in 0 until DAY

  fun with(
    accounts: List<AccountInfo> = this.accounts,
    seen: Seen = this.seen,
    code: String? = this.code,
    isRevoked: Boolean = this.isRevoked,
    repeats: Int = this.repeats,
    isProved: Boolean = this.isProved,
  ) = Subscription(id, signIn, keys, accounts, seen, code, isRevoked, madeAt, repeats, isProved)

  fun account(id: String): AccountInfo? = accounts.find { it.id == id }

  fun toBytes(): ByteArray = JSONObject()
    .put("signIn", signIn)
    .put("private", Base64Url.encode(keys.private))
    .put("public", Base64Url.encode(keys.public))
    .put("auth", Base64Url.encode(keys.auth))
    .put("accounts", JSONArray(accounts.map(AccountInfo::toJson)))
    .put("seqs", JSONArray(seen.seqs))
    .put("counted", JSONObject(seen.counted))
    .putOpt("code", code)
    .put("revoked", isRevoked)
    .put("madeAt", madeAt)
    .put("repeats", repeats)
    .put("proved", isProved)
    .toString()
    .toByteArray()

  companion object {
    const val MOST_REPEATS = 3

    fun read(id: String, bytes: ByteArray): Subscription? = try {
      val json = JSONObject(String(bytes, Charsets.UTF_8))
      val key = { name: String -> Base64Url.decode(json.getString(name)) ?: throw JSONException(name) }
      val seqs = json.getJSONArray("seqs")
      val counted = json.getJSONObject("counted")
      Subscription(
        id,
        json.getString("signIn"),
        PushKeys(key("private"), key("public"), key("auth")),
        AccountInfo.list(json.getJSONArray("accounts")),
        Seen(List(seqs.length()) { seqs.getLong(it) }, counted.keys().asSequence().associateWith { counted.getLong(it) }),
        json.opt("code") as? String,
        json.optBoolean("revoked", false),
        json.optLong("madeAt"),
        json.optInt("repeats"),
        json.optBoolean("proved", false),
      )
    } catch (_: JSONException) {
      null
    }
  }
}

private const val KEPT = 64

/** What arrived already, so that nobody shows it again (docs/specs/L2-push.md §6.9, points 3 and 4). */
class Seen(val seqs: List<Long>, val counted: Map<String, Long>) {
  /** Also one from before all that are remembered: nobody can say that it is new. */
  fun has(seq: Long): Boolean = seq in seqs || (seqs.size >= KEPT && seq < seqs.min())

  fun with(seq: Long): Seen = if (has(seq)) this else Seen((seqs + seq).sortedDescending().take(KEPT), counted)

  fun isOld(picture: Picture): Boolean = picture.at <= (counted[picture.account] ?: Long.MIN_VALUE)

  fun with(picture: Picture): Seen = Seen(seqs, counted + (picture.account to picture.at))

  companion object {
    val NOTHING = Seen(emptyList(), emptyMap())
  }
}

/**
 * The subscriptions of this phone, each in a file sealed with a key of its own. The private
 * half of each one is only here: no JavaScript sees it, and it is in no backup.
 *
 * One at a time: a notice arrives on a thread of the system while the app is changing them.
 */
class Subscriptions(private val shelf: Shelf, private val seal: Seal, private val newId: () -> String, private val clock: () -> Long = System::currentTimeMillis, private val makeKeys: () -> PushKeys) {
  @Synchronized
  @Throws(IOException::class)
  fun all(): List<Subscription> = shelf.names().mapNotNull(::one)

  @Synchronized
  @Throws(IOException::class)
  fun one(id: String): Subscription? {
    val sealed = shelf.read(checked(id)) ?: return null
    return seal.open(id, sealed)?.let { Subscription.read(id, it) }
  }

  @Synchronized
  @Throws(IOException::class)
  fun create(signIn: String, accounts: List<AccountInfo>): Subscription =
    Subscription(newId(), signIn, makeKeys(), accounts, Seen.NOTHING, null, false, clock(), 0).also(::put)

  /** Changes the one there is now. One that was erased meanwhile does not come back. */
  @Synchronized
  @Throws(IOException::class)
  fun change(id: String, change: (Subscription) -> Subscription): Subscription? = one(id)?.let(change)?.also(::put)

  /** The server took the proof. */
  @Throws(IOException::class)
  fun prove(id: String) {
    change(id) { it.with(code = null, isProved = true) }
  }

  private fun put(one: Subscription) = shelf.write(checked(one.id), seal.close(one.id, one.toBytes()))

  /** The key first: without it, what may be left of the file is of nobody. True when nothing is left. */
  @Synchronized
  fun erase(id: String): Boolean {
    checked(id)
    attempt { seal.forget(id) }
    attempt { shelf.delete(id) }
    return try {
      id !in seal.names() && id !in shelf.names()
    } catch (_: Exception) {
      false
    }
  }

  /** Those of a sign-in. False when something is left, or nobody knows: one that does not open may be one of them. */
  @Synchronized
  fun eraseOf(signIn: String): Boolean {
    val names = try {
      shelf.names()
    } catch (_: IOException) {
      return false
    }
    return names.map { id ->
      val one = try {
        one(id)
      } catch (_: Exception) {
        null
      }
      if (one == null || one.signIn == signIn) erase(id) else true
    }.all { it }
  }

  /** Keys whose file is not there, as after being closed between the two. */
  @Synchronized
  @Throws(IOException::class)
  fun tidy() {
    val files = shelf.names().toSet()
    for (name in seal.names()) if (name !in files) seal.forget(name)
  }

  private inline fun attempt(work: () -> Unit) {
    try {
      work()
    } catch (_: Exception) {
      // What counts is what is left, that is looked at.
    }
  }
}
