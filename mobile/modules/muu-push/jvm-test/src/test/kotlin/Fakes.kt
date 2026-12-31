import expo.modules.muupush.core.*
import java.io.IOException
import java.math.BigInteger
import java.nio.ByteBuffer
import java.security.AlgorithmParameters
import java.security.KeyFactory
import java.security.SecureRandom
import java.security.spec.*
import javax.crypto.Cipher
import javax.crypto.KeyAgreement
import javax.crypto.Mac
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec
import org.json.JSONArray
import org.json.JSONObject

val random = SecureRandom()

class MemoryShelf : Shelf {
  val files = sortedMapOf<String, ByteArray>()
  var isBroken = false

  private fun <T> disk(work: () -> T): T = if (isBroken) throw IOException("The disk does not answer") else work()

  override fun names() = disk { files.keys.toList() }
  override fun read(name: String) = disk { files[name] }
  override fun write(name: String, bytes: ByteArray) = disk { files[name] = bytes }
  override fun delete(name: String) = disk { files.remove(name); Unit }
}

/** Marks what it closes with the key, as the Keystore does, and hides nothing. */
class MemorySeal : Seal {
  val keys = mutableMapOf<String, Int>()
  private var made = 0
  /** Says that it did it, and did not. */
  var isLying = false

  override fun close(name: String, plain: ByteArray) = byteArrayOf(keys.getOrPut(name) { made += 1; made }.toByte()) + plain
  override fun open(name: String, sealed: ByteArray) = if (keys[name]?.toByte() == sealed[0]) sealed.copyOfRange(1, sealed.size) else null
  override fun forget(name: String) { if (!isLying) keys.remove(name) }
  override fun names() = keys.keys.toList()
}

/** The sending half, written from the RFCs and not from the other one. */
fun sealFor(keys: PushKeys, plain: ByteArray, size: Int = 2048, mark: Byte = 2, sender: PushKeys = WebPush.makeKeys(random), recordSize: Int = 4096): ByteArray {
  val salt = ByteArray(16).also(random::nextBytes)
  val spec = AlgorithmParameters.getInstance("EC").apply { init(ECGenParameterSpec("secp256r1")) }.getParameterSpec(ECParameterSpec::class.java)
  val factory = KeyFactory.getInstance("EC")
  val shared = KeyAgreement.getInstance("ECDH").run {
    init(factory.generatePrivate(ECPrivateKeySpec(BigInteger(1, sender.private), spec)))
    doPhase(factory.generatePublic(ECPublicKeySpec(ECPoint(BigInteger(1, keys.public.copyOfRange(1, 33)), BigInteger(1, keys.public.copyOfRange(33, 65))), spec)), true)
    generateSecret()
  }
  fun mac(key: ByteArray, data: ByteArray) = Mac.getInstance("HmacSHA256").run { init(SecretKeySpec(key, "HmacSHA256")); doFinal(data) }
  val ikm = mac(mac(keys.auth, shared), "WebPush: info\u0000".toByteArray() + keys.public + sender.public + 1)
  val prk = mac(salt, ikm)
  val key = mac(prk, "Content-Encoding: aes128gcm\u0000".toByteArray() + 1).copyOf(16)
  val nonce = mac(prk, "Content-Encoding: nonce\u0000".toByteArray() + 1).copyOf(12)
  val padded = plain + mark + ByteArray(maxOf(0, size - 86 - 16 - 1 - plain.size))
  val sealed = Cipher.getInstance("AES/GCM/NoPadding").run { init(Cipher.ENCRYPT_MODE, SecretKeySpec(key, "AES"), GCMParameterSpec(128, nonce)); doFinal(padded) }
  return ByteBuffer.allocate(86 + sealed.size).put(salt).putInt(recordSize).put(65).put(sender.public).put(sealed).array()
}

fun mail(account: String = "a1", seq: Long = 1, vararg subjects: String = arrayOf("Presupuesto"), omitted: Int = 0): JSONObject = JSONObject()
  .put("@type", "EmailPush").put("accountId", account).put("state", "e:1").put("muu:seq", seq).put("muu:omitted", omitted)
  .put("emails", JSONArray(subjects.mapIndexed { n, subject ->
    JSONObject().put("id", "M$seq-$n").put("threadId", "T$n").put("mailboxIds", JSONObject().put("b1", true)).put("receivedAt", "2026-12-23T14:02:10Z")
      .put("from", JSONArray().put(JSONObject().put("name", "Ana Pérez").put("email", "ana@example.com"))).put("subject", subject)
  }))

fun count(account: String = "a1", updated: String, live: List<String> = emptyList(), isCut: Boolean = false): JSONObject = JSONObject()
  .put("@type", "EmailCount").put("accountId", account).put("count", live.size).put("updated", updated).put("muu:live", JSONArray(live)).put("muu:liveTruncated", isCut)
