package expo.modules.muustore.folder

import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.io.RandomAccessFile
import java.nio.ByteBuffer
import java.security.GeneralSecurityException
import javax.crypto.Cipher
import javax.crypto.Mac
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec

private const val FOLDER = "files"
private const val SALT = 32
private const val TAG = 16
private const val VERSION: Byte = 1

/**
 * What messages bring, sealed one by one (docs/specs/L2-mobile-store.md §5.5).
 *
 * A file is a salt and blocks of [BLOCK] bytes, each with AES-256-GCM. Each file has a key of
 * its own, that comes from the account's and the salt, so the number of a block can be its
 * nonce. A block says its number, whether it is the last and what the file is: one that was
 * cut, shuffled or put in the place of another does not open.
 *
 * It only adds at the end, and never makes the folder of an account: what was still arriving
 * when an order erased it brings nothing back.
 */
class SealedFiles(private val root: File, private val random: (Int) -> ByteArray) {
  /** The first block, number 0, makes the file. All of them have [BLOCK] bytes but the last. */
  fun add(account: String, name: String, key: ByteArray, about: String, number: Int, bytes: ByteArray, last: Boolean) {
    if (number < 0 || bytes.size > BLOCK || (!last && bytes.size != BLOCK)) throw IOException("Not a block")
    val file = at(account, name)
    if (number == 0) {
      val folder = file.parentFile!!
      // Not mkdirs: the folder of the account is of whoever opened it.
      if (!folder.isDirectory && !folder.mkdir() && !folder.isDirectory) throw IOException("The account is not here")
      if (!file.createNewFile()) throw IOException("There is a file with that name")
      FileOutputStream(file).use { it.write(random(SALT)) }
    }
    // It is not made again if it was erased meanwhile.
    if (!file.isFile) throw IOException("The file is gone")
    RandomAccessFile(file, "rw").use {
      if (it.length() != placeOf(number)) {
        // Opening makes one that was erased a moment ago. Every file of ours has a salt from its first moment.
        if (it.length() == 0L) file.delete()
        throw IOException("Not the next block")
      }
      val sealed = cipher(Cipher.ENCRYPT_MODE, it, key, about, number, last).doFinal(bytes)
      it.seek(placeOf(number))
      it.write(sealed)
      if (last) it.fd.sync()
    }
  }

  /** How many blocks a file has. 0 when it is not here, or cannot be one of these. */
  fun blocks(account: String, name: String): Int {
    val rest = at(account, name).length() - SALT
    val part = rest % (BLOCK + TAG)
    if (rest <= 0 || (part in 1 until TAG)) return 0
    return ((rest + BLOCK + TAG - 1) / (BLOCK + TAG)).toInt()
  }

  /** Throws for anything that is not what was sealed. */
  fun read(account: String, name: String, key: ByteArray, about: String, number: Int): ByteArray {
    val count = blocks(account, name)
    if (number !in 0 until count) throw IOException("There is no such block")
    RandomAccessFile(at(account, name), "r").use {
      val sealed = ByteArray(minOf(it.length() - placeOf(number), (BLOCK + TAG).toLong()).toInt())
      val cipher = cipher(Cipher.DECRYPT_MODE, it, key, about, number, number == count - 1)
      it.seek(placeOf(number))
      it.readFully(sealed)
      try {
        return cipher.doFinal(sealed)
      } catch (error: GeneralSecurityException) {
        throw IOException("The file is not what was kept", error)
      }
    }
  }

  /** True when it is not here any more. */
  fun erase(account: String, name: String): Boolean = at(account, name).let { it.delete() || !it.exists() }

  fun names(account: String): List<String> {
    val folder = folderOf(account)
    if (!folder.exists()) return emptyList()
    return folder.list()?.toList() ?: throw IOException("The folder cannot be read")
  }

  private fun placeOf(number: Int) = SALT + number.toLong() * (BLOCK + TAG)

  private fun cipher(mode: Int, file: RandomAccessFile, key: ByteArray, about: String, number: Int, last: Boolean): Cipher {
    if (key.size != Keys.SIZE) throw IOException("Not a key")
    val salt = ByteArray(SALT)
    file.seek(0)
    file.readFully(salt)
    val own = Mac.getInstance("HmacSHA256").run {
      init(SecretKeySpec(key, "HmacSHA256"))
      doFinal(salt)
    }
    return Cipher.getInstance("AES/GCM/NoPadding").apply {
      init(mode, SecretKeySpec(own, "AES"), GCMParameterSpec(8 * TAG, ByteBuffer.allocate(12).putInt(8, number).array()))
      updateAAD(byteArrayOf(VERSION, if (last) 1 else 0) + about.toByteArray())
    }
  }

  private fun at(account: String, name: String): File {
    if (!NAME.matches(name)) throw IOException("Not a name")
    return File(folderOf(account), name)
  }

  /** Not a link to somewhere else: what erases takes the link, and not what it points to. */
  private fun folderOf(account: String): File {
    val folder = File(inside(account), FOLDER)
    if (folder.canonicalFile != folder) throw IOException("Not our folder")
    return folder
  }

  /** The folder of an account in a store, and nothing else: root/store/account. */
  private fun inside(account: String): File {
    val folder = File(account).canonicalFile
    if (folder.parentFile?.parentFile != root.canonicalFile || folder.parentFile!!.name.startsWith(".")) throw IOException("Not the folder of an account")
    return folder
  }

  companion object {
    const val BLOCK = 64 * 1024
    private val NAME = Regex("[A-Za-z0-9_-]{1,64}")
  }
}
