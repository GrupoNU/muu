package expo.modules.muupush.core

private const val ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"

/** RFC 4648 §5, without padding. `java.util.Base64` is not in Android 7. */
object Base64Url {
  fun encode(bytes: ByteArray): String = buildString((bytes.size * 4 + 2) / 3) {
    var held = 0
    var bits = 0
    for (byte in bytes) {
      held = (held shl 8) or (byte.toInt() and 0xff)
      bits += 8
      while (bits >= 6) {
        bits -= 6
        append(ALPHABET[(held shr bits) and 63])
      }
      held = held and ((1 shl bits) - 1)
    }
    if (bits > 0) append(ALPHABET[(held shl (6 - bits)) and 63])
  }

  /** Null for what is not it, whole. */
  fun decode(text: String): ByteArray? {
    if (text.length % 4 == 1) return null
    val out = ByteArray(text.length * 3 / 4)
    var held = 0
    var bits = 0
    var at = 0
    for (letter in text) {
      val value = ALPHABET.indexOf(letter)
      if (value < 0) return null
      held = (held shl 6) or value
      bits += 6
      if (bits >= 8) {
        bits -= 8
        out[at++] = (held shr bits).toByte()
        held = held and ((1 shl bits) - 1)
      }
    }
    return if (held == 0) out else null
  }
}
