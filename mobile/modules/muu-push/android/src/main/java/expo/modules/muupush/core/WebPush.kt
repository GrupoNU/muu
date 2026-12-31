package expo.modules.muupush.core

import java.math.BigInteger
import java.nio.ByteBuffer
import java.security.AlgorithmParameters
import java.security.GeneralSecurityException
import java.security.KeyFactory
import java.security.KeyPairGenerator
import java.security.SecureRandom
import java.security.interfaces.ECPrivateKey
import java.security.interfaces.ECPublicKey
import java.security.spec.ECGenParameterSpec
import java.security.spec.ECParameterSpec
import java.security.spec.ECPoint
import java.security.spec.ECPrivateKeySpec
import java.security.spec.ECPublicKeySpec
import javax.crypto.Cipher
import javax.crypto.KeyAgreement
import javax.crypto.Mac
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec

private const val CURVE = "secp256r1"
private const val SALT = 16
private const val POINT = 65
/** Salt, size of a record, length of the key id, and the key. */
private const val HEADER = SALT + 4 + 1 + POINT
private const val TAG = 16
/** What every service of notifications takes (RFC 8030 §7.2). Muu's are 2048, always. */
private const val MOST = 4096

/**
 * The keys of one subscription, that are of no other: the one that opens a notice says which
 * server and which sign-in it is of (docs/specs/L2-push.md §6.9).
 */
class PushKeys(val private: ByteArray, val public: ByteArray, val auth: ByteArray)

/** The receiving half of Web Push: RFC 8291 over RFC 8188, with what the system brings. */
object WebPush {
  fun makeKeys(random: SecureRandom): PushKeys {
    val pair = KeyPairGenerator.getInstance("EC").apply { initialize(ECGenParameterSpec(CURVE), random) }.generateKeyPair()
    val private = fixed((pair.private as ECPrivateKey).s)
    val public = pointBytes((pair.public as ECPublicKey).w)
    return PushKeys(private, public, ByteArray(16).also(random::nextBytes))
  }

  /** What was sealed for these keys. Null: it was not, or somebody touched it. */
  fun open(body: ByteArray, keys: PushKeys): ByteArray? {
    if (body.size !in HEADER + TAG + 1..MOST) return null
    val head = ByteBuffer.wrap(body)
    val salt = ByteArray(SALT).also(head::get)
    val record = head.int.toLong() and 0xffffffffL
    if (head.get().toInt() != POINT) return null
    val sender = ByteArray(POINT).also(head::get)
    val sealed = ByteArray(head.remaining()).also(head::get)
    // One record and no more, as RFC 8291 §4 asks.
    if (sealed.size > record) return null
    return try {
      val shared = agree(keys.private, sender)
      val about = "WebPush: info".toByteArray() + 0 + keys.public + sender
      val secret = hkdf(keys.auth, shared, about, 32)
      val key = hkdf(salt, secret, "Content-Encoding: aes128gcm".toByteArray() + 0, 16)
      val nonce = hkdf(salt, secret, "Content-Encoding: nonce".toByteArray() + 0, 12)
      val plain = Cipher.getInstance("AES/GCM/NoPadding").run {
        init(Cipher.DECRYPT_MODE, SecretKeySpec(key, "AES"), GCMParameterSpec(TAG * 8, nonce))
        doFinal(sealed)
      }
      unpadded(plain)
    } catch (_: GeneralSecurityException) {
      null
    }
  }

  private fun unpadded(plain: ByteArray): ByteArray? {
    var end = plain.size - 1
    while (end >= 0 && plain[end].toInt() == 0) end -= 1
    // 2 is the mark of the last record. With 1 there would be another one.
    return if (end < 0 || plain[end].toInt() != 2) null else plain.copyOf(end)
  }

  private fun agree(private: ByteArray, public: ByteArray): ByteArray {
    val curve = parameters()
    val factory = KeyFactory.getInstance("EC")
    val theirs = factory.generatePublic(ECPublicKeySpec(point(public, curve), curve))
    val ours = factory.generatePrivate(ECPrivateKeySpec(BigInteger(1, private), curve))
    val secret = KeyAgreement.getInstance("ECDH").run {
      init(ours)
      doPhase(theirs, true)
      generateSecret()
    }
    return if (secret.size == 32) secret else fixed(BigInteger(1, secret))
  }

  private fun parameters(): ECParameterSpec =
    AlgorithmParameters.getInstance("EC").apply { init(ECGenParameterSpec(CURVE)) }.getParameterSpec(ECParameterSpec::class.java)

  /** On the curve, looked at here: not every system does, and a point outside of it gives the key away little by little. */
  internal fun point(bytes: ByteArray, spec: ECParameterSpec = parameters()): ECPoint {
    if (bytes.size != POINT || bytes[0].toInt() != 4) throw GeneralSecurityException("Not a point")
    val x = BigInteger(1, bytes.copyOfRange(1, 33))
    val y = BigInteger(1, bytes.copyOfRange(33, 65))
    val p = (spec.curve.field as java.security.spec.ECFieldFp).p
    val right = x.pow(3).add(spec.curve.a.multiply(x)).add(spec.curve.b).mod(p)
    if (x >= p || y >= p || y.pow(2).mod(p) != right) throw GeneralSecurityException("Not on the curve")
    return ECPoint(x, y)
  }

  private fun pointBytes(point: ECPoint) = byteArrayOf(4) + fixed(point.affineX) + fixed(point.affineY)

  private fun fixed(number: BigInteger): ByteArray {
    val bytes = number.toByteArray()
    return if (bytes.size >= 32) bytes.copyOfRange(bytes.size - 32, bytes.size) else ByteArray(32 - bytes.size) + bytes
  }

  /** RFC 5869, of one block: nothing here asks for more. */
  private fun hkdf(salt: ByteArray, secret: ByteArray, about: ByteArray, length: Int): ByteArray {
    fun mac(key: ByteArray, data: ByteArray) = Mac.getInstance("HmacSHA256").run {
      init(SecretKeySpec(key, "HmacSHA256"))
      doFinal(data)
    }
    return mac(mac(salt, secret), about + 1).copyOf(length)
  }
}
