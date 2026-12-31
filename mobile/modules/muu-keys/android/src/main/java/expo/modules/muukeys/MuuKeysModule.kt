package expo.modules.muukeys

import android.app.Activity
import android.view.ActionMode
import android.view.KeyEvent
import android.view.KeyboardShortcutGroup
import android.view.Menu
import android.view.SearchEvent
import android.view.Window
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

class MuuKeysModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("MuuKeys")
    Events("onKey")
    OnActivityEntersForeground { appContext.currentActivity?.let(::listen) }
    OnStartObserving {
      appContext.currentActivity?.let { activity -> activity.runOnUiThread { listen(activity) } }
    }
  }

  private fun listen(activity: Activity) {
    val window = activity.window
    val before = window.callback ?: return
    // One, for the life of the screen. A module that is made again takes its place.
    if (before is Keys) before.onKey = ::tell
    else window.callback = Keys(before, window).also { it.onKey = ::tell }
  }

  private fun tell(event: KeyEvent, code: String) = sendEvent("onKey", mapOf(
    // Without Ctrl and Alt, that would leave a control character or none. Enter has one of its own.
    "key" to event.getUnicodeChar(event.metaState and KeyEvent.META_SHIFT_MASK).let { if (it >= 32) it.toChar().toString() else code },
    "code" to code,
    "ctrlKey" to event.isCtrlPressed,
    "metaKey" to event.isMetaPressed,
    "altKey" to event.isAltPressed,
    "shiftKey" to event.isShiftPressed,
    "repeat" to (event.repeatCount > 0),
  ))
}

/** Sees each key as it passes, and takes it only when nobody else does. */
private class Keys(private val next: Window.Callback, private val window: Window) : Window.Callback by next {
  var onKey: (KeyEvent, String) -> Unit = { _, _ -> }

  /**
   * The last thing that a key moved was ours, and not the system's focus. With the first key
   * Android puts that on some button, that nobody chose, and Enter would press it.
   */
  private var isOurs = false

  override fun dispatchKeyEvent(event: KeyEvent): Boolean {
    val code = codeOf(event)
    val isDown = event.action == KeyEvent.ACTION_DOWN
    // Before the field: there Ctrl and Enter would write a line.
    if (code != null && isOfWriting(event, code)) {
      if (isDown && event.repeatCount == 0) onKey(event, code)
      return true
    }
    val isPlain = code != null && !event.isCtrlPressed && !event.isAltPressed && !event.isMetaPressed
    val isWriting = window.currentFocus?.onCheckIsTextEditor() == true
    if (event.keyCode in MOVES_FOCUS || isWriting) isOurs = false
    val isTaken = isPlain && code == "Enter" && isOurs
    if (!isTaken && next.dispatchKeyEvent(event)) return true
    // A field that did not want it is a field all the same.
    if (!isPlain || isWriting) return false
    if (isDown) {
      isOurs = true
      onKey(event, code!!)
    }
    return isDown || isTaken
  }

  private fun isOfWriting(event: KeyEvent, code: String): Boolean =
    event.isCtrlPressed && !event.isAltPressed && !event.isMetaPressed &&
      if (event.isShiftPressed) code == "KeyC" || code == "KeyB" else code == "Enter"

  // Kotlin does not pass on what Java gives a body to.
  override fun onSearchRequested(event: SearchEvent?): Boolean = next.onSearchRequested(event)
  override fun onWindowStartingActionMode(callback: ActionMode.Callback?, type: Int): ActionMode? = next.onWindowStartingActionMode(callback, type)
  override fun onProvideKeyboardShortcuts(data: MutableList<KeyboardShortcutGroup>?, menu: Menu?, deviceId: Int) =
    next.onProvideKeyboardShortcuts(data, menu, deviceId)
  override fun onPointerCaptureChanged(hasCapture: Boolean) {
    if (android.os.Build.VERSION.SDK_INT >= 26) next.onPointerCaptureChanged(hasCapture)
  }
}

private val MOVES_FOCUS = setOf(
  KeyEvent.KEYCODE_TAB, KeyEvent.KEYCODE_DPAD_UP, KeyEvent.KEYCODE_DPAD_DOWN, KeyEvent.KEYCODE_DPAD_LEFT, KeyEvent.KEYCODE_DPAD_RIGHT,
)

/**
 * The keys that the table has (@muu/core/keyboard/shortcuts), by where they are. Arrows, Tab
 * and Escape are not among them: with those people go from one thing to another on the
 * screen, and back.
 */
private fun codeOf(event: KeyEvent): String? {
  // Android names a key after what its keyboard writes with it. The number below is of the place.
  PLACES[event.scanCode]?.let { return it }
  return when (val key = event.keyCode) {
    in KeyEvent.KEYCODE_A..KeyEvent.KEYCODE_Z -> "Key${'A' + (key - KeyEvent.KEYCODE_A)}"
    KeyEvent.KEYCODE_ENTER, KeyEvent.KEYCODE_NUMPAD_ENTER -> "Enter"
    KeyEvent.KEYCODE_SLASH -> "Slash"
    KeyEvent.KEYCODE_SEMICOLON -> "Semicolon"
    KeyEvent.KEYCODE_COMMA -> "Comma"
    KeyEvent.KEYCODE_PERIOD -> "Period"
    KeyEvent.KEYCODE_LEFT_BRACKET -> "BracketLeft"
    KeyEvent.KEYCODE_RIGHT_BRACKET -> "BracketRight"
    KeyEvent.KEYCODE_MINUS -> "Minus"
    KeyEvent.KEYCODE_1 -> "Digit1"
    KeyEvent.KEYCODE_3 -> "Digit3"
    KeyEvent.KEYCODE_8 -> "Digit8"
    else -> null
  }
}

/** The rows of a keyboard, from the first key of each: input-event-codes.h of Linux. */
private val PLACES: Map<Int, String> = buildMap {
  fun row(from: Int, letters: String) = letters.forEachIndexed { at, letter -> put(from + at, "Key$letter") }
  row(16, "QWERTYUIOP")
  row(30, "ASDFGHJKL")
  row(44, "ZXCVBNM")
  putAll(mapOf(2 to "Digit1", 4 to "Digit3", 9 to "Digit8", 12 to "Minus", 26 to "BracketLeft", 27 to "BracketRight", 28 to "Enter", 39 to "Semicolon", 51 to "Comma", 52 to "Period", 53 to "Slash", 96 to "Enter"))
}
