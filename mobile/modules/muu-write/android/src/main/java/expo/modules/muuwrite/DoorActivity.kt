package expo.modules.muuwrite

import android.app.Activity
import android.content.ClipData
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.os.Parcelable
import expo.modules.muuwrite.door.Envelope
import expo.modules.muuwrite.door.read

/**
 * The way into the app for others: "Share", and links that write a mail. It has no screen.
 * It takes down what is asked, opens the app and is gone; the app shows it as a draft, and
 * only the person sends it.
 *
 * It is apart from the app's own screen for what others say never to get to the router,
 * nor to anything else that reads the address the app was opened with.
 */
class DoorActivity : Activity() {
  override fun onCreate(state: Bundle?) {
    super.onCreate(state)
    // Android opening again what was open is nobody asking.
    val isAsked = state == null && intent.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY == 0
    // What came can break the reading of it, on purpose. Then nothing was asked.
    if (isAsked) runCatching { answer(intent) }
    finish()
  }

  private fun answer(asked: Intent) {
    val request = read(IntentEnvelope(asked)) { isOurs(this, Uri.parse(it)) } ?: return
    val arrivals = Arrivals.of(this)
    val isTaken = arrivals.take(request)
    val app = packageManager.getLaunchIntentForPackage(packageName) ?: return
    val lent = request.files.map(Uri::parse)
    if (isTaken && lent.isNotEmpty()) {
      // What was lent to this screen goes with it. The app's own keeps it for as long as it takes to copy.
      app.clipData = ClipData.newRawUri(null, lent[0]).apply { lent.drop(1).forEach { addItem(ClipData.Item(it)) } }
      app.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
    }
    startActivity(app)
    // Now, and not before: until here there was nobody else to hold them.
    if (isTaken) arrivals.bring()
  }
}

private class IntentEnvelope(private val intent: Intent) : Envelope {
  override val action: String? get() = intent.action
  override val address: String? get() = intent.dataString

  override val lent: Set<String> by lazy {
    val clip = intent.clipData
    if (clip == null || intent.flags and Intent.FLAG_GRANT_READ_URI_PERMISSION == 0) emptySet()
    else (0 until clip.itemCount).mapNotNullTo(HashSet()) { clip.getItemAt(it).uri?.toString() }
  }

  /** One text, or a list, in any of the ways that apps put them. */
  override fun texts(name: String): List<String> {
    @Suppress("DEPRECATION")
    val value = intent.extras?.get(name)
    return when (value) {
      is CharSequence -> listOf(value.toString())
      is Array<*> -> value.filterIsInstance<CharSequence>().map { it.toString() }
      is List<*> -> value.filterIsInstance<CharSequence>().map { it.toString() }
      else -> emptyList()
    }
  }

  override fun files(): List<String> {
    @Suppress("DEPRECATION")
    val value = intent.extras?.get(Intent.EXTRA_STREAM)
    return when (value) {
      is Parcelable -> listOf(value)
      is List<*> -> value
      else -> emptyList()
    }.filterIsInstance<Uri>().map { it.toString() }
  }
}
