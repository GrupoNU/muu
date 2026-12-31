package org.muu.asktest

import android.app.Activity
import android.content.ClipData
import android.content.ComponentName
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.os.Parcel
import android.os.Parcelable
import android.os.StrictMode
import android.util.Log

private const val DOOR = "expo.modules.muuwrite.DoorActivity"

/** Something that no other app can read back. */
class Unknown() : Parcelable {
  override fun describeContents() = 0
  override fun writeToParcel(parcel: Parcel, flags: Int) = parcel.writeString("x")
  companion object {
    @JvmField val CREATOR = object : Parcelable.Creator<Unknown> {
      override fun createFromParcel(parcel: Parcel) = Unknown()
      override fun newArray(size: Int) = arrayOfNulls<Unknown>(size)
    }
  }
}

/** Asks one thing: `am start -n org.muu.asktest/.Ask --es ask <name> --es of <the id of the app>`. */
class Ask : Activity() {
  override fun onCreate(state: Bundle?) {
    super.onCreate(state)
    // Android made this screen again, for a change of its own: nobody asked twice.
    if (state == null) ask(intent)
  }

  override fun onNewIntent(intent: Intent) {
    super.onNewIntent(intent)
    ask(intent)
  }

  private fun ask(asked: Intent) {
    // An address of a file is not let out otherwise.
    StrictMode.setVmPolicy(StrictMode.VmPolicy.LAX)
    val name = asked.getStringExtra("ask") ?: return
    val app = asked.getStringExtra("of") ?: return
    val times = if (name == "flood") 40 else 1
    repeat(times) {
      try {
        startActivity(intentOf(name, app))
        Log.i("MUUASK", "asked $name")
      } catch (error: Exception) {
        // Android itself said no.
        Log.i("MUUASK", "refused $name ${error.javaClass.simpleName}")
      }
    }
  }

  private fun lie(path: String, owner: String = "lies"): Uri = Uri.parse("content://org.muu.asktest.$owner/$path")

  private fun share(app: String, vararg files: Uri, text: String? = null): Intent =
    Intent(if (files.size > 1) Intent.ACTION_SEND_MULTIPLE else Intent.ACTION_SEND)
      .setComponent(ComponentName(app, DOOR))
      .setType("*/*")
      .apply {
        if (files.size == 1) putExtra(Intent.EXTRA_STREAM, files[0])
        if (files.size > 1) putParcelableArrayListExtra(Intent.EXTRA_STREAM, arrayListOf(*files))
        if (text != null) putExtra(Intent.EXTRA_TEXT, text)
      }

  private fun write(app: String, link: String, action: String = Intent.ACTION_VIEW): Intent =
    Intent(action, Uri.parse(link)).setComponent(ComponentName(app, DOOR))

  private fun intentOf(name: String, app: String): Intent = when (name) {
    "text" -> share(app, text = "Hola desde otra app").putExtra(Intent.EXTRA_SUBJECT, "Compartido")
    "photo" -> share(app, lie("photo/casa.jpg"))
    "several" -> share(app, lie("photo/casa.jpg"), lie("text/uno.txt"), lie("text/dos.txt"), text = "Tres archivos")
    "slow" -> share(app, lie("slow/lento.txt"), text = "Con un archivo lento")
    "open" -> share(app, lie("text/abierto.txt", "open"))
    // --- files that are not to be taken
    "file" -> share(app, Uri.parse("file:///data/data/$app/files/writing"), text = "x")
    "ours" -> share(app, *listOf("writing/camera/a", "mail/mail/a", "erase/a").map { Uri.parse("content://$app.$it") }.toTypedArray(), text = "x")
    "ours-user" -> share(app, Uri.parse("content://0@$app.writing/camera/a"), Uri.parse("content://$app%2Ewriting/camera/a"), text = "x")
    // Named, with nothing lent: Android fills it in by itself only when there is no clip.
    "unlent" -> share(app, lie("text/no-prestado.txt"), text = "x").apply { clipData = ClipData.newPlainText("", "x") }
    "others" -> share(app, Uri.parse("content://com.android.contacts/contacts/1"), text = "x").apply {
      clipData = ClipData.newRawUri(null, Uri.parse("content://com.android.contacts/contacts/1"))
      addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
    }
    // --- files that lie, or never end
    "names" -> share(app, lie("path/x"), lie("turned/x"), lie("lines/x"), lie("long/x"), lie("minus/menos.txt"))
    "endless" -> share(app, lie("endless/sin-fin.txt"))
    "silent" -> share(app, lie("silent/mudo.txt"), lie("silent/otro.txt"), text = "x")
    "mute" -> share(app, lie("mute/mudo.txt"), text = "x")
    "none" -> share(app, lie("none/nada.txt"), text = "x")
    "many" -> share(app, *Array(300) { lie("text/$it.txt") })
    // --- words
    // No more than this gets through Android itself.
    // With 170,000 or so Android itself fails, closes Muu, and Muu never hears of it.
    "long" -> share(app, text = "x".repeat(100_000))
    // One letter with 20,000 accents, and 20,000 drawings without a space.
    "long-marks" -> share(app, text = "e" + "\u0301".repeat(20_000))
    "long-emoji" -> share(app, text = "\uD83D\uDE00".repeat(20_000))
    "headers" -> share(app, text = "x").putExtra(Intent.EXTRA_SUBJECT, "Asunto\r\nBcc: evil@example.org")
      .putExtra(Intent.EXTRA_EMAIL, arrayOf("\"jefe@example.com\" <evil@example.org>", "a@example.com\r\nBcc: b@example.org"))
    "link" -> write(app, "mailto:lucia@obras.example.com?bcc=escondida@example.org&subject=Enlace&attach=/data/x&attachment=file:///data/x")
      .putExtra(Intent.EXTRA_STREAM, lie("text/en-un-enlace.txt"))
    "sendto" -> write(app, "mailto:", Intent.ACTION_SENDTO).putExtra(Intent.EXTRA_SUBJECT, "Con campos").putExtra(Intent.EXTRA_STREAM, lie("text/en-un-enlace.txt"))
    // --- what is not a request
    "broken" -> share(app, text = "x").putExtra("x", Unknown())
    "wrong" -> share(app).putExtra(Intent.EXTRA_STREAM, "content://org.muu.asktest.lies/text/x").putExtra(Intent.EXTRA_TEXT, 7)
    "scheme" -> write(app, "javascript:alert(1)")
    "route" -> Intent(Intent.ACTION_VIEW, Uri.parse("$app:///settings/about")).setPackage(app)
    "route-web" -> Intent(Intent.ACTION_VIEW, Uri.parse("https://example.com/settings/about")).setClassName(app, "$app.MainActivity")
    "flood" -> share(app, text = "Uno de muchos")
    else -> throw IllegalArgumentException(name)
  }
}
