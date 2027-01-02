package expo.modules.muupush

import android.annotation.SuppressLint
import android.content.Context
import android.content.SharedPreferences
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyPermanentlyInvalidatedException
import android.security.keystore.KeyProperties
import android.system.ErrnoException
import android.system.Os
import android.system.OsConstants
import expo.modules.muupush.core.Acts
import expo.modules.muupush.core.Base64Url
import expo.modules.muupush.core.Renewal
import expo.modules.muupush.core.Seal
import expo.modules.muupush.core.Shelf
import expo.modules.muupush.core.Subscriptions
import expo.modules.muupush.core.WebPush
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.security.KeyStore
import java.security.SecureRandom
import javax.crypto.AEADBadTagException
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/** Everything of the notices that is of this phone, once for the process. */
class Push private constructor(context: Context) {
  private val root = File(context.noBackupFilesDir, "push")
  private val random = SecureRandom()
  val subscriptions = Subscriptions(FileShelf(File(root, "subscriptions")), KeystoreSeal("sub."), { newName() }) { WebPush.makeKeys(random) }
  val acts = Acts(FileShelf(File(root, "acts")), KeystoreSeal("box."))
  val notices = Notices(context)
  /**
   * Whoever looks up an account and then puts something of it on the screen holds this, and so
   * does whoever takes one away: nothing is shown of one that just left.
   */
  val turn = Any()
  /** What is not of anybody. */
  val settings: SharedPreferences = context.getSharedPreferences("muu.push", Context.MODE_PRIVATE)

  /** When the app has to look at its subscriptions: [Renewal]. */
  var renewAt: Long
    get() = settings.getLong("renewAt", Renewal.NEVER)
    set(day) = settings.edit().putLong("renewAt", day).apply()

  /** When somebody used the app last. */
  var usedAt: Long
    get() = settings.getLong("usedAt", 0)
    set(time) = settings.edit().putLong("usedAt", time).apply()

  /** Nobody did in so long that nothing is done by itself any more: its subscriptions and its sessions are left to end. */
  fun isUnused(now: Long): Boolean {
    val used = usedAt
    val last = Renewal.usedBy(used, now)
    if (last != used) usedAt = last
    return !Renewal.isUsed(last, now)
  }

  fun newName(): String = Base64Url.encode(ByteArray(16).also(random::nextBytes))

  companion object {
    @SuppressLint("StaticFieldLeak") // The application's own.
    private var made: Push? = null

    @Synchronized
    fun of(context: Context): Push = made ?: Push(context.applicationContext).also { made = it }
  }
}

private class FileShelf(private val folder: File) : Shelf {
  override fun names(): List<String> {
    if (!folder.exists()) return emptyList()
    val names = folder.list() ?: throw IOException("The folder cannot be read")
    return names.filter { !it.endsWith(NEW) }
  }

  override fun read(name: String): ByteArray? {
    val file = File(folder, name)
    return try {
      Os.lstat(file.path)
      file.readBytes()
    } catch (error: ErrnoException) {
      if (error.errno != OsConstants.ENOENT && error.errno != OsConstants.ENOTDIR) throw IOException(error)
      null
    }
  }

  override fun write(name: String, bytes: ByteArray) {
    folder.mkdirs()
    val fresh = File(folder, name + NEW)
    FileOutputStream(fresh).use {
      it.write(bytes)
      it.fd.sync()
    }
    if (!fresh.renameTo(File(folder, name))) throw IOException("The file could not be put in its place")
    sync()
  }

  override fun delete(name: String) {
    File(folder, name + NEW).delete()
    val file = File(folder, name)
    if (!file.delete() && file.exists()) throw IOException("It could not be deleted")
    sync()
  }

  private fun sync() {
    if (!folder.exists()) return
    try {
      val open = Os.open(folder.path, OsConstants.O_RDONLY, 0)
      try {
        Os.fsync(open)
      } finally {
        Os.close(open)
      }
    } catch (error: ErrnoException) {
      throw IOException(error)
    }
  }

  private companion object {
    const val NEW = ".new"
  }
}

private const val KEYSTORE = "AndroidKeyStore"
private const val TAG_BITS = 128
private const val IV_BYTES = 12

/**
 * Keys that never leave the phone's hardware, and that ask for no unlocking: a notice arrives
 * with the phone in a pocket. Android 7 has nothing in it that does the arithmetic of Web Push
 * inside, so the private half of a subscription is sealed with one of these, and is in memory
 * for as long as opening a notice takes.
 */
private class KeystoreSeal(kind: String) : Seal {
  /** Only these are listed or touched: each module has its own. */
  private val prefix = "muu.push.$kind"
  private val keystore: KeyStore by lazy { KeyStore.getInstance(KEYSTORE).apply { load(null) } }

  private fun keyOf(name: String): SecretKey? = keystore.getKey(prefix + name, null) as? SecretKey

  private fun make(name: String): SecretKey = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, KEYSTORE).run {
    init(
      KeyGenParameterSpec.Builder(prefix + name, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
        .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
        .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
        .setKeySize(256)
        .build()
    )
    generateKey()
  }

  override fun close(name: String, plain: ByteArray): ByteArray = Cipher.getInstance("AES/GCM/NoPadding").run {
    init(Cipher.ENCRYPT_MODE, keyOf(name) ?: make(name))
    updateAAD(name.toByteArray())
    iv + doFinal(plain)
  }

  override fun open(name: String, sealed: ByteArray): ByteArray? {
    val key = keyOf(name) ?: return null
    if (sealed.size <= IV_BYTES) return null
    return try {
      Cipher.getInstance("AES/GCM/NoPadding").run {
        init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(TAG_BITS, sealed, 0, IV_BYTES))
        updateAAD(name.toByteArray())
        doFinal(sealed, IV_BYTES, sealed.size - IV_BYTES)
      }
    } catch (_: AEADBadTagException) {
      null
    } catch (_: KeyPermanentlyInvalidatedException) {
      null
    }
  }

  override fun forget(name: String) = keystore.deleteEntry(prefix + name)

  override fun names(): List<String> = keystore.aliases().toList().filter { it.startsWith(prefix) }.map { it.removePrefix(prefix) }
}
