package expo.modules.muustore

import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyPermanentlyInvalidatedException
import android.security.keystore.KeyProperties
import expo.modules.muustore.folder.Hardware
import expo.modules.muustore.folder.KeyMissing
import expo.modules.muustore.folder.KeyWrong
import java.security.KeyStore
import javax.crypto.AEADBadTagException
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

private const val KEYSTORE = "AndroidKeyStore"
private const val PREFIX = "muu.store."
private const val CIPHER = "AES/GCM/NoPadding"
private const val TAG_BITS = 128
private const val IV_BYTES = 12

/**
 * One key for each store, in the TEE. They ask for no fingerprint and no unlocking: a
 * notification needs the store with the phone locked, and a key tied to a finger is lost
 * when another one is added. Not in StrongBox: it is needed at every start, and when it
 * fails nothing can be sent (docs/specs/L2-mobile-store.md §5, D-8).
 */
internal class PhoneKeys : Hardware {
  private var opened: KeyStore? = null

  private val keystore: KeyStore
    get() = opened ?: KeyStore.getInstance(KEYSTORE).apply { load(null) }.also { opened = it }

  override fun again() {
    opened = null
  }

  override fun names(): List<String> =
    keystore.aliases().toList().filter { it.startsWith(PREFIX) }.map { it.removePrefix(PREFIX) }

  override fun create(name: String) {
    KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, KEYSTORE).run {
      init(
        KeyGenParameterSpec.Builder(PREFIX + name, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
          .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
          .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
          .setKeySize(256)
          .build()
      )
      generateKey()
    }
  }

  override fun delete(name: String) = keystore.deleteEntry(PREFIX + name)

  private fun key(name: String): SecretKey {
    // Two questions: a Keystore that fails on the second one has the key, and says so.
    if (!keystore.containsAlias(PREFIX + name)) throw KeyMissing()
    return keystore.getKey(PREFIX + name, null) as? SecretKey ?: throw IllegalStateException("The key did not come")
  }

  override fun seal(name: String, plain: ByteArray, about: String): ByteArray = Cipher.getInstance(CIPHER).run {
    init(Cipher.ENCRYPT_MODE, key(name))
    updateAAD(about.toByteArray())
    iv + doFinal(plain)
  }

  override fun open(name: String, sealed: ByteArray, about: String): ByteArray = try {
    Cipher.getInstance(CIPHER).run {
      val key = key(name)
      if (sealed.size <= IV_BYTES) throw KeyWrong()
      init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(TAG_BITS, sealed, 0, IV_BYTES))
      updateAAD(about.toByteArray())
      doFinal(sealed, IV_BYTES, sealed.size - IV_BYTES)
    }
  } catch (_: AEADBadTagException) {
    throw KeyWrong()
  } catch (_: KeyPermanentlyInvalidatedException) {
    throw KeyMissing()
  }
}
