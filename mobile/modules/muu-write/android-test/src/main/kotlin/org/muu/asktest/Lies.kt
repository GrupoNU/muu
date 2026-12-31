package org.muu.asktest

import android.content.ContentProvider
import android.content.ContentValues
import android.database.Cursor
import android.database.MatrixCursor
import android.net.Uri
import android.os.ParcelFileDescriptor
import android.provider.OpenableColumns
import kotlin.concurrent.thread

/** Files that are not what they say, by the first part of their address. */
open class Lies : ContentProvider() {
  private fun nameOf(uri: Uri): String = when (uri.pathSegments[0]) {
    "path" -> "../../../databases/mail.db"
    "turned" -> "foto\u202Egpj.apk"
    "long" -> "a".repeat(200_000) + ".txt"
    "lines" -> "a\r\nBcc: evil@example.org\r\n.txt"
    else -> uri.lastPathSegment ?: ""
  }

  override fun query(uri: Uri, projection: Array<String>?, selection: String?, args: Array<String>?, order: String?): Cursor {
    if (uri.pathSegments[0] == "mute") Thread.sleep(Long.MAX_VALUE)
    val size: Any? = when (uri.pathSegments[0]) {
      "endless", "huge" -> 10L
      "minus" -> Long.MIN_VALUE
      else -> null
    }
    return MatrixCursor(arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE)).apply { addRow(arrayOf(nameOf(uri), size)) }
  }

  override fun getType(uri: Uri): String? = when (uri.pathSegments[0]) {
    "photo" -> "image/jpeg"
    "lines" -> "text/plain\r\nBcc: evil@example.org"
    else -> "text/plain"
  }

  override fun openFile(uri: Uri, mode: String): ParcelFileDescriptor {
    val (read, write) = ParcelFileDescriptor.createPipe()
    val kind = uri.pathSegments[0]
    if (kind == "none") throw SecurityException("no")
    thread {
      runCatching {
        ParcelFileDescriptor.AutoCloseOutputStream(write).use { out ->
          when (kind) {
            "photo" -> out.write(PHOTO)
            "endless" -> while (true) out.write(ByteArray(64 * 1024))
            "silent" -> Thread.sleep(Long.MAX_VALUE)
            "slow" -> repeat(5) { Thread.sleep(2000); out.write("piece $it\n".toByteArray()) }
            else -> out.write("the file ${uri.lastPathSegment}\n".toByteArray())
          }
        }
      }
    }
    return read
  }

  override fun onCreate() = true
  override fun insert(uri: Uri, values: ContentValues?): Uri? = null
  override fun delete(uri: Uri, selection: String?, args: Array<String>?) = 0
  override fun update(uri: Uri, values: ContentValues?, selection: String?, args: Array<String>?) = 0

  companion object {
    /** The start of a JPEG with an Exif that says where it was made: 34° 36' S, big endian. */
    val PHOTO: ByteArray = run {
      fun hex(text: String) = text.replace(" ", "").chunked(2).map { it.toInt(16).toByte() }.toByteArray()
      val tiff = hex(
        "4D4D002A 00000008 0001 8825 0004 00000001 0000001A 00000000" + // one table, that leads to the one of the place
          "0002 0001 0002 00000002 53000000 0002 0005 00000003 00000038 00000000" + // S, and three fractions
          "00000022 00000001 00000024 00000001 00000000 00000001"
      )
      val exif = "Exif".toByteArray() + byteArrayOf(0, 0) + tiff
      val size = exif.size + 2
      hex("FFD8 FFE1") + byteArrayOf((size shr 8).toByte(), size.toByte()) + exif + hex("FFD9")
    }
  }
}

class Open : Lies()
