package expo.modules.muupush.core

private const val MOST_LINE = 240
private const val MOST_NAME = 80

/**
 * What a stranger wrote, on the way to somebody's lock screen: one line, without what turns
 * text around or hides it, and never longer than what fits.
 */
object Words {
  fun line(text: String?, most: Int = MOST_LINE): String {
    val out = StringBuilder()
    var at = 0
    var isGap = false
    while (text != null && at < text.length) {
      val code = text.codePointAt(at)
      at += Character.charCount(code)
      if (isInvisible(code)) continue
      if (Character.isWhitespace(code) || Character.isSpaceChar(code) || Character.isISOControl(code)) {
        isGap = out.isNotEmpty()
        continue
      }
      if (out.length + (if (isGap) 1 else 0) + Character.charCount(code) > most) return out.append('…').toString()
      if (isGap) out.append(' ')
      isGap = false
      out.appendCodePoint(code)
    }
    return out.toString()
  }

  /** The name, or the address: when there is no name, or the name is trying to pass for an address. */
  fun sender(name: String?, email: String?): String {
    val address = line(email, 254)
    val shown = line(name, MOST_NAME)
    return if (shown.isEmpty() || (shown.contains('@') && !shown.equals(address, ignoreCase = true))) address.ifEmpty { shown } else shown
  }

  /** Marks of direction, joiners of nothing, tags and what has no character. */
  private fun isInvisible(code: Int): Boolean = when (Character.getType(code).toByte()) {
    // The joiners that some writing and the drawings made of several need.
    Character.FORMAT -> code != 0x200C && code != 0x200D
    Character.SURROGATE, Character.PRIVATE_USE -> true
    else -> false
  }
}
