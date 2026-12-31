package expo.modules.muuwrite.door

/**
 * What another app asks to be written, as it came. Any app of the phone can ask, and a
 * page through the browser, so nothing in it is believed: this only takes the parts that a
 * message has, and no more of each than fits. What the words are allowed to say is decided
 * where they are read (@muu/core/mail/mailto).
 */
internal data class Request(
  /** A whole `mailto:`, not read here. */
  val link: String = "",
  val to: List<String> = emptyList(),
  val cc: List<String> = emptyList(),
  val bcc: List<String> = emptyList(),
  val subject: String = "",
  val text: String = "",
  /** Addresses of files that whoever asks has lent to this app. */
  val files: List<String> = emptyList(),
  /** Files that were named and are not taken. */
  val refused: Int = 0,
  /** Something did not fit. */
  val cut: Boolean = false,
)

/** The parts of an intent that are looked at. Here without Android, so that it can be tested without a phone. */
internal interface Envelope {
  val action: String?
  val address: String?
  /** The addresses that Android checked that the sender can lend, and lent: only then `Intent.FLAG_GRANT_READ_URI_PERMISSION` is with them. */
  val lent: Set<String>
  fun texts(name: String): List<String>
  fun files(): List<String>
}

internal const val MOST_FILES = 30
internal const val MOST_TEXT = 200_000
internal const val MOST_LINE = 10_000
internal const val MOST_LINES = 100

private const val ACTION = "android.intent.action."
private const val EXTRA = "android.intent.extra."

/** Undefined when it asks for something else. `isOurs`: the address leads into this same app. */
internal fun read(envelope: Envelope, isOurs: (String) -> Boolean): Request? {
  val link = envelope.address.orEmpty()
  val isMail = link.startsWith("mailto:", ignoreCase = true)
  return when (envelope.action) {
    "${ACTION}VIEW" -> if (isMail) Bounded().request(link, null) else null
    // Whoever writes to an address also says the rest in fields. It is still a link, and brings no files.
    "${ACTION}SENDTO" -> if (isMail) Bounded().request(link, envelope) else null
    "${ACTION}SEND", "${ACTION}SEND_MULTIPLE" -> {
      val named = envelope.files().distinct()
      val taken = named.filter { it.startsWith("content://") && it in envelope.lent && !isOurs(it) }.take(MOST_FILES)
      Bounded().request("", envelope).copy(files = taken, refused = named.size - taken.size)
    }
    else -> null
  }
}

private class Bounded {
  private var cut = false

  private fun upTo(text: String, most: Int): String {
    if (text.length > most) cut = true
    return text.take(most)
  }

  private fun lines(texts: List<String>): List<String> {
    if (texts.size > MOST_LINES) cut = true
    return texts.take(MOST_LINES).map { upTo(it, MOST_LINE) }
  }

  fun request(link: String, fields: Envelope?): Request {
    val all = { name: String -> fields?.texts(EXTRA + name).orEmpty() }
    return Request(
      link = upTo(link, MOST_TEXT),
      to = lines(all("EMAIL")),
      cc = lines(all("CC")),
      bcc = lines(all("BCC")),
      subject = upTo(all("SUBJECT").firstOrNull().orEmpty(), MOST_LINE),
      text = upTo(all("TEXT").joinToString("\n"), MOST_TEXT),
    ).copy(cut = cut)
  }
}
