package expo.modules.muudevice

import android.content.pm.PackageManager
import android.net.DnsResolver
import android.os.Build
import android.os.CancellationSignal
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyInfo
import android.security.keystore.KeyProperties
import android.security.keystore.StrongBoxUnavailableException
import android.util.Base64
import androidx.annotation.RequiresApi
import expo.modules.kotlin.Promise
import expo.modules.kotlin.exception.CodedException
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.math.BigInteger
import java.security.KeyFactory
import java.security.KeyPairGenerator
import java.security.KeyStore
import java.security.MessageDigest
import java.security.PrivateKey
import java.security.SecureRandom
import java.security.Signature
import java.security.interfaces.ECPublicKey
import java.security.spec.ECGenParameterSpec

private const val KEYSTORE = "AndroidKeyStore"

/** Only names of ours are listed or touched: other libraries keep keys here too. */
private const val PREFIX = "muu.device."
private const val DNS_TYPE_SRV = 33

internal class KeyMissingException : CodedException("ERR_KEY_MISSING", "There is no such key on this phone", null)

internal class DnsException(code: Int) : CodedException("ERR_DNS", "The system could not ask ($code)", null)

/**
 * What the app needs from the phone and no JavaScript can do: a key that never
 * leaves the security hardware, hashes, randomness and SRV records.
 *
 * Every binary value travels as base64url without padding.
 */
class MuuDeviceModule : Module() {
  private val keystore: KeyStore by lazy { KeyStore.getInstance(KEYSTORE).apply { load(null) } }
  private val random = SecureRandom()

  override fun definition() = ModuleDefinition {
    Name("MuuDevice")

    Function("sha256") { text: String ->
      encode(MessageDigest.getInstance("SHA-256").digest(text.toByteArray(Charsets.UTF_8)))
    }

    Function("random") { bytes: Int -> encode(ByteArray(bytes).also(random::nextBytes)) }

    AsyncFunction("createKey") { name: String ->
      val strongBox = Build.VERSION.SDK_INT >= 28 && appContext.reactContext
        ?.packageManager?.hasSystemFeature(PackageManager.FEATURE_STRONGBOX_KEYSTORE) == true
      if (!strongBox || !createdInStrongBox(name)) generate(name) {}
      describe(name) ?: throw KeyMissingException()
    }

    AsyncFunction("readKey") { name: String -> describe(name) }

    AsyncFunction("sign") { name: String, text: String ->
      val key = keystore.getKey(PREFIX + name, null) as? PrivateKey ?: throw KeyMissingException()
      encode(
        Signature.getInstance("SHA256withECDSA").run {
          initSign(key)
          update(text.toByteArray(Charsets.UTF_8))
          sign()
        }
      )
    }

    AsyncFunction("deleteKey") { name: String -> keystore.deleteEntry(PREFIX + name) }

    AsyncFunction("listKeys") {
      keystore.aliases().toList().filter { it.startsWith(PREFIX) }.map { it.removePrefix(PREFIX) }
    }

    // One DNS message, as it came. Null where the system has no way to ask.
    AsyncFunction("querySrv") { name: String, promise: Promise ->
      if (Build.VERSION.SDK_INT >= 29) query(name, promise) else promise.resolve(null)
    }
  }

  private fun createdInStrongBox(name: String): Boolean =
    if (Build.VERSION.SDK_INT < 28) {
      false
    } else {
      try {
        generate(name) { setIsStrongBoxBacked(true) }
        true
      } catch (_: StrongBoxUnavailableException) {
        // It is there and full, or does not do this curve.
        false
      }
    }

  private fun generate(name: String, extra: KeyGenParameterSpec.Builder.() -> Unit) {
    val spec = KeyGenParameterSpec.Builder(PREFIX + name, KeyProperties.PURPOSE_SIGN)
      .setAlgorithmParameterSpec(ECGenParameterSpec("secp256r1"))
      .setDigests(KeyProperties.DIGEST_SHA256)
      .apply(extra)
      .build()
    KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_EC, KEYSTORE).run {
      initialize(spec)
      generateKeyPair()
    }
  }

  private fun describe(name: String): Map<String, String>? {
    val alias = PREFIX + name
    val public = keystore.getCertificate(alias)?.publicKey as? ECPublicKey ?: return null
    val private = keystore.getKey(alias, null) as? PrivateKey ?: return null
    return mapOf(
      "x" to encode(coordinate(public.w.affineX)),
      "y" to encode(coordinate(public.w.affineY)),
      "storage" to storageOf(private)
    )
  }

  private fun storageOf(key: PrivateKey): String {
    val info = KeyFactory.getInstance(key.algorithm, KEYSTORE).getKeySpec(key, KeyInfo::class.java)
    if (Build.VERSION.SDK_INT >= 31) {
      return when (info.securityLevel) {
        KeyProperties.SECURITY_LEVEL_STRONGBOX -> "strongbox"
        KeyProperties.SECURITY_LEVEL_TRUSTED_ENVIRONMENT,
        KeyProperties.SECURITY_LEVEL_UNKNOWN_SECURE -> "tee"
        else -> "software"
      }
    }
    @Suppress("DEPRECATION")
    return if (info.isInsideSecureHardware) "tee" else "software"
  }

  @RequiresApi(29)
  private fun query(name: String, promise: Promise) {
    DnsResolver.getInstance().rawQuery(
      null,
      name,
      DnsResolver.CLASS_IN,
      DNS_TYPE_SRV,
      DnsResolver.FLAG_EMPTY,
      { it.run() },
      CancellationSignal(),
      object : DnsResolver.Callback<ByteArray> {
        override fun onAnswer(answer: ByteArray, rcode: Int) = promise.resolve(encode(answer))

        override fun onError(error: DnsResolver.DnsException) = promise.reject(DnsException(error.code))
      }
    )
  }
}

private fun encode(bytes: ByteArray): String =
  Base64.encodeToString(bytes, Base64.URL_SAFE or Base64.NO_PADDING or Base64.NO_WRAP)

/** Always 32 bytes: a JWK keeps the leading zeros a BigInteger drops (RFC 7518 §6.2.1.2). */
private fun coordinate(value: BigInteger): ByteArray {
  val raw = value.toByteArray()
  val digits = if (raw.size > 32) raw.copyOfRange(raw.size - 32, raw.size) else raw
  return ByteArray(32 - digits.size) + digits
}
