import expo.modules.muupush.core.*
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

class NoticeTest {
  private fun read(json: Any) = Notice.read(json.toString().toByteArray())

  @Test fun `a mail says who and what`() {
    val notice = read(mail(subjects = arrayOf("Presupuesto revisado"), omitted = 3)) as Notice.Mail
    val (email) = notice.emails
    assertEquals(listOf("M1-0", "T0", "Ana Pérez", "Presupuesto revisado"), listOf(email.id, email.threadId, email.from, email.subject))
    assertEquals(listOf("b1"), email.mailboxIds)
    assertEquals(3, notice.omitted)
  }

  @Test fun `what a stranger calls themselves is looked at`() {
    val json = mail(subjects = arrayOf("a\nb"))
    json.getJSONArray("emails").getJSONObject(0).getJSONArray("from").getJSONObject(0).put("name", "banco@example.com").put("email", "mallory@example.net")
    val email = (read(json) as Notice.Mail).emails[0]
    assertEquals("mallory@example.net" to "a b", email.from to email.subject)
  }

  @Test fun `a server that says nothing of it is only counted`() {
    val json = mail()
    json.getJSONArray("emails").getJSONObject(0).run { remove("from"); remove("subject"); put("muu:redacted", true) }
    assertTrue((read(json) as Notice.Mail).emails[0].isRedacted)
    assertFalse((read(mail()) as Notice.Mail).emails[0].isRedacted)
  }

  @Test fun `text of the message is not taken, although somebody sends it`() {
    val json = mail()
    json.getJSONArray("emails").getJSONObject(0).put("preview", "la clave es 1234")
    assertFalse((read(json) as Notice.Mail).emails[0].toJson().toString().contains("1234"))
  }

  @Test fun `what is not known is unknown, and never fails`() {
    for (json in listOf("", "[]", "null", "{", "{}", """{"@type":"Something","accountId":"a1"}""", """{"@type":"MuuNotice","accountId":"a1","kind":"new.kind"}""", """{"@type":"EmailPush"}""", """{"@type":"EmailCount","accountId":"a1"}""", """{"@type":"EmailPush","accountId":7}""", """{"@type":"PushVerification"}""")) {
      assertTrue(json, Notice.read(json.toByteArray()) is Notice.Unknown)
    }
    val odd = JSONObject().put("@type", "EmailPush").put("accountId", "a1").put("emails", JSONArray().put(7).put(JSONObject()).put(JSONObject().put("id", "M1").put("from", "x").put("mailboxIds", 3)))
    assertEquals(listOf("M1"), (read(odd) as Notice.Mail).emails.map { it.id })
  }

  @Test fun `a closed session is known without an account`() {
    assertTrue(read("""{"@type":"MuuNotice","kind":"session.revoked","muu:seq":9}""") is Notice.SessionRevoked)
  }

  @Test fun `of a list that is cut nobody deduces what left`() {
    val whole = (read(count(updated = "2026-12-23T14:09:40.120Z", live = listOf("M1"))) as Notice.Count).picture
    assertEquals(setOf("M1"), whole.live)
    assertNull((read(count(updated = "2026-12-23T14:09:40.120Z", isCut = true)) as Notice.Count).picture.live)
    assertNull((read(count(updated = "2026-12-23T14:09:40.120Z").apply { remove("muu:liveTruncated") }) as Notice.Count).picture.live)
  }

  @Test fun `dates are compared as dates`() {
    assertEquals(0L, Instant.micros("1970-01-01T00:00:00Z"))
    assertEquals(1_798_034_531_000_000L, Instant.micros("2026-12-23T14:02:11Z"))
    assertEquals(951_782_400_000_000L, Instant.micros("2000-02-29T00:00:00Z"))
    assertTrue(Instant.micros("2026-12-23T14:02:11Z")!! < Instant.micros("2026-12-23T14:02:11.000001Z")!!)
    assertTrue(Instant.micros("2026-12-23T14:02:11.9Z")!! < Instant.micros("2026-12-23T14:02:12Z")!!)
    for (bad in listOf("", "2026-12-23", "2026-13-01T00:00:00Z", "2026-12-23T14:02:11+01:00", "2026-12-23T24:02:11Z")) assertNull(bad, Instant.micros(bad))
  }

  @Test fun `what a stranger wrote is one line that reads forward`() {
    assertEquals("a b", Words.line("  a\r\n\t\u2028 b \u0000 "))
    assertEquals("factura exe.pdf", Words.line("factura \u202Eexe.pdf\u2066\u200F"))
    assertEquals("👩‍👧 ñ", Words.line("👩‍👧 ñ"))
    assertEquals(241, Words.line("x".repeat(9000)).length)
    val emoji = Words.line("👍".repeat(200))
    assertFalse(Character.isHighSurrogate(emoji[emoji.length - 2]))
    assertEquals("", Words.line(null))
  }

  @Test fun `a name that is another address does not hide the real one`() {
    assertEquals("Ana", Words.sender("Ana", "ana@example.com"))
    assertEquals("mallory@example.net", Words.sender("banco@example.com", "mallory@example.net"))
    assertEquals("ana@example.com", Words.sender("ana@example.com", "Ana@example.com"))
    assertEquals("ana@example.com", Words.sender("  ", "ana@example.com"))
    assertEquals("ana@example.com", Words.sender("\u202E\u200B", "ana@example.com"))
    assertEquals("", Words.sender(null, null))
  }
}
