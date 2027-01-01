import expo.modules.muupush.core.*
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

class TakingTest {
  private val day = 86_400_000L
  private var now = 100 * day
  private var ids = 0
  private val shelf = MemoryShelf()
  private val box = MemoryShelf()
  private val all = Subscriptions(shelf, MemorySeal(), { "s${ids++}" }, { now }) { WebPush.makeKeys(random) }
  private val acts = Acts(box, MemorySeal())
  private val info = AccountInfo("a1", "https://mail.example.com", "ana@example.com", true)
  private val ana = all.create("ana", listOf(info))
  /** What the phone was asked for, in order. */
  private val did = mutableListOf<String>()
  private var broken = setOf<String>()

  private val host = object : Host {
    private fun does(what: String) {
      if (what.substringBefore(' ') in broken) throw IllegalStateException("The system does not answer")
      did += what
    }

    override fun show(verdict: Verdict) = does("show ${((verdict as? Verdict.Mail)?.notice?.emails?.single()?.subject) ?: verdict.javaClass.simpleName}")
    override fun neutral() = does("neutral")
    override fun later() = does("later")
    override fun now() = does("now")
    override fun verified(id: String) = does("verified $id")
    override fun failed(error: Exception) = Unit
  }

  /** What it brought about. */
  private fun take(json: JSONObject, isVisible: Boolean = true, isErasing: Boolean = false, renewAt: Long = Long.MAX_VALUE, of: Subscription = ana): List<String> {
    did.clear()
    Taking(all, acts, host) { now }.take("1", Base64Url.encode(sealFor(of.keys, json.toString().toByteArray())), isVisible, isErasing, renewAt)
    return did.toList()
  }

  private val revoked = JSONObject().put("@type", "MuuNotice").put("kind", "session.revoked").put("muu:seq", 9)

  @Test fun `it is shown, and it is seen`() {
    assertEquals(listOf("show Hola"), take(mail(subjects = arrayOf("Hola"))))
    assertEquals(emptyList<String>(), take(mail(subjects = arrayOf("Hola"))))
    assertEquals(listOf("show Otro"), take(mail(seq = 2, subjects = arrayOf("Otro"))))
  }

  @Test fun `what could not be shown says that something arrived, and is not seen`() {
    broken = setOf("show")
    assertEquals(listOf("neutral"), take(mail(subjects = arrayOf("Hola"))))
    // A silent one makes no noise about it.
    assertEquals(emptyList<String>(), take(count(updated = "2026-12-23T14:00:00Z"), false))
    broken = setOf("show", "neutral", "later", "now")
    assertEquals(emptyList<String>(), take(mail(subjects = arrayOf("Hola")), renewAt = 1))
    broken = emptySet()
    assertEquals(listOf("show Hola"), take(mail(subjects = arrayOf("Hola"))))
  }

  @Test fun `with no room to write that it was seen it was shown all the same`() {
    val sealed = Base64Url.encode(sealFor(ana.keys, mail(subjects = arrayOf("Hola")).toString().toByteArray()))
    val full = object : Shelf by shelf {
      override fun write(name: String, bytes: ByteArray) = throw java.io.IOException("full")
    }
    val same = Subscriptions(full, object : Seal by MemorySeal() { override fun open(name: String, sealed: ByteArray) = sealed.copyOfRange(1, sealed.size) }, { "" }) { throw AssertionError() }
    Taking(same, acts, host) { now }.take("1", sealed, true, false, Long.MAX_VALUE)
    assertEquals(listOf("show Hola"), did)
  }

  @Test fun `a session that may be over is asked about, also when nothing could be shown`() {
    broken = setOf("show")
    // And later too: whatever began now may be closed.
    assertEquals(listOf("neutral", "now", "later"), take(revoked))
    assertTrue(all.one(ana.id)!!.isRevoked)
    broken = emptySet()
    // Until the server answers, whatever arrives is a reason to ask.
    assertEquals(listOf("show Hola", "later"), take(mail(seq = 10, subjects = arrayOf("Hola"))))
    all.change(ana.id) { it.with(isRevoked = false) }
    assertEquals(listOf("show Otro"), take(mail(seq = 11, subjects = arrayOf("Otro"))))
  }

  @Test fun `what was done and is not taken yet runs the app again, also after the phone was turned off`() {
    acts.add(Act("x", Act.ARCHIVE, "ana", "a1", emptyList(), null, 1))
    assertEquals(listOf("show Hola", "later"), take(mail(subjects = arrayOf("Hola"))))
    assertEquals(listOf("later"), take(JSONObject().put("@type", "Tomorrow"), false))
    acts.done("x")
    assertEquals(emptyList<String>(), take(JSONObject().put("@type", "Tomorrow"), false))
  }

  @Test fun `so does a subscription whose time came`() {
    assertEquals(listOf("show Hola", "later"), take(mail(subjects = arrayOf("Hola")), renewAt = now - 1))
  }

  @Test fun `while an order to erase is not finished nobody sees whose it is`() {
    assertEquals(listOf("neutral"), take(mail(), isErasing = true))
    assertEquals(emptyList<String>(), take(count(updated = "2026-12-23T14:00:00Z"), false, isErasing = true))
  }

  @Test fun `the proof is kept, and the app hears of it`() {
    assertEquals(listOf("verified s0"), take(JSONObject().put("@type", "PushVerification").put("verificationCode", "c0de")))
    assertEquals("c0de", all.one(ana.id)!!.code)
    // Once the server took it, one that somebody kept is nothing: nobody asks the server again for it.
    all.prove(ana.id)
    assertEquals(emptyList<String>(), take(JSONObject().put("@type", "PushVerification").put("verificationCode", "old")))
    assertNull(all.one(ana.id)!!.code)
    assertTrue(all.one(ana.id)!!.isProved)
  }

  @Test fun `a server that counts from before gets another subscription, and nothing of it is shown until then`() {
    for (seq in 100L..170L) take(mail(seq = seq, subjects = arrayOf("n$seq")))
    now += day
    // Restored: numbers that it gave already, and others that are older than all that are remembered.
    assertEquals(emptyList<String>(), take(mail(seq = 169, subjects = arrayOf("new"))))
    assertEquals(emptyList<String>(), take(mail(seq = 3, subjects = arrayOf("new"))))
    assertEquals(listOf("neutral", "later"), take(mail(seq = 4, subjects = arrayOf("new"))))
    assertEquals(listOf("neutral", "later"), take(mail(seq = 5, subjects = arrayOf("new"))))
    assertEquals(listOf("later"), take(mail(seq = 5), false))
    // The next one has seen nothing, and what was kept of this one is of nobody.
    val other = all.create("ana", listOf(info))
    all.erase(ana.id)
    assertEquals(listOf("show new"), take(mail(seq = 6, subjects = arrayOf("new")), of = other))
    assertEquals(listOf("neutral"), take(mail(seq = 169, subjects = arrayOf("old"))))
  }

  @Test fun `whoever repeats what was sent gets nothing on the screen, and one more subscription a day at most`() {
    take(mail(subjects = arrayOf("Hola")))
    repeat(100) { assertEquals(emptyList<String>(), take(mail(subjects = arrayOf("Hola")))) }
    now += day - 1
    assertEquals(emptyList<String>(), take(mail(subjects = arrayOf("Hola"))))
    now += 1
    assertEquals(listOf("neutral", "later"), take(mail(subjects = arrayOf("Hola"))))
    // One that is new says that it goes on counting.
    assertEquals(listOf("show Otro"), take(mail(seq = 2, subjects = arrayOf("Otro"))))
    assertEquals(emptyList<String>(), take(mail(seq = 2)))
  }
}
