package expo.modules.muuwrite

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.AtomicFile
import androidx.core.content.FileProvider
import java.io.File
import java.io.IOException
import java.io.RandomAccessFile
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

private const val KEYSTORE = "AndroidKeyStore"
private const val PREFIX = "muu.writing."
private const val CIPHER = "AES/GCM/NoPadding"
private const val TAG_BITS = 128
private const val PIECE = 256 * 1024

/** The same as in src/compose/photoPlace.ts. */
private const val MOST_HITS = 4096

/**
 * The files to attach of an account whose mail is kept on the phone: in the folder of that
 * account, so that they go where its writing goes (docs/specs/L2-mobile-store.md §4.1). It
 * is the only part of those folders that this module reaches.
 */
private val OUTGOING = Regex("""mail/((?:\.aside/)?[A-Za-z0-9_-]{1,64}/[a-z0-9_=-]{1,80})/outgoing(?:/.*)?""")

/** Lends one empty file to the camera app, for it to leave the picture there. It knows no other folder. */
class WritingFileProvider : FileProvider()

/**
 * What somebody is writing: one folder for each sign-in, that Android does not
 * empty by itself and no backup takes.
 *
 * Text is sealed with a key of its folder that never leaves the phone's security
 * hardware. Without that key, which goes with the folder, what a disk may keep of
 * an erased file says nothing. The files to attach are not sealed: they live there
 * for as long as they take to be sent.
 */
internal class WritingFiles(private val context: Context) {
  private val root get() = File(context.filesDir, "writing").apply { mkdirs() }
  private val mail get() = File(context.noBackupFilesDir, "mail")
  private val keystore: KeyStore by lazy { KeyStore.getInstance(KEYSTORE).apply { load(null) } }

  /** A path that stays inside, whatever it is made of. */
  fun file(path: String): File {
    val account = accountOf(path) ?: return inside(root, path)
    val rest = path.substringAfter("/outgoing").trim('/')
    return File(account, "outgoing").let { if (rest.isEmpty()) it.canonicalFile else inside(it, rest) }
  }

  /** The folder of an account, when the path is in one. */
  private fun accountOf(path: String): File? = OUTGOING.matchEntire(path)?.let { File(mail, it.groupValues[1]) }

  /**
   * Makes the folder where a file goes. Never the one of an account: when it is not there
   * it was erased, and a file that arrives late must not bring it back.
   */
  fun makeRoom(path: String): File {
    val file = file(path)
    val account = accountOf(path)?.canonicalFile
    if (account == null) {
      file.parentFile?.mkdirs()
      return file
    }
    if (!account.isDirectory) throw IOException("The account is not on this phone")
    val folders = generateSequence(file.parentFile) { it.parentFile }.takeWhile { it != account }.toList().asReversed()
    for (folder in folders) if (!folder.mkdir() && !folder.isDirectory) throw IOException("The folder could not be made")
    return file
  }

  private fun inside(parent: File, path: String): File {
    val folder = parent.canonicalFile
    val file = File(folder, path).canonicalFile
    if (!file.path.startsWith(folder.path + File.separator)) throw IOException("Outside of the folder")
    return file
  }

  fun seal(path: String, text: String) {
    // Text of an account with a folder of its own goes to its database.
    if (accountOf(path) != null) throw IOException("Only files go there")
    val file = makeRoom(path)
    val cipher = Cipher.getInstance(CIPHER).apply {
      init(Cipher.ENCRYPT_MODE, key(path) ?: newKey(path))
      updateAAD(path.toByteArray())
    }
    val sealed = cipher.doFinal(text.toByteArray())
    // The new one whole and on the disk, or the old one as it was.
    val atomic = AtomicFile(file)
    val out = atomic.startWrite()
    try {
      out.write(cipher.iv.size)
      out.write(cipher.iv)
      out.write(sealed)
      atomic.finishWrite(out)
    } catch (error: Throwable) {
      atomic.failWrite(out)
      throw error
    }
  }

  fun unseal(path: String): String? {
    val file = file(path)
    val bytes = try {
      AtomicFile(file).readFully()
    } catch (_: java.io.FileNotFoundException) {
      return null
    }
    val key = key(path) ?: throw IOException("The key is gone")
    if (bytes.isEmpty() || bytes.size < 1 + bytes[0]) throw IOException("The file is damaged")
    val end = 1 + bytes[0]
    return Cipher.getInstance(CIPHER).run {
      init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(TAG_BITS, bytes, 1, end - 1))
      updateAAD(path.toByteArray())
      String(doFinal(bytes, end, bytes.size - end))
    }
  }

  /** One for each folder right inside, which is one for each sign-in. */
  private fun alias(path: String) = PREFIX + path.substringBefore('/')

  private fun key(path: String): SecretKey? = keystore.getKey(alias(path), null) as? SecretKey

  private fun newKey(path: String): SecretKey =
    KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, KEYSTORE).run {
      init(
        KeyGenParameterSpec.Builder(alias(path), KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
          .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
          .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
          .setKeySize(256)
          .build()
      )
      generateKey()
    }

  /**
   * The names right inside a folder. A write cut short leaves files of its own: up
   * to Android 10 the good one waits under another name, and it may be the only one.
   */
  fun list(path: String): List<String> =
    (if (path.isEmpty()) root else file(path)).list().orEmpty()
      .filterNot { it.endsWith(".new") }
      .map { it.removeSuffix(".bak") }
      .distinct()

  /** True when nothing is left of it, nor of its key when it is a whole folder of a sign-in. */
  fun erase(path: String): Boolean {
    val file = file(path)
    AtomicFile(file).delete()
    file.deleteRecursively()
    if ('/' in path) return !file.exists()
    // The key even if a file resists: what stays cannot be read any more.
    keystore.deleteEntry(alias(path))
    return !file.exists() && !keystore.containsAlias(alias(path))
  }

  fun move(from: String, to: String) {
    val target = makeRoom(to)
    if (!file(from).renameTo(target)) throw IOException("The file could not be put in its place")
  }

  /**
   * Where these are in a file, as which one and where, one after the other and in
   * order. Bytes go to and from JavaScript as text, one character for each.
   */
  fun search(path: String, texts: List<String>): List<Double> {
    val wanted = texts.map { it.toByteArray(Charsets.ISO_8859_1) }
    val longest = wanted.maxOf { it.size }
    // Most bytes start none of them.
    val starting = Array(256) { first -> wanted.indices.filter { wanted[it][0].toInt() and 0xff == first }.toIntArray() }
    val found = ArrayList<Double>()
    file(path).inputStream().use { input ->
      val bytes = ByteArray(PIECE + longest)
      var kept = 0
      var before = 0L
      while (true) {
        val count = input.read(bytes, kept, PIECE)
        val end = kept + maxOf(count, 0)
        // One that begins near the end may go on in the next piece.
        val last = if (count < 0) end else end - longest + 1
        var at = 0
        while (at < last) {
          for (which in starting[bytes[at].toInt() and 0xff]) {
            val text = wanted[which]
            if (at + text.size <= end && text.indices.all { bytes[at + it] == text[it] }) {
              found.add(which.toDouble())
              found.add((before + at).toDouble())
              if (found.size >= 2 * MOST_HITS) return found
            }
          }
          at += 1
        }
        if (count < 0) return found
        bytes.copyInto(bytes, 0, at, end)
        before += at
        kept = end - at
      }
    }
  }

  fun read(path: String, at: Long, length: Int): String =
    RandomAccessFile(file(path), "r").use {
      val bytes = ByteArray(length)
      it.seek(at)
      it.readFully(bytes)
      String(bytes, Charsets.ISO_8859_1)
    }

  /** Over what there is. A file never gets longer by this. */
  fun write(path: String, at: Long, bytes: String) =
    RandomAccessFile(file(path), "rw").use {
      if (at < 0 || at + bytes.length > it.length()) throw IOException("Outside of the file")
      it.seek(at)
      it.write(bytes.toByteArray(Charsets.ISO_8859_1))
    }

  fun size(path: String): Long = file(path).let { if (it.isFile) it.length() else -1 }
}
