import expo.modules.muupush.core.*
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

class IncomingTest {
  private val shelf = MemoryShelf()
  private val seal = MemorySeal()
  private var ids = 0
  private val all = Subscriptions(shelf, seal, { "s${ids++}" }) { WebPush.makeKeys(random) }
  private val incoming = Incoming(all)
  private val info = AccountInfo("a1", "https://mail.example.com", "ana@example.com", true)

  private fun read(of: Subscription, json: JSONObject, isVisible: Boolean = true) =
    incoming.read("1", Base64Url.encode(sealFor(of.keys, json.toString().toByteArray())), isVisible)

  private fun why(verdict: Verdict) = (verdict as Verdict.Nothing).why

  @Test fun `the key that opens it says whose it is`() {
    val ana = all.create("ana", listOf(info))
    val luis = all.create("luis", listOf(AccountInfo("a1", "https://mail.example.com", "luis@example.net", true)))
    // Two servers may call their accounts the same.
    assertEquals("luis@example.net", (read(luis, mail()) as Verdict.Mail).account.address)
    assertEquals("ana@example.com", (read(ana, mail()) as Verdict.Mail).account.address)
  }

  @Test fun `a server cannot speak for an account that is not of its subscription`() {
    val ana = all.create("ana", listOf(info))
    assertTrue(read(ana, mail(account = "a2")) is Verdict.Neutral)
    assertEquals("no such account", why(read(ana, count("a2", "2026-12-23T14:00:00Z"), false)))
  }

  @Test fun `what nobody can open says that something arrived, and no more`() {
    all.create("ana", listOf(info))
    val other = all.create("other", listOf(info)).also { all.erase(it.id) }
    assertTrue(read(other, mail()) is Verdict.Neutral)
    // The silent ones do not make noise about it.
    assertEquals("not for us", why(read(other, count(updated = "2026-12-23T14:00:00Z"), false)))
    assertTrue(incoming.read("1", "%%%", true) is Verdict.Neutral)
    assertTrue(incoming.read(null, null, true) is Verdict.Neutral)
    shelf.isBroken = true
    assertTrue(incoming.read("1", "", true) is Verdict.Neutral)
  }

  @Test fun `of another version nothing is opened`() {
    val ana = all.create("ana", listOf(info))
    val sealed = Base64Url.encode(sealFor(ana.keys, mail().toString().toByteArray()))
    assertTrue(incoming.read("2", sealed, true) is Verdict.Neutral)
    assertTrue(incoming.read("1", sealed, true) is Verdict.Mail)
  }

  @Test fun `one that is sent again is not shown again`() {
    val ana = all.create("ana", listOf(info))
    for (seq in listOf(5L, 3L, 4L)) {
      assertTrue("$seq", read(all.one(ana.id)!!, mail(seq = seq)) is Verdict.Mail)
      all.change(ana.id) { it.with(seen = it.seen.with(seq)) }
    }
    for (seq in listOf(3L, 4L, 5L)) assertTrue("$seq", read(all.one(ana.id)!!, mail(seq = seq)) is Verdict.NotNew)
  }

  @Test fun `one older than all that are remembered is not new`() {
    var seen = Seen.NOTHING
    for (seq in 1L..200L) seen = seen.with(seq)
    assertEquals(64, seen.seqs.size)
    assertTrue(seen.has(136))
    assertTrue(seen.has(200))
    assertFalse(seen.has(201))
    // Of the first 64 there is nothing before.
    assertFalse(Seen(listOf(9, 7), emptyMap()).has(8))
    assertFalse(Seen(listOf(9, 7), emptyMap()).has(1))
  }

  @Test fun `a picture from before the last one changes nothing`() {
    val ana = all.create("ana", listOf(info))
    val late = read(ana, count(updated = "2026-12-23T14:09:40.120Z"), false) as Verdict.Picture
    all.change(ana.id) { it.with(seen = it.seen.with(late.picture)) }
    assertEquals("older", why(read(ana, count(updated = "2026-12-23T14:09:40.120Z"), false)))
    assertEquals("older", why(read(ana, count(updated = "2026-12-23T14:09:40Z"), false)))
    assertTrue(read(ana, count(updated = "2026-12-23T14:09:40.121Z"), false) is Verdict.Picture)
  }

  @Test fun `a verification and a closed session are never mail`() {
    val ana = all.create("ana", listOf(info))
    assertEquals("c0de", (read(ana, JSONObject().put("@type", "PushVerification").put("verificationCode", "c0de")) as Verdict.Verify).code)
    assertTrue(read(ana, JSONObject().put("@type", "MuuNotice").put("kind", "session.revoked").put("muu:seq", 1)) is Verdict.Revoked)
  }

  @Test fun `what is new for this app is told without words of its own`() {
    val ana = all.create("ana", listOf(info))
    val json = JSONObject().put("@type", "Tomorrow").put("accountId", "a1").put("subject", "x")
    assertTrue(read(ana, json) is Verdict.Neutral)
    assertEquals("unknown", why(read(ana, json, false)))
  }

  @Test fun `a subscription is the same after the app is closed`() {
    val made = all.create("ana", listOf(info, AccountInfo("a2", "https://mail.example.com", "soporte@example.com", false)))
    all.change(made.id) { it.with(seen = it.seen.with(7).with(Picture("a1", 1, 99, null)), code = "c", isRevoked = true, repeats = 2) }
    val read = Subscriptions(shelf, seal, { "" }) { throw AssertionError() }.all().single()
    assertArrayEquals(made.keys.private, read.keys.private)
    assertArrayEquals(made.keys.auth, read.keys.auth)
    assertEquals(listOf("ana", listOf(7L), mapOf("a1" to 99L), "c", true), listOf(read.signIn, read.seen.seqs, read.seen.counted, read.code, read.isRevoked))
    assertEquals(made.madeAt, read.madeAt)
    assertEquals(2, read.repeats)
    assertEquals(listOf(true, false), read.accounts.map { it.canWrite })
  }

  @Test fun `erasing takes the keys and says the truth`() {
    val ana = all.create("ana", listOf(info))
    all.create("luis", listOf(info))
    assertTrue(all.eraseOf("ana"))
    assertEquals(listOf("luis"), all.all().map { it.signIn })
    assertFalse(ana.id in seal.keys)
    assertNull(all.change(ana.id) { it })
    assertEquals(1, shelf.files.size)
    seal.isLying = true
    assertFalse(all.eraseOf("luis"))
    shelf.isBroken = true
    assertFalse(all.eraseOf("luis"))
  }

  @Test fun `one that does not open goes with whoever leaves`() {
    val ana = all.create("ana", listOf(info))
    seal.keys.remove(ana.id)
    assertEquals(0, all.all().size)
    assertTrue(all.eraseOf("ana"))
    assertEquals(0, shelf.files.size)
  }

  @Test fun `keys of nobody are tidied, and the others not`() {
    val ana = all.create("ana", listOf(info))
    seal.close("orphan", ByteArray(0))
    all.tidy()
    assertEquals(listOf(ana.id), seal.names())
  }
}
