package expo.modules.muumail

import android.content.ActivityNotFoundException
import android.content.ClipData
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.util.Log
import android.webkit.MimeTypeMap
import androidx.core.content.FileProvider
import expo.modules.kotlin.exception.CodedException
import expo.modules.muumail.clear.ClearFiles
import expo.modules.muumail.webview.isOpened
import java.io.File

/**
 * What a message brought and somebody asked to see: one folder for each sign-in,
 * inside the app's private storage, that Android may also empty when it needs to.
 */
internal fun mailFolder(context: Context) = File(context.cacheDir, "mail").apply { mkdirs() }

private fun clearFiles(context: Context) = ClearFiles(mailFolder(context), System::currentTimeMillis)

/**
 * Lends one file at a time, for reading, to the app the person chose.
 *
 * Android makes it when the process starts, whatever starts it and before any JavaScript, so
 * here is where what the last one left in clear goes.
 */
class MailFileProvider : FileProvider() {
  override fun onCreate(): Boolean {
    try {
      context?.let { clearFiles(it).clean(0) }
    } catch (error: Exception) {
      // The app tries again as it opens. Without the reason's own words: they may name files.
      Log.w("MuuMail", "What was left in clear could not go yet (${error.javaClass.simpleName})")
    }
    return super.onCreate()
  }
}

internal class NoAppException : CodedException("ERR_NO_APP", "No app on this phone opens this file", null)

/** A page, a drawing with a program, a certificate, or something nobody thought of. */
internal class OnlySharedException : CodedException("ERR_ONLY_SHARED", "This kind of file is shared, and not opened", null)

internal class MailFiles(private val context: Context) {
  val clear = clearFiles(context)

  fun open(path: String, declared: String) {
    val type = typeOf(path, declared)
    // Before it is lent: what is not opened has no reason to stay.
    if (!isOpened(clear.at(path).extension, type)) throw OnlySharedException()
    val uri = lend(path)
    val intent = Intent(Intent.ACTION_VIEW)
      .setDataAndType(uri, type)
      .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
    try {
      context.startActivity(intent)
    } catch (_: ActivityNotFoundException) {
      throw NoAppException()
    }
  }

  fun share(path: String, declared: String) {
    val known = typeOf(path, declared)
    val uri = lend(path)
    // What is not opened here does not say what it is to who takes it, either.
    val type = if (isOpened(clear.at(path).extension, known)) known else "application/octet-stream"
    val intent = Intent(Intent.ACTION_SEND)
      .setType(type)
      .putExtra(Intent.EXTRA_STREAM, uri)
      .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
      .apply { clipData = ClipData.newRawUri(null, uri) }
    context.startActivity(
      Intent.createChooser(intent, null)
        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        // Not to this same app, that takes no file of its own from outside (DoorActivity.kt). A message is passed on with Forward.
        .putExtra(Intent.EXTRA_EXCLUDE_COMPONENTS, arrayOf(ComponentName(context, "expo.modules.muuwrite.DoorActivity")))
    )
  }

  /**
   * The type is the one of the file's name, as Android itself will take it. The
   * sender's word counts only for a name without one, and never for what is
   * installed or run.
   */
  private fun typeOf(path: String, declared: String): String =
    MimeTypeMap.getSingleton().getMimeTypeFromExtension(clear.at(path).extension.lowercase())
      ?: declared.lowercase().takeIf { SAFE.matches(it) }
      ?: "application/octet-stream"

  private fun lend(path: String) = FileProvider.getUriForFile(context, "${context.packageName}.mail", clear.lend(path))

  private companion object {
    val SAFE = Regex("(?:image|audio|video)/[a-z0-9.+-]+|text/(?:plain|csv|calendar)|application/pdf")
  }
}
