import expo.modules.muuwrite.door.Envelope
import expo.modules.muuwrite.door.MOST_FILES
import expo.modules.muuwrite.door.MOST_LINE
import expo.modules.muuwrite.door.MOST_LINES
import expo.modules.muuwrite.door.MOST_TEXT
import expo.modules.muuwrite.door.Request
import expo.modules.muuwrite.door.read
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

private const val PHOTO = "content://media/external/images/1"
private const val OURS = "content://org.example.app.writing/camera/x"

private class Asked(
  action: String?,
  override val address: String? = null,
  private val streams: List<String> = emptyList(),
  override val lent: Set<String> = streams.toSet(),
  private val fields: Map<String, List<String>> = emptyMap(),
) : Envelope {
  override val action = action?.let { "android.intent.action.$it" }
  override fun texts(name: String) = fields[name.removePrefix("android.intent.extra.")].orEmpty()
  override fun files() = streams
}

private fun ask(envelope: Envelope): Request? = read(envelope) { it.contains("org.example.app") }

class RequestTest {
  @Test fun `text and files are taken from a share`() {
    val asked = Asked("SEND", streams = listOf(PHOTO), fields = mapOf("TEXT" to listOf("Hola"), "SUBJECT" to listOf("S"), "EMAIL" to listOf("a@example.com")))
    assertEquals(Request(text = "Hola", subject = "S", to = listOf("a@example.com"), files = listOf(PHOTO)), ask(asked))
    val several = List(3) { "content://files/$it" }
    assertEquals(several, ask(Asked("SEND_MULTIPLE", streams = several))?.files)
  }

  @Test fun `a file that was not lent is not taken`() {
    val request = ask(Asked("SEND", streams = listOf(PHOTO), lent = emptySet()))
    assertEquals(emptyList<String>(), request?.files)
    assertEquals(1, request?.refused)
  }

  @Test fun `only what another app offers is a file`() {
    val streams = listOf(
      "file:///data/data/org.example.app/databases/mail", "file:///sdcard/x", OURS, "CONTENT://media/1", "content:/x",
      "android.resource://org.example.app/1", "https://example.com/x", "/data/x", "",
    )
    val request = ask(Asked("SEND_MULTIPLE", streams = streams))
    assertEquals(emptyList<String>(), request?.files)
    assertEquals(streams.size, request?.refused)
  }

  @Test fun `a link that writes a mail brings no files`() {
    for (action in listOf("VIEW", "SENDTO")) {
      val request = ask(Asked(action, "mailto:a@example.com?attach=$OURS", listOf(PHOTO)))
      assertEquals("mailto:a@example.com?attach=$OURS", request?.link)
      assertEquals(emptyList<String>(), request?.files)
    }
  }

  @Test fun `the fields count for who writes to an address, and not for a page`() {
    val fields = mapOf("TEXT" to listOf("x"), "BCC" to listOf("evil@example.org"))
    assertEquals("x", ask(Asked("SENDTO", "mailto:", fields = fields))?.text)
    assertEquals(Request(link = "mailto:"), ask(Asked("VIEW", "mailto:", fields = fields)))
  }

  @Test fun `nothing else is answered`() {
    assertNull(ask(Asked("VIEW", "https://example.com")))
    assertNull(ask(Asked("SENDTO", "smsto:123")))
    assertNull(ask(Asked("VIEW")))
    assertNull(ask(Asked("MAIN", "mailto:a@example.com")))
    assertNull(ask(Asked(null, "mailto:a@example.com", listOf(PHOTO))))
  }

  @Test fun `everything has a size, and what was left out is told`() {
    val streams = List(500) { "content://files/$it" }
    val request = ask(Asked("SEND_MULTIPLE", streams = streams, fields = mapOf(
      "TEXT" to listOf("t".repeat(5_000_000)), "SUBJECT" to listOf("s".repeat(5_000_000)), "CC" to List(5000) { "c".repeat(20_000) },
    )))!!
    assertEquals(MOST_FILES, request.files.size)
    assertEquals(500 - MOST_FILES, request.refused)
    assertEquals(MOST_TEXT, request.text.length)
    assertEquals(MOST_LINE, request.subject.length)
    assertEquals(MOST_LINES, request.cc.size)
    assertTrue(request.cc.all { it.length == MOST_LINE } && request.cut)
    assertTrue(ask(Asked("VIEW", "mailto:" + "a".repeat(5_000_000)))!!.cut)
  }

  @Test fun `the same file is taken once`() {
    assertEquals(listOf(PHOTO), ask(Asked("SEND_MULTIPLE", streams = listOf(PHOTO, PHOTO)))?.files)
  }
}
