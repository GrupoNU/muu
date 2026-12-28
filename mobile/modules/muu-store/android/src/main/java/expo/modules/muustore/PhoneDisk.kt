package expo.modules.muustore

import android.system.ErrnoException
import android.system.Os
import android.system.OsConstants
import expo.modules.muustore.folder.Disk
import java.io.File
import java.io.FileOutputStream
import java.io.IOException

/** The phone's own disk, from one folder down. */
internal class PhoneDisk(private val root: File) : Disk {
  private fun at(path: String) = if (path.isEmpty()) root else File(root, path)

  /** By asking for the thing itself: `File.exists` also says no when it could not ask. */
  override fun exists(path: String): Boolean = try {
    Os.lstat(at(path).path)
    true
  } catch (error: ErrnoException) {
    if (error.errno != OsConstants.ENOENT && error.errno != OsConstants.ENOTDIR) throw IOException(error)
    false
  }

  override fun list(path: String): List<String> =
    at(path).list()?.toList() ?: throw IOException("The folder cannot be read")

  override fun read(path: String): ByteArray? = if (exists(path)) at(path).readBytes() else null

  override fun write(path: String, bytes: ByteArray) {
    val file = at(path)
    val fresh = File(file.path + ".new")
    FileOutputStream(fresh).use {
      it.write(bytes)
      it.fd.sync()
    }
    if (!fresh.renameTo(file)) throw IOException("The file could not be put in its place")
  }

  override fun makeFolder(path: String) {
    val folder = at(path)
    if (!folder.mkdirs() && !folder.isDirectory) throw IOException("The folder could not be made")
  }

  override fun rename(from: String, to: String) {
    if (exists(to)) throw IOException("There is something in that place")
    if (!at(from).renameTo(at(to))) throw IOException("It could not be moved")
  }

  override fun delete(path: String) {
    remove(at(path))
    if (exists(path)) throw IOException("It could not be deleted")
  }

  /** `deleteRecursively` goes into the folder that a link points to. This deletes the link. It goes as far as it can. */
  private fun remove(file: File) {
    try {
      if (OsConstants.S_ISDIR(Os.lstat(file.path).st_mode)) file.listFiles()?.forEach(::remove)
      Os.remove(file.path)
    } catch (_: ErrnoException) {
      // Whoever asked looks if it is gone.
    }
  }

  override fun sync(folder: String) {
    try {
      val open = Os.open(at(folder).path, OsConstants.O_RDONLY, 0)
      try {
        Os.fsync(open)
      } finally {
        Os.close(open)
      }
    } catch (error: ErrnoException) {
      throw IOException(error)
    }
  }
}
