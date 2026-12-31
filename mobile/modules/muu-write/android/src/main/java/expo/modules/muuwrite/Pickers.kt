package expo.modules.muuwrite

import android.app.Activity
import android.app.DatePickerDialog
import android.app.TimePickerDialog
import android.content.ActivityNotFoundException
import android.content.ClipData
import android.content.ContentResolver
import android.content.Context
import android.content.Intent
import android.content.res.Configuration
import android.net.Uri
import android.os.Process
import android.provider.MediaStore
import android.provider.OpenableColumns
import android.text.format.DateFormat
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.content.FileProvider
import expo.modules.kotlin.Promise
import expo.modules.kotlin.exception.CodedException
import java.io.IOException
import java.util.Calendar

internal class NoAppException : CodedException("ERR_NO_APP", "No app on this phone does this", null)

internal class TooLargeException : CodedException("ERR_TOO_LARGE", "The file is too large", null)

internal class NoRoomException : CodedException("ERR_NO_ROOM", "This phone has no room left for it", null)

internal class BusyException : CodedException("ERR_BUSY", "Something else is being chosen", null)

private const val PHOTOS = 7301
private const val FILES = 7302
private const val CAMERA = 7303

/** Left free on the phone. Without any, neither it nor what is being written can go on. */
private const val ROOM = 50L * 1024 * 1024

private const val LENT = Intent.FLAG_GRANT_WRITE_URI_PERMISSION or Intent.FLAG_GRANT_READ_URI_PERMISSION

/**
 * An app that offers files could answer with the address of one of OURS, that we can
 * read and nobody else can: the tokens, somebody's mail. Those are never taken,
 * whoever says that the person chose them.
 */
internal fun isOurs(context: Context, uri: Uri): Boolean {
  // Before the "@" there may be a user of the phone. Without an owner, nobody can say.
  val owner = uri.authority?.substringAfterLast('@') ?: return true
  if (owner == context.packageName || owner.startsWith("${context.packageName}.")) return true
  return context.packageManager.resolveContentProvider(owner, 0)?.applicationInfo?.uid == Process.myUid()
}

/** The system's own ways to choose a file, a picture or a moment. None needs a permission. */
internal class Pickers(private val files: WritingFiles) {
  private val photos = ActivityResultContracts.PickMultipleVisualMedia()
  private val documents = ActivityResultContracts.OpenMultipleDocuments()
  private var waiting: Pair<Int, Promise>? = null

  /** What the camera can write to now. */
  private var lent: Uri? = null

  fun pickPhotos(activity: Activity, promise: Promise) =
    start(activity, PHOTOS, promise) {
      photos.createIntent(activity, PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageAndVideo))
    }

  fun pickFiles(activity: Activity, promise: Promise) =
    start(activity, FILES, promise) {
      documents.createIntent(activity, arrayOf("*/*")).addCategory(Intent.CATEGORY_OPENABLE)
    }

  /**
   * The camera app leaves the picture in our file. The caller knows its path: if
   * the system closes this app meanwhile, the picture is there all the same.
   */
  fun takePhoto(activity: Activity, path: String, promise: Promise) =
    start(activity, CAMERA, promise) {
      val file = files.file(path)
      file.parentFile?.mkdirs()
      val uri = FileProvider.getUriForFile(activity, "${activity.packageName}.writing", file)
      lent = uri
      Intent(MediaStore.ACTION_IMAGE_CAPTURE)
        .putExtra(MediaStore.EXTRA_OUTPUT, uri)
        .addFlags(LENT)
        .apply { clipData = ClipData.newRawUri(null, uri) }
    }

  private fun start(activity: Activity, code: Int, promise: Promise, intent: () -> Intent) {
    // The answer to one that is no longer awaited never comes.
    waiting?.second?.reject(BusyException())
    waiting = code to promise
    try {
      @Suppress("DEPRECATION")
      activity.startActivityForResult(intent(), code)
    } catch (_: ActivityNotFoundException) {
      waiting = null
      promise.reject(NoAppException())
    }
  }

  fun answer(context: Context, code: Int, result: Int, data: Intent?) {
    if (code == CAMERA) takeBack(context)
    val (expected, promise) = waiting ?: return
    if (code != expected) return
    waiting = null
    val chosen = when (code) {
      PHOTOS -> photos.parseResult(result, data)
      FILES -> documents.parseResult(result, data)
      else -> return promise.resolve(result == Activity.RESULT_OK)
    }
    promise.resolve(chosen.filter { isTheirs(context, it) }.map { describe(context.contentResolver, it) })
  }

  /** The camera has done its part. Not every one lets go of the address when it closes. */
  private fun takeBack(context: Context) {
    lent?.let { context.revokeUriPermission(it, LENT) }
    lent = null
  }

  private fun isTheirs(context: Context, uri: Uri): Boolean = uri.scheme == ContentResolver.SCHEME_CONTENT && !isOurs(context, uri)

  /** What whoever offers it says of it. */
  fun describe(resolver: ContentResolver, uri: Uri): Map<String, Any> {
    var name = ""
    var size = -1L
    runCatching {
      resolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE), null, null, null)?.use {
        if (it.moveToFirst()) {
          name = it.getString(0) ?: ""
          if (!it.isNull(1)) size = it.getLong(1)
        }
      }
    }
    val type = runCatching { resolver.getType(uri) }.getOrNull() ?: "application/octet-stream"
    return mapOf("uri" to uri.toString(), "name" to name, "type" to type, "size" to size.toDouble())
  }

  /** Copies what somebody chose, up to a size. Returns the one it has. */
  fun copyIn(context: Context, address: String, path: String, most: Double): Long {
    val uri = Uri.parse(address)
    if (!isTheirs(context, uri)) throw IOException("Not a file of another app")
    val file = files.file(path)
    file.parentFile?.mkdirs()
    // Whatever size it says that it has: whoever offers it may never stop.
    val room = (file.parentFile?.usableSpace ?: 0L) - ROOM
    var written = 0L
    try {
      val source = context.contentResolver.openInputStream(uri) ?: throw IOException("Nothing there")
      source.use { input ->
        file.outputStream().use { output ->
          val piece = ByteArray(64 * 1024)
          while (true) {
            val count = input.read(piece)
            if (count < 0) break
            written += count
            if (written > most) throw TooLargeException()
            if (written > room) throw NoRoomException()
            output.write(piece, 0, count)
          }
        }
      }
    } catch (error: Throwable) {
      file.delete()
      throw error
    }
    return written
  }

  /** A day and then an hour, in the system's own dialogs. Null when the person goes back on it. */
  fun pickMoment(activity: Activity, start: Double, promise: Promise) {
    val moment = Calendar.getInstance().apply { timeInMillis = start.toLong() }
    val night = activity.resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK
    // The phone's own look, and not that of the libraries this app is built with.
    val theme =
      if (night == Configuration.UI_MODE_NIGHT_YES) android.R.style.Theme_DeviceDefault_Dialog_Alert
      else android.R.style.Theme_DeviceDefault_Light_Dialog_Alert
    val date = DatePickerDialog(
      activity,
      theme,
      { _, year, month, day ->
        var chosen = false
        val time = TimePickerDialog(
          activity,
          theme,
          { _, hour, minute ->
            chosen = true
            moment.set(year, month, day, hour, minute, 0)
            moment.set(Calendar.MILLISECOND, 0)
            promise.resolve(moment.timeInMillis.toDouble())
          },
          moment.get(Calendar.HOUR_OF_DAY),
          moment.get(Calendar.MINUTE),
          DateFormat.is24HourFormat(activity)
        )
        time.setOnDismissListener { if (!chosen) promise.resolve(null) }
        time.show()
      },
      moment.get(Calendar.YEAR),
      moment.get(Calendar.MONTH),
      moment.get(Calendar.DAY_OF_MONTH)
    )
    date.datePicker.minDate = System.currentTimeMillis() - 1000
    date.setOnCancelListener { promise.resolve(null) }
    date.show()
  }
}
