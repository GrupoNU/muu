package expo.modules.muumail.webview

import java.io.File
import java.io.RandomAccessFile

/** A phone's camera takes 12 or 16 million. Each one is four bytes once drawn. */
internal const val MAX_PIXELS = 17_000_000L

/** All the images of a message together. */
internal const val MAX_MESSAGE_PIXELS = 50_000_000L

/**
 * How many pixels a PNG, JPEG, GIF or WebP says it has; null for anything else.
 *
 * A few kilobytes can ask for gigabytes when they are drawn. This reads a dozen
 * bytes of the header, and no decoder sees the file before.
 */
internal fun pixelsOf(file: File): Long? = try {
  RandomAccessFile(file, "r").use { it.pixels() }
} catch (_: java.io.IOException) {
  // Shorter than its own header.
  null
}

private fun RandomAccessFile.pixels(): Long? {
  val head = ByteArray(12).also(::readFully)
  val text = String(head, Charsets.ISO_8859_1)
  return when {
    text.startsWith("\u0089PNG\r\n\u001a\n") -> {
      seek(12)
      if (word() != "IHDR") null else area(readInt().toLong() and 0xffffffffL, readInt().toLong() and 0xffffffffL)
    }
    text.startsWith("GIF87a") || text.startsWith("GIF89a") -> {
      seek(6)
      gif()
    }
    text.startsWith("RIFF") && text.endsWith("WEBP") -> webp()
    text.startsWith("\u00ff\u00d8\u00ff") -> jpeg()
    else -> null
  }
}

/** The first picture may be larger than the screen it is for, and then the screen grows. */
private fun RandomAccessFile.gif(): Long? {
  val width = little(2)
  val height = little(2)
  val colors = readUnsignedByte()
  skipBytes(2 + if (colors and 0x80 != 0) 3 shl ((colors and 7) + 1) else 0)
  repeat(10_000) {
    when (read()) {
      0x2c -> {
        val left = little(2)
        val top = little(2)
        return area(maxOf(width, left + little(2)), maxOf(height, top + little(2)))
      }
      0x21 -> {
        skipBytes(1)
        var block = readUnsignedByte()
        while (block > 0) {
          skipBytes(block)
          block = readUnsignedByte()
        }
      }
      else -> return null
    }
  }
  return null
}

private fun RandomAccessFile.webp(): Long? {
  val kind = word()
  skipBytes(4)
  return when (kind) {
    "VP8X" -> {
      skipBytes(4)
      area(little(3) + 1, little(3) + 1)
    }
    "VP8L" -> {
      if (read() != 0x2f) return null
      val bits = little(4)
      area((bits and 0x3fff) + 1, ((bits shr 14) and 0x3fff) + 1)
    }
    "VP8 " -> {
      skipBytes(3)
      if (little(3) != 0x2a019dL) return null
      area(little(2) and 0x3fff, little(2) and 0x3fff)
    }
    else -> null
  }
}

/** Goes from mark to mark, up to the first that has the size. */
private fun RandomAccessFile.jpeg(): Long? {
  seek(2)
  repeat(1000) {
    if (read() != 0xff) return null
    var mark = read()
    while (mark == 0xff) mark = read()
    when (mark) {
      in 0xc0..0xcf -> if (mark != 0xc4 && mark != 0xc8 && mark != 0xcc) {
        skipBytes(3)
        val height = readUnsignedShort().toLong()
        return area(readUnsignedShort().toLong(), height)
      }
      0x01, in 0xd0..0xd8 -> return@repeat
      -1, 0xd9, 0xda -> return null
    }
    val length = readUnsignedShort()
    if (length < 2) return null
    seek(filePointer + length - 2)
  }
  return null
}

/** One that says it has none is not one that can be trusted. */
private fun area(width: Long, height: Long): Long? =
  if (width <= 0 || height <= 0) null else if (width > MAX_PIXELS || height > MAX_PIXELS) Long.MAX_VALUE else width * height

private fun RandomAccessFile.word(): String = String(ByteArray(4).also(::readFully), Charsets.ISO_8859_1)

private fun RandomAccessFile.little(bytes: Int): Long {
  var value = 0L
  for (i in 0 until bytes) value = value or (readUnsignedByte().toLong() shl (8 * i))
  return value
}
