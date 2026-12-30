package expo.modules.muumail.clear

import java.io.File
import java.io.FileOutputStream
import java.io.IOException

private const val LENT = ".lent"

/**
 * What a message brought, in clear: the WebView draws from here, and other apps open from here.
 * So nothing stays without a reason (docs/specs/L2-mobile-store.md §5.4).
 *
 * There is one reason to keep a file when everything else goes: **it was lent to another app
 * less than [LENT_MS] ago.** Android closes this app as soon as a viewer needs its memory, and
 * the viewer, or the app that somebody is sharing to, asks for the file later. That very question
 * starts the process again, and the first thing it does is to clean. A file already open
 * survives its name anyway; one that is about to be opened does not.
 *
 * Only an order to [erase] does not look at it: whoever leaves takes everything.
 *
 * It uses nothing of Android. Each part has a folder of its own, and the mark is in it.
 */
class ClearFiles(private val folder: File, private val now: () -> Long) {
  fun at(path: String): File {
    val root = folder.canonicalFile
    val file = File(root, path).canonicalFile
    if (!file.path.startsWith(root.path + File.separator)) throw IOException("Outside of the folder")
    return file
  }

  fun write(path: String, bytes: ByteArray, append: Boolean) {
    val file = at(path)
    // Erased under a download that goes on: its next bytes must not bring it back.
    if (append && !file.exists()) throw IOException("The file is gone")
    file.parentFile?.mkdirs()
    FileOutputStream(file, append).use { it.write(bytes) }
  }

  /** Its size, or -1. Somebody is going to use it, so its time begins again. */
  fun use(path: String): Long {
    val file = at(path)
    if (!file.isFile) return -1
    file.setLastModified(now())
    return file.length()
  }

  fun move(from: String, to: String) {
    val target = at(to)
    target.parentFile?.mkdirs()
    if (!at(from).renameTo(target)) throw IOException("The file could not be put in its place")
  }

  /** Before another app hears of it. If this cannot be written, it is not lent. */
  fun lend(path: String): File {
    val file = at(path)
    val mark = File(file.parentFile, LENT)
    mark.writeBytes(ByteArray(0))
    if (!mark.setLastModified(now())) throw IOException("It could not be marked")
    return file
  }

  /** A date that is still to come is of a clock that was wrong, and is no reason. */
  private fun isLent(folder: File): Boolean = File(folder, LENT).let { it.isFile && now() - it.lastModified() in 0 until LENT_MS }

  /** Nobody is drawing it any more. */
  fun release(path: String) {
    val file = at(path)
    val part = file.parentFile ?: return
    if (isLent(part)) return
    file.delete()
    File(part, LENT).delete()
    // Only when there is nothing else in it.
    part.delete()
  }

  /** True when nothing is left of it. */
  fun erase(path: String): Boolean = at(path).let { it.deleteRecursively() && !it.exists() }

  fun names(): List<String> = folder.list()?.toList() ?: emptyList()

  /** Everything not touched since then, but what is lent. With 0, everything but that. */
  fun clean(olderThanMs: Long) {
    clean(folder, if (olderThanMs <= 0) Long.MAX_VALUE else now() - olderThanMs)
  }

  private fun clean(inside: File, limit: Long) {
    if (isLent(inside)) return
    for (file in inside.listFiles().orEmpty()) {
      val isFolder = file.isDirectory && !isLink(file)
      if (isFolder) clean(file, limit)
      if (isFolder && file.list().orEmpty().isNotEmpty()) continue
      if (file.lastModified() <= limit) file.delete()
    }
  }

  /** It is deleted, and not what it points to. */
  private fun isLink(file: File) = File(file.parentFile!!.canonicalFile, file.name) != file.canonicalFile

  companion object {
    /** The person can come back to it for this long. */
    const val LENT_MS = 60 * 60_000L
  }
}
