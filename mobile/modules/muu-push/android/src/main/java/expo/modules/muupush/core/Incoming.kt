package expo.modules.muupush.core

import java.io.IOException

private const val VERSION = "1"

/** What there is to do with something that arrived. */
sealed class Verdict {
  /** Whose it is, by the key that opened it. */
  open val of: Subscription? = null

  /** Which one of its subscription it is, if it says so. */
  open val seq: Long? = null

  /** It says nothing to anybody. [why] is for the tests. */
  class Nothing(val why: String) : Verdict()

  /** Something arrived and nobody knows what: "New mail", and no more. */
  object Neutral : Verdict()

  /** Authentic, and not new: one that was sent again, or a server that counts from an earlier number. Nothing of it is shown. */
  class NotNew(override val of: Subscription) : Verdict()

  class Mail(override val of: Subscription, val account: AccountInfo, val notice: Notice.Mail) : Verdict() {
    override val seq get() = notice.seq
  }

  class Picture(override val of: Subscription, val account: AccountInfo, val picture: expo.modules.muupush.core.Picture) : Verdict()

  class SendFailed(override val of: Subscription, val account: AccountInfo, override val seq: Long?) : Verdict()

  class DeviceAdded(override val of: Subscription, val account: AccountInfo, override val seq: Long?) : Verdict()

  /** The session of [of] may be over. The app asks its server, and this decides nothing. */
  class Revoked(override val of: Subscription, override val seq: Long?) : Verdict()

  /** The server waits for this back. Never shown. */
  class Verify(override val of: Subscription, val code: String) : Verdict()
}

/**
 * From what Google hands over to what is done with it (docs/specs/L2-push.md §6.9).
 *
 * Nothing is believed that one of our own keys did not open, and which key did it says whose
 * it is: the account that is named inside counts only if it is one of that subscription.
 */
class Incoming(private val subscriptions: Subscriptions) {
  /** `isVisible`: it was sent to be shown. Then something always is, unless it was shown already. */
  fun read(version: String?, sealed: String?, isVisible: Boolean): Verdict {
    val unread = if (isVisible) Verdict.Neutral else Verdict.Nothing("not for us")
    val all = try {
      subscriptions.all()
    } catch (_: IOException) {
      return unread
    }
    val body = if (version == VERSION) sealed?.let(Base64Url::decode) else null
    if (body == null) return unread
    for (one in all) {
      val plain = WebPush.open(body, one.keys) ?: continue
      return judge(one, Notice.read(plain), isVisible)
    }
    // Of an account that is not here any more, or of one whose keys do not open now.
    return unread
  }

  private fun judge(one: Subscription, notice: Notice, isVisible: Boolean): Verdict {
    val seq = when (notice) {
      is Notice.Mail -> notice.seq
      is Notice.SendFailed -> notice.seq
      is Notice.DeviceAdded -> notice.seq
      is Notice.SessionRevoked -> notice.seq
      is Notice.Unknown -> notice.seq
      is Notice.Count, is Notice.Verification -> null
    }
    // The relay, or whoever is on the way, may send again what it kept.
    if (seq != null && one.seen.has(seq)) return Verdict.NotNew(one)
    fun of(id: String?, make: (AccountInfo) -> Verdict): Verdict =
      id?.let(one::account)?.let(make) ?: if (isVisible) Verdict.Neutral else Verdict.Nothing("no such account")
    return when (notice) {
      is Notice.Verification -> if (one.isProved) Verdict.Nothing("proved already") else Verdict.Verify(one, notice.code)
      is Notice.SessionRevoked -> Verdict.Revoked(one, notice.seq)
      is Notice.Mail -> of(notice.account) { Verdict.Mail(one, it, notice) }
      is Notice.SendFailed -> of(notice.account) { Verdict.SendFailed(one, it, notice.seq) }
      is Notice.DeviceAdded -> of(notice.account) { Verdict.DeviceAdded(one, it, notice.seq) }
      is Notice.Count ->
        if (one.seen.isOld(notice.picture)) Verdict.Nothing("older") else of(notice.picture.account) { Verdict.Picture(one, it, notice.picture) }
      is Notice.Unknown -> if (isVisible) Verdict.Neutral else Verdict.Nothing("unknown")
    }
  }
}
