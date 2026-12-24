package expo.modules.muumail

import android.content.ActivityNotFoundException
import android.content.ClipData
import android.content.Context
import android.content.Intent
import android.webkit.MimeTypeMap
import androidx.core.content.FileProvider
import expo.modules.kotlin.exception.CodedException
import expo.modules.muumail.webview.inside
import expo.modules.muumail.webview.isOpened
import java.io.File

/**
 * What a message brought and somebody asked to see: one folder for each sign-in,
 * inside the app's private storage, that Android may also empty when it needs to.
 */
internal fun mailFolder(context: Context) = File(context.cacheDir, "mail").apply { mkdirs() }

/** Lends one file at a time, for reading, to the app the person chose. */
class MailFileProvider : FileProvider()

internal class NoAppException : CodedException("ERR_NO_APP", "No app on this phone opens this file", null)

/** A page, a drawing with a program, a certificate, or something nobody thought of. */
internal class OnlySharedException : CodedException("ERR_ONLY_SHARED", "This kind of file is shared, and not opened", null)

internal class MailFiles(private val context: Context) {
  private val folder get() = mailFolder(context)

  fun write(path: String, bytes: ByteArray, append: Boolean) {
    val file = inside(folder, path)
    // Erased under a download that goes on: its next bytes must not bring it back.
    if (append && !file.exists()) throw java.io.IOException("The file is gone")
    file.parentFile?.mkdirs()
    java.io.FileOutputStream(file, append).use { it.write(bytes) }
  }

  fun size(path: String): Long = inside(folder, path).let { if (it.isFile) it.length() else -1 }

  fun move(from: String, to: String) {
    val target = inside(folder, to)
    target.parentFile?.mkdirs()
    if (!inside(folder, from).renameTo(target)) throw java.io.IOException("The file could not be put in its place")
  }

  /** True when nothing is left of it. */
  fun erase(path: String): Boolean = inside(folder, path).let { it.deleteRecursively() && !it.exists() }

  fun names(): List<String> = folder.list()?.toList() ?: emptyList()

  /** Everything not touched since then. */
  fun clean(olderThanMs: Double) {
    val limit = System.currentTimeMillis() - olderThanMs
    folder.walkBottomUp().filter { it != folder && it.lastModified() <= limit }.forEach { it.delete() }
  }

  fun open(path: String, declared: String) {
    val (uri, type) = lend(path, declared)
    if (!isOpened(inside(folder, path).extension, type)) throw OnlySharedException()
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
    val (uri, known) = lend(path, declared)
    // What is not opened here does not say what it is to who takes it, either.
    val type = if (isOpened(inside(folder, path).extension, known)) known else "application/octet-stream"
    val intent = Intent(Intent.ACTION_SEND)
      .setType(type)
      .putExtra(Intent.EXTRA_STREAM, uri)
      .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
      .apply { clipData = ClipData.newRawUri(null, uri) }
    context.startActivity(Intent.createChooser(intent, null).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
  }

  /**
   * The type is the one of the file's name, as Android itself will take it. The
   * sender's word counts only for a name without one, and never for what is
   * installed or run.
   */
  private fun lend(path: String, declared: String): Pair<android.net.Uri, String> {
    val file = inside(folder, path)
    val known = MimeTypeMap.getSingleton().getMimeTypeFromExtension(file.extension.lowercase())
    val type = known ?: declared.lowercase().takeIf { SAFE.matches(it) } ?: "application/octet-stream"
    return FileProvider.getUriForFile(context, "${context.packageName}.mail", file) to type
  }

  private companion object {
    val SAFE = Regex("(?:image|audio|video)/[a-z0-9.+-]+|text/(?:plain|csv|calendar)|application/pdf")
  }
}
