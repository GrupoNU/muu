package expo.modules.muuwrite

/** How a character looks. Compared by value; the same one is shared by many. */
internal data class Look(
  val bold: Boolean = false,
  val italic: Boolean = false,
  val underline: Boolean = false,
  val link: String? = null,
  val color: String? = null
) {
  fun has(style: String): Boolean = when (style) {
    "bold" -> bold
    "italic" -> italic
    "underline" -> underline
    "link" -> link != null
    "color" -> color != null
    else -> false
  }

  fun with(style: String, value: String?, on: Boolean): Look = when (style) {
    "bold" -> copy(bold = on)
    "italic" -> copy(italic = on)
    "underline" -> copy(underline = on)
    "link" -> copy(link = value.takeIf { on })
    "color" -> copy(color = value.takeIf { on })
    else -> this
  }

  /** What is typed after it. A link ends where its text does. */
  val next: Look get() = if (link == null) this else copy(link = null)

  companion object {
    val PLAIN = Look()
    val STYLES = listOf("bold", "italic", "underline", "link", "color")
  }
}

/**
 * The looks of a text, one for each character, apart from the text itself.
 *
 * They are not read from the spans of the field: a keyboard that corrects a word
 * replaces it whole, again and again, and Android drops the spans of what was
 * replaced. Here a replaced part keeps the look of what it replaces.
 */
internal class Looks {
  private var looks = ArrayList<Look>()
  val size get() = looks.size

  operator fun get(index: Int): Look = looks.getOrElse(index) { Look.PLAIN }

  fun set(length: Int, spans: List<Map<String, Any?>>) {
    looks = ArrayList(List(length) { Look.PLAIN })
    for (span in spans) {
      val style = span["style"] as? String ?: continue
      val value = span["value"] as? String
      val start = (span["start"] as? Number)?.toInt()?.coerceIn(0, length) ?: continue
      val end = (span["end"] as? Number)?.toInt()?.coerceIn(start, length) ?: continue
      for (at in start until end) looks[at] = looks[at].with(style, value, true)
    }
  }

  /**
   * [before] characters at [start] became [after]. Those at both ends that are the
   * same ones keep their look; the new ones get [typed], or that of their neighbour.
   */
  fun replace(start: Int, before: CharSequence, after: CharSequence, typed: Look?) {
    var head = 0
    val most = minOf(before.length, after.length)
    while (head < most && before[head] == after[head]) head += 1
    var tail = 0
    while (tail < most - head && before[before.length - 1 - tail] == after[after.length - 1 - tail]) tail += 1
    val from = start + head
    val removed = before.length - head - tail
    val added = after.length - head - tail
    val near = when {
      removed > 0 -> this[from]
      from > 0 -> this[from - 1].next
      else -> Look.PLAIN
    }
    looks.subList(from.coerceAtMost(size), (from + removed).coerceAtMost(size)).clear()
    looks.addAll(from.coerceAtMost(size), List(added) { typed ?: near })
  }

  fun change(start: Int, end: Int, change: (Look) -> Look) {
    for (at in start until end.coerceAtMost(size)) looks[at] = change(looks[at])
  }

  fun all(start: Int, end: Int, style: String): Boolean = (start until end).all { this[it].has(style) }

  /** Pieces of one look between two places: start, end, look. */
  fun runs(start: Int, end: Int): List<Triple<Int, Int, Look>> {
    val out = ArrayList<Triple<Int, Int, Look>>()
    var from = start
    while (from < end) {
      var to = from + 1
      while (to < end && this[to] == this[from]) to += 1
      out.add(Triple(from, to, this[from]))
      from = to
    }
    return out
  }

  /** As JavaScript has them: one span for each style, as long as it goes. */
  fun spans(): List<Map<String, Any?>> = Look.STYLES.flatMap { style ->
    val valueOf = { at: Int ->
      val look = this[at]
      when {
        !look.has(style) -> null
        style == "link" -> look.link
        style == "color" -> look.color
        else -> ""
      }
    }
    val out = ArrayList<Map<String, Any?>>()
    var from = 0
    while (from < size) {
      val value = valueOf(from)
      var to = from + 1
      while (to < size && valueOf(to) == value) to += 1
      if (value != null) {
        out.add(mapOf("start" to from, "end" to to, "style" to style) + if (value == "") emptyMap() else mapOf("value" to value))
      }
      from = to
    }
    out
  }
}
