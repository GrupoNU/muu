import expo.modules.muupush.core.*
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

class WebPushTest {
  private fun bytes(text: String) = Base64Url.decode(text)!!

  /** RFC 8291 §5 and appendix A, byte for byte. */
  @Test fun `the example of the standard opens`() {
    val keys = PushKeys(
      bytes("q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94"),
      bytes("BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4"),
      bytes("BTBZMqHH6r4Tts7J_aSIgg"),
    )
    val body = bytes("DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN")
    assertEquals("When I grow up, I want to be a watermelon", String(WebPush.open(body, keys)!!))
  }

  @Test fun `what was sealed for a phone opens there and nowhere else`() {
    val mine = WebPush.makeKeys(random)
    val sealed = sealFor(mine, "hola".toByteArray())
    assertEquals(2048, sealed.size)
    assertEquals("hola", String(WebPush.open(sealed, mine)!!))
    assertNull(WebPush.open(sealed, WebPush.makeKeys(random)))
    // The same pair with the secret of another subscription.
    assertNull(WebPush.open(sealed, PushKeys(mine.private, mine.public, ByteArray(16))))
  }

  /** Written once by muud's own code (internal/push and internal/webpush), for a pair of keys that is of nobody. */
  @Test fun `what muud writes is read`() {
    val from = JSONObject(javaClass.getResource("/muud.json")!!.readText())
    val keys = PushKeys(bytes(from.getString("private")), bytes(from.getString("public")), bytes(from.getString("auth")))
    val (mail, revoked, added) = from.getJSONArray("bodies").map { Notice.read(WebPush.open(bytes(it as String), keys)!!) }
    mail as Notice.Mail
    assertEquals(41L to 2, mail.seq to mail.omitted)
    val email = mail.emails.single()
    assertEquals(listOf("e4f2", "t9", "Ana Pérez <estudio>", "Presupuesto & planos"), listOf(email.id, email.threadId, email.from, email.subject))
    assertEquals(42L, (revoked as Notice.SessionRevoked).seq)
    assertEquals(43L, (added as Notice.DeviceAdded).seq)
  }

  @Test fun `each phone has other keys`() {
    val made = List(20) { WebPush.makeKeys(random) }
    assertEquals(20, made.map { Base64Url.encode(it.private) }.toSet().size)
    assertEquals(20, made.map { Base64Url.encode(it.auth) }.toSet().size)
    for (one in made) assertEquals("0 0", String(WebPush.open(sealFor(one, "0 0".toByteArray()), one)!!))
  }

  @Test fun `one byte changed anywhere and it does not open`() {
    val mine = WebPush.makeKeys(random)
    val sealed = sealFor(mine, "hola".toByteArray(), size = 200)
    for (at in sealed.indices) {
      // The size of a record is not signed, and only its being too small means something.
      if (at in 16..19) continue
      val changed = sealed.copyOf().also { it[at] = (it[at].toInt() xor 1).toByte() }
      assertNull("byte $at", WebPush.open(changed, mine))
    }
  }

  @Test fun `what is not one whole record does not open`() {
    val mine = WebPush.makeKeys(random)
    val plain = "hola".toByteArray()
    assertNull("a record that is not the last", WebPush.open(sealFor(mine, plain, mark = 1), mine))
    assertNull("no mark", WebPush.open(sealFor(mine, ByteArray(0), mark = 0), mine))
    assertNull("several records", WebPush.open(sealFor(mine, plain, recordSize = 100), mine))
    assertNull("larger than any", WebPush.open(sealFor(mine, plain, size = 4097), mine))
    for (size in listOf(0, 1, 20, 21, 85, 86, 102)) assertNull("$size bytes", WebPush.open(ByteArray(size), mine))
  }

  @Test fun `a point that is not on the curve is not used`() {
    val mine = WebPush.makeKeys(random)
    val sealed = sealFor(mine, "hola".toByteArray())
    sealed.fill(0, 22, 86)
    assertNull(WebPush.open(sealed, mine))
    // Here Java refuses it too, and not every Android does.
    assertEquals(mine.public.copyOfRange(1, 33).toList(), WebPush.point(mine.public).affineX.toByteArray().let { ByteArray(maxOf(0, 32 - it.size)) + it.takeLast(32) }.toList())
    val other = mine.public.copyOf().also { it[64] = (it[64].toInt() xor 1).toByte() }
    assertThrows(java.security.GeneralSecurityException::class.java) { WebPush.point(other) }
  }

  @Test fun `base64url goes and comes back`() {
    for (size in 0..70) {
      val some = ByteArray(size).also(random::nextBytes)
      assertArrayEquals(some, Base64Url.decode(Base64Url.encode(some)))
    }
    for (bad in listOf("a", "ab=", "a b", "+/", "ñ", "ab\n", "ab")) assertNull(bad, Base64Url.decode(bad))
  }
}
