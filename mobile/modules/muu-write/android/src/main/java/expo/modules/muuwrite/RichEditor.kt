package expo.modules.muuwrite

import android.content.Context
import android.graphics.Color
import android.graphics.Typeface
import android.text.Editable
import android.text.InputFilter
import android.text.InputType
import android.text.NoCopySpan
import android.text.SpannableStringBuilder
import android.text.Spanned
import android.text.TextWatcher
import android.text.style.ForegroundColorSpan
import android.text.style.StyleSpan
import android.text.style.SuggestionSpan
import android.text.style.UnderlineSpan
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.view.inputmethod.EditorInfo
import android.view.inputmethod.InputMethodManager
import android.widget.EditText
import androidx.core.graphics.ColorUtils
import expo.modules.kotlin.AppContext
import expo.modules.kotlin.viewevent.EventDispatcher
import expo.modules.kotlin.views.ExpoView

/** Starts a line of a list. The same as in src/compose/richText.ts. */
private const val BULLET = "\u2022 "
private const val LINE_SPACING = 1.25f
private const val KEYBOARD_DELAY_MS = 300L

/** Stands for a picture or another thing that is not text. */
private const val OBJECT = '\uFFFC'

/** Ours, to tell them from those of the keyboard, which marks what it is still guessing. */
private interface Mine

private class MyStyle(style: Int) : StyleSpan(style), Mine

private class MyUnderline : UnderlineSpan(), Mine

private class MyColor(color: Int) : ForegroundColorSpan(color), Mine

/**
 * The one door every text goes through, whoever brings it. It takes off what is not
 * text: the look it had in another app, that would be seen here and not be in the
 * message, and pictures. The marks the keyboard puts on the word it is still
 * guessing stay, or it could not go on.
 */
private object AsText : InputFilter {
  override fun filter(source: CharSequence, start: Int, end: Int, dest: Spanned, dstart: Int, dend: Int): CharSequence? {
    val foreign = if (source is Spanned) source.getSpans(start, end, Any::class.java).filterNot { isPlain(source, it) } else emptyList()
    if (foreign.isEmpty() && source.indexOf(OBJECT, start).let { it < 0 || it >= end }) return null
    val text = SpannableStringBuilder(source, start, end)
    foreign.forEach(text::removeSpan)
    for (at in text.length - 1 downTo 0) if (text[at] == OBJECT) text.delete(at, at + 1)
    return text
  }

  private fun isPlain(text: Spanned, span: Any) =
    span is NoCopySpan || span is SuggestionSpan || span is Mine || text.getSpanFlags(span) and Spanned.SPAN_COMPOSING != 0
}

/**
 * The field a message is written in: Android's own, with a few styles.
 *
 * It takes and gives text and marks, and never HTML: nothing here reads markup.
 * Whatever comes in, pasted, dropped, filled in or from the keyboard, comes in as text. It is as tall as its text, and the page around
 * it is what scrolls.
 */
class RichEditor(context: Context, appContext: AppContext) : ExpoView(context, appContext) {
  private val onWrite by EventDispatcher<Map<String, Any>>()
  private val onStyles by EventDispatcher<Map<String, Any>>()
  private val onHeight by EventDispatcher<Map<String, Any>>()
  private val onFocusChange by EventDispatcher<Map<String, Any>>()

  override val shouldUseAndroidLayout = true

  /** Read once for each `key`: from then on, what is on the field is what counts. */
  var content: Map<String, Any?> = emptyMap()
  var linkInk = Color.BLUE
  var dark = false

  internal val input = Field(context)
  private val looks = Looks()
  private var shown: Any? = null
  private var painted: Pair<Int, Boolean>? = null

  /** What is typed at a place looks like, when the person chose it with nothing selected there. */
  private var typed: Pair<Int, Look>? = null
  private var ours = false
  private var before: CharSequence = ""
  private var told: Map<String, Any>? = null
  private var height = 0

  init {
    orientation = VERTICAL
    addView(input, LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT))
    input.addTextChangedListener(Watcher())
    input.setOnFocusChangeListener { _, focused -> onFocusChange(mapOf("focused" to focused)) }
  }

  fun update() {
    if (content["key"] != shown) {
      shown = content["key"]
      val text = content["text"] as? String ?: ""
      @Suppress("UNCHECKED_CAST")
      val spans = (content["spans"] as? List<Map<String, Any?>>).orEmpty()
      quietly {
        input.setText(text)
        looks.set(text.length, spans)
        input.setSelection(if (content["caretAtEnd"] == true) text.length else 0)
      }
      typed = null
      painted = null
    }
    if (painted != linkInk to dark) {
      painted = linkInk to dark
      paint(0, looks.size)
    }
  }

  fun takeFocus() {
    input.requestFocus()
    // Not at once: while the screen is still coming in, Android takes the request and does nothing.
    input.postDelayed(
      { (context.getSystemService(Context.INPUT_METHOD_SERVICE) as InputMethodManager).showSoftInput(input, 0) },
      KEYBOARD_DELAY_MS
    )
  }

  /** On what is selected, or on what comes next. */
  fun toggle(style: String, value: String?) {
    val start = minOf(input.selectionStart, input.selectionEnd).coerceAtLeast(0)
    val end = maxOf(input.selectionStart, input.selectionEnd).coerceAtLeast(0)
    if (style == "bullet") return toggleBullets(start, end)
    if (start == end) {
      if (style == "link" && value != null) return insertLink(start, value)
      val now = here(start)
      typed = start to now.with(style, value, on = value != null || !now.has(style))
      return tellStyles()
    }
    // With a value it is given; without one it is put, or taken off when all of it has it.
    val on = value != null || (style != "link" && style != "color" && !looks.all(start, end, style))
    looks.change(start, end) { it.with(style, value, on) }
    paint(start, end)
    tellText()
    tellStyles()
  }

  private fun insertLink(at: Int, address: String) {
    val text = address.removePrefix("mailto:").removePrefix("https://").removeSuffix("/")
    typed = at to Look.PLAIN.with("link", address, true)
    input.text.insert(at, text)
    tellStyles()
  }

  private fun toggleBullets(start: Int, end: Int) {
    val text = input.text
    val lines = ArrayList<Int>()
    var line = lineStart(text, start)
    while (true) {
      lines.add(line)
      val next = text.indexOf('\n', line)
      if (next < 0 || next >= end) break
      line = next + 1
    }
    val on = !lines.all { text.startsWith(BULLET, it) }
    // From the last one: each change moves what comes after it.
    for (at in lines.reversed()) {
      val has = text.startsWith(BULLET, at)
      if (on && !has) text.insert(at, BULLET)
      if (!on && has) text.delete(at, at + BULLET.length)
    }
    tellStyles()
  }

  private fun lineStart(text: CharSequence, at: Int) = text.lastIndexOf('\n', at - 1) + 1

  /** The look of what is typed at a place. */
  private fun here(at: Int): Look =
    typed?.takeIf { it.first == at }?.second ?: looks[if (at > 0) at - 1 else 0].next

  private inline fun quietly(work: () -> Unit) {
    ours = true
    try {
      work()
    } finally {
      ours = false
    }
  }

  private inner class Watcher : TextWatcher {
    private var from = 0
    private var added = 0

    override fun beforeTextChanged(text: CharSequence, start: Int, count: Int, after: Int) {
      if (!ours) before = text.subSequence(start, start + count).toString()
    }

    override fun onTextChanged(text: CharSequence, start: Int, count: Int, after: Int) {
      if (ours) return
      from = start
      added = after
      looks.replace(start, before, text.subSequence(start, start + after).toString(), typed?.takeIf { it.first in start..start + after }?.second)
      typed = null
    }

    override fun afterTextChanged(text: Editable) {
      if (ours) return
      val wrote = added == before.length + 1 && text.getOrNull(from + added - 1) == '\n'
      paint(from, from + added)
      if (wrote) goOnWithList(text, from + added - 1)
      tellText()
    }
  }

  /** A new line after one of a list starts another; after an empty one, it ends the list. */
  private fun goOnWithList(text: Editable, newLine: Int) {
    val start = lineStart(text, newLine)
    if (!text.startsWith(BULLET, start)) return
    if (newLine == start + BULLET.length) text.delete(start, newLine + 1)
    else text.insert(newLine + 1, BULLET)
  }

  /** Puts the spans of whole lines, those of the change: a span of ours never crosses one. */
  private fun paint(start: Int, end: Int) {
    val text = input.text
    val from = lineStart(text, start.coerceIn(0, text.length))
    val to = text.indexOf('\n', end.coerceIn(0, text.length)).let { if (it < 0) text.length else it }
    text.getSpans(from, to, Mine::class.java).forEach(text::removeSpan)
    for ((a, b, look) in looks.runs(from, to)) {
      if (look == Look.PLAIN) continue
      val put = { span: Any -> text.setSpan(span, a, b, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE) }
      if (look.bold) put(MyStyle(Typeface.BOLD))
      if (look.italic) put(MyStyle(Typeface.ITALIC))
      if (look.underline || look.link != null) put(MyUnderline())
      if (look.link != null) put(MyColor(linkInk)) else look.color?.let { put(MyColor(visible(it))) }
    }
  }

  /** The colours are chosen for the white paper of a message. On a dark screen, the same one but lighter. */
  private fun visible(color: String): Int {
    val ink = runCatching { Color.parseColor(color) }.getOrDefault(Color.GRAY)
    return if (dark) ColorUtils.blendARGB(ink, Color.WHITE, 0.45f) else ink
  }

  private fun tellText() = onWrite(mapOf("text" to input.text.toString(), "spans" to looks.spans()))

  private fun tellStyles() {
    val start = minOf(input.selectionStart, input.selectionEnd).coerceAtLeast(0)
    val end = maxOf(input.selectionStart, input.selectionEnd).coerceAtLeast(0)
    val on = Look.STYLES.filter { if (start == end) here(start).has(it) else looks.all(start, end, it) }
    val bullet = input.text.startsWith(BULLET, lineStart(input.text, start))
    val link = looks[if (start == end) start - 1 else start].link.orEmpty()
    val state = mapOf("styles" to if (bullet) on + "bullet" else on, "selected" to (start != end), "link" to link)
    if (state == told) return
    told = state
    onStyles(state)
  }

  override fun onLayout(changed: Boolean, l: Int, t: Int, r: Int, b: Int) {
    super.onLayout(changed, l, t, r, b)
    input.measure(
      MeasureSpec.makeMeasureSpec(r - l, MeasureSpec.EXACTLY),
      MeasureSpec.makeMeasureSpec(0, MeasureSpec.UNSPECIFIED)
    )
    val wanted = input.measuredHeight
    // Never shorter than its own box: a tap under the text is a tap on it.
    input.layout(0, 0, r - l, maxOf(wanted, b - t))
    if (wanted == height) return
    height = wanted
    onHeight(mapOf("height" to wanted / resources.displayMetrics.density))
  }

  internal inner class Field(context: Context) : EditText(context) {
    init {
      background = null
      setPadding(0, 0, 0, 0)
      gravity = Gravity.TOP or Gravity.START
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 15.5f)
      setLineSpacing(0f, LINE_SPACING)
      inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_MULTI_LINE or
        InputType.TYPE_TEXT_FLAG_CAP_SENTENCES or InputType.TYPE_TEXT_FLAG_AUTO_CORRECT
      imeOptions = EditorInfo.IME_FLAG_NO_EXTRACT_UI or EditorInfo.IME_FLAG_NO_FULLSCREEN
      isVerticalScrollBarEnabled = false
      filters = arrayOf(AsText)
    }

    override fun onSelectionChanged(selStart: Int, selEnd: Int) {
      super.onSelectionChanged(selStart, selEnd)
      // Android calls it once before the fields of the class are there.
      @Suppress("UNNECESSARY_SAFE_CALL", "SENSELESS_COMPARISON")
      if (looks == null || ours) return
      tellStyles()
    }

    /** As text. The styles of another page are not ours, and neither are its images. */
    override fun onTextContextMenuItem(id: Int): Boolean =
      super.onTextContextMenuItem(if (id == android.R.id.paste) android.R.id.pasteAsPlainText else id)
  }
}
