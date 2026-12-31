import expo.modules.muustore.folder.KeyMissing
import expo.modules.muustore.folder.Opened
import expo.modules.muustore.folder.StoreFolders
import expo.modules.muustore.folder.Targets
import java.io.IOException
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

private const val SERVER = "https://mail.example.com"
private const val ANA = "ana@example.com"

class StoreFoldersTest {
  /** A store with an account that has a copy, and something somebody was writing. */
  private fun phoneWithWriting(seed: Int = 1): FakePhone = FakePhone(seed).apply {
    folders.create("one", SERVER, ANA)
    folders.account("one", "a1", ANA)
    disk.plant("one/a1/own.db", "Dear Luis")
    disk.plant("one/a1/own.db-wal", "and more")
    disk.plant("one/a1/outgoing/d1/photo.jpg", "a photo")
    disk.plant("one/a1/mail.db", "the copy")
    disk.plant("one/a1/mail.db-wal", "of the copy")
    disk.plant("one/a1/files/x", "an attachment")
  }

  private fun FakePhone.keysOf(store: String) = (folders.open(store) as Opened.Open).keys

  @Test
  fun `a store opens with the keys it was made with, also after starting again`() {
    val phone = phoneWithWriting()
    val before = phone.keysOf("one").account("a1")!!
    phone.restart(Cut.POWER)
    val keys = phone.keysOf("one")
    assertEquals(SERVER to ANA, keys.server to keys.address)
    val after = keys.account("a1")!!
    assertTrue(before.own.contentEquals(after.own) && before.mail.contentEquals(after.mail) && before.files.contentEquals(after.files))
    assertFalse(after.own.contentEquals(after.mail))
    assertTrue(phone.folders.account("one", "a1", ANA).own.contentEquals(after.own))
  }

  @Test
  fun `one damaged copy of the keys costs nothing, and is made again`() {
    for (file in listOf("keys", "keys.2")) {
      val phone = phoneWithWriting()
      phone.folders.account("one", "a2", "help@example.com")
      phone.disk.plant("one/$file", "????")
      assertEquals(listOf("a1", "a2"), phone.keysOf("one").accounts.map { it.id })
      phone.disk.plant("one/${if (file == "keys") "keys.2" else "keys"}", "????")
      assertEquals(listOf("a1", "a2"), phone.keysOf("one").accounts.map { it.id })
    }
  }

  @Test
  fun `the second copy never stays behind the first`() {
    val phone = phoneWithWriting()
    val old = phone.disk.read("one/keys.2")!!
    phone.folders.account("one", "a2", ANA)
    phone.disk.plant("one/keys.2", String(old))
    phone.keysOf("one")
    phone.disk.plant("one/keys", "????")
    assertEquals(listOf("a1", "a2"), phone.keysOf("one").accounts.map { it.id })
  }

  // ---- a Keystore that has a bad day

  @Test
  fun `a failure nobody understands moves nothing`() {
    val phone = phoneWithWriting()
    val before = phone.disk.files()
    phone.hardware.trouble = { IOException("the Keystore is busy") }
    assertThrows { phone.folders.open("one") }
    assertEquals(before, phone.disk.files())
    phone.hardware.trouble = { null }
    assertTrue(phone.folders.open("one") is Opened.Open)
  }

  @Test
  fun `a key is lost only at the second look`() {
    val phone = phoneWithWriting()
    phone.hardware.trouble = { again -> if (again == 0) KeyMissing() else null }
    assertTrue(phone.folders.open("one") is Opened.Open)
    phone.hardware.trouble = { KeyMissing() }
    assertEquals(Opened.Lost, phone.folders.open("one"))
  }

  @Test
  fun `a key that comes back finds the writing where it was put`() {
    val phone = phoneWithWriting()
    val own = phone.keysOf("one").account("a1")!!.own
    val key = phone.hardware.keys.remove("one")!!
    assertEquals(Opened.Lost, phone.folders.open("one"))
    val aside = phone.folders.setAside("one", "keyLost")!!
    assertEquals(Opened.Lost, phone.folders.openAside(aside))
    phone.restart(Cut.POWER)
    phone.hardware.keys["one"] = key
    val opened = phone.folders.openAside(aside) as Opened.Open
    assertTrue(own.contentEquals(opened.keys.account("a1")!!.own))
    assertEquals(".aside/$aside/a1/own.db", phone.writing("Dear Luis"))
  }

  @Test
  fun `no new key is made for an account that has writing and lost its own`() {
    val phone = phoneWithWriting()
    phone.disk.plant("one/a9/own.db", "of an account the keys do not know")
    assertThrows { phone.folders.account("one", "a9", ANA) }
  }

  @Test
  fun `keys of a newer app are not lost keys`() {
    val phone = phoneWithWriting()
    for (file in listOf("keys", "keys.2")) phone.disk.write("one/$file", phone.hardware.seal("one", byteArrayOf(9, 9), "one"))
    assertThrows { phone.folders.open("one") }
  }

  // ---- setting aside

  @Test
  fun `setting a store aside keeps the writing and its files, and not the copy`() {
    val phone = phoneWithWriting()
    phone.now = 77
    val aside = phone.folders.setAside("one", "noRecord")!!
    val left = phone.disk.files().keys.filter { "/a1/" in it }.toSet()
    assertEquals(setOf("own.db", "own.db-wal", "outgoing/d1/photo.jpg").map { ".aside/$aside/a1/$it" }.toSet(), left)
    assertEquals(emptyList<String>(), phone.folders.stores())
    val about = phone.folders.asides().single()
    assertEquals("one", about.store)
    assertEquals(listOf(aside, "noRecord", 77L), listOf(about.name, about.reason, about.since))
    assertTrue("one" in phone.hardware.keys)
  }

  @Test
  fun `setting an account aside leaves the others as they were`() {
    val phone = phoneWithWriting()
    phone.folders.account("one", "A2", "help@example.com")
    val other = "one/${StoreFolders.folderOf("A2")}"
    phone.disk.plant("$other/own.db", "of the other")
    phone.disk.plant("$other/mail.db", "copy of the other")
    val before = phone.disk.files().filterKeys { it.startsWith(other) }
    val aside = phone.folders.setAsideAccount("one", "a1", "notListed")!!
    assertEquals(before, phone.disk.files().filterKeys { it.startsWith(other) })
    assertEquals(".aside/$aside/a1/own.db", phone.writing("Dear Luis"))
    assertNull(phone.writing("the copy"))
    assertNotNull((phone.folders.openAside(aside) as Opened.Open).keys.account("a1"))
  }

  @Test
  fun `an account that comes back has other keys, and what was set aside has its own`() {
    val phone = phoneWithWriting()
    val before = phone.keysOf("one").account("a1")!!.own
    val aside = phone.folders.setAsideAccount("one", "a1", "notListed")!!
    assertNull(phone.keysOf("one").account("a1"))
    val after = phone.folders.account("one", "a1", "other@example.com").own
    assertFalse(before.contentEquals(after))
    assertTrue(before.contentEquals((phone.folders.openAside(aside) as Opened.Open).keys.account("a1")!!.own))
  }

  @Test
  fun `the keys of an account are not given for another address`() {
    val phone = phoneWithWriting()
    phone.folders.account("one", "a1", ANA.uppercase())
    assertThrows { phone.folders.account("one", "a1", "help@example.com") }
    phone.folders.setAsideAccount("one", "a1", "otherAddress")
    phone.folders.account("one", "a1", "help@example.com")
  }

  @Test
  fun `what cannot be read is not taken for empty`() {
    for (path in listOf("one", "one/a1", "one/a1/outgoing")) {
      val phone = phoneWithWriting()
      phone.disk.delete("one/a1/own.db")
      phone.disk.delete("one/a1/own.db-wal")
      phone.disk.unreadable += path
      assertThrows { phone.folders.setAside("one", "noRecord") }
      phone.disk.unreadable.clear()
      assertNotNull(path, phone.writing("a photo"))
      assertTrue("one" in phone.hardware.keys)
    }
  }

  @Test
  fun `a file nobody knows counts as writing`() {
    val phone = FakePhone()
    phone.folders.create("one", SERVER, ANA)
    phone.folders.account("one", "a1", ANA)
    phone.disk.plant("one/a1/own.db.damaged", "perhaps a letter")
    assertNotNull(phone.folders.setAside("one", "noRecord"))
    assertNotNull(phone.writing("perhaps a letter"))
  }

  @Test
  fun `an account is written when it has more than its copy`() {
    val phone = phoneWithWriting()
    assertTrue(phone.folders.isWritten("one", "a1"))
    phone.folders.create("two", "https://mail.example.com", "eva@example.com")
    phone.folders.account("two", "a1", "eva@example.com")
    phone.disk.write("two/a1/mail.db", byteArrayOf(1))
    assertFalse(phone.folders.isWritten("two", "a1"))
    assertFalse(phone.folders.isWritten("two", "nobody"))
  }

  @Test
  fun `a store with nothing of anybody leaves nothing behind`() {
    val phone = FakePhone()
    phone.folders.create("one", SERVER, ANA)
    phone.folders.account("one", "a1", ANA)
    phone.disk.plant("one/a1/mail.db", "the copy")
    assertNull(phone.folders.setAside("one", "noRecord"))
    assertEquals(emptyMap<String, String>(), phone.disk.files())
    assertTrue(phone.hardware.keys.isEmpty())
  }

  // ---- orders

  @Test
  fun `an order reaches everything of that server and address, whatever its name`() {
    val phone = phoneWithWriting()
    val lost = phone.folders.setAside("one", "keyLost")!!
    phone.folders.create("two", SERVER, ANA)
    phone.folders.create("three", SERVER, "luis@example.com")
    phone.folders.create("four", "https://mail.other.example", ANA)
    phone.folders.create("five", SERVER, ANA)
    phone.folders.create("six", SERVER.uppercase(), ANA.uppercase())
    for (name in listOf("three", "four")) {
      phone.folders.account(name, "a1", ANA)
      phone.disk.plant("$name/a1/own.db", "of $name")
      phone.folders.setAside(name, "noRecord")
    }
    val targets = phone.folders.targets("two", SERVER, ANA, listOf("five"))
    assertEquals(setOf("two", "six") to listOf(lost), targets.stores.toSet() to targets.asides)
    assertTrue(phone.folders.carryOut(targets))
    assertNull(phone.writing("Dear Luis"))
    assertNotNull(phone.writing("of three"))
    assertNotNull(phone.writing("of four"))
    assertEquals(setOf("three", "four", "five"), phone.hardware.keys.keys)
  }

  @Test
  fun `erasing one thing set aside does not take the key of the store that goes on`() {
    val phone = phoneWithWriting()
    val aside = phone.folders.setAsideAccount("one", "a1", "notListed")!!
    assertTrue(phone.folders.carryOut(Targets(emptyList(), listOf(aside))))
    assertNull(phone.writing("Dear Luis"))
    assertTrue(phone.folders.open("one") is Opened.Open)
  }

  @Test
  fun `nor the key of something else that cannot be read right now`() {
    val phone = phoneWithWriting()
    phone.folders.account("one", "a2", ANA)
    phone.disk.plant("one/a2/own.db", "another letter")
    val first = phone.folders.setAsideAccount("one", "a1", "notListed")!!
    val second = phone.folders.setAside("one", "noRecord")!!
    phone.disk.unreadable += ".aside/$second/about"
    phone.folders.carryOut(Targets(emptyList(), listOf(first)))
    phone.disk.unreadable.clear()
    assertTrue(phone.folders.openAside(second) is Opened.Open)
  }

  @Test
  fun `what an order erases is not opened nor set aside meanwhile`() {
    val phone = phoneWithWriting()
    phone.folders.order("wipe", phone.folders.targets("one", SERVER, ANA, emptyList()))
    assertEquals(Opened.Erasing, phone.folders.open("one"))
    assertNull(phone.folders.setAside("one", "noRecord"))
    assertNull(phone.folders.setAsideAccount("one", "a1", "notListed"))
  }

  @Test
  fun `an order stays until nothing is left`() {
    val phone = phoneWithWriting()
    val id = phone.folders.order("removed", phone.folders.targets("one", SERVER, ANA, emptyList()))
    phone.hardware.trouble = { null }
    assertEquals("removed", phone.folders.orders().single().reason)
    assertTrue(phone.folders.finish(id))
    assertTrue(phone.folders.orders().isEmpty())
    assertEquals(emptyMap<String, String>(), phone.disk.files())
  }

  @Test
  fun `an order that could not look for the rest finds it when the disk answers, and not what came later`() {
    val phone = phoneWithWriting()
    phone.folders.setAside("one", "keyLost")
    phone.now += 1
    phone.disk.unreadable += ".aside"
    val id = phone.folders.order("wipe", Targets(emptyList(), emptyList()), SERVER, ANA)
    assertFalse(ANA in String(phone.disk.read(".erase/$id")!!))
    assertFalse(phone.folders.carryOutAll())
    assertFalse(phone.folders.finish(id))
    phone.restart(Cut.POWER)
    assertEquals(1, phone.folders.orders().size)

    // Somebody signed in to the same address meanwhile, and wrote.
    phone.now += 1
    phone.disk.unreadable.clear()
    phone.folders.create("two", SERVER, ANA)
    phone.folders.account("two", "a1", ANA)
    phone.disk.plant("two/a1/own.db", "Dear Eva")
    phone.folders.setAside("two", "noRecord")
    assertTrue(phone.folders.carryOutAll())
    assertNull(phone.writing("Dear Luis"))
    assertNotNull(phone.writing("Dear Eva"))
    assertTrue(phone.folders.finish(id))
    assertTrue(phone.folders.orders().isEmpty())
  }

  @Test
  fun `an order that could not end is not over, and nothing opens what is left`() {
    val phone = phoneWithWriting()
    val targets = phone.folders.targets("one", SERVER, ANA, emptyList())
    val id = phone.folders.order("wipe", targets)
    phone.disk.stuck += "one/a1/own.db"
    assertFalse(phone.folders.carryOut(targets))
    assertFalse(phone.folders.finish(id))
    assertEquals(1, phone.folders.orders().size)
    assertTrue(phone.hardware.keys.isEmpty())
    phone.disk.stuck.clear()
    assertTrue(phone.folders.finish(id))
    assertEquals(emptyMap<String, String>(), phone.disk.files())
  }

  @Test
  fun `an order with something that is not a name erases nothing at all`() {
    for (bad in listOf("", ".", "..", "../one", "one/a1", "/", ".aside", ".erase", "one\nstore=two", "x".repeat(65))) {
      for (targets in listOf(Targets(listOf("one", bad), emptyList()), Targets(emptyList(), listOf(bad)))) {
        val phone = phoneWithWriting()
        phone.folders.create("two", SERVER, "luis@example.com")
        val before = phone.disk.files()
        val keys = phone.hardware.keys.toMap()
        assertThrows { phone.folders.carryOut(targets) }
        assertThrows { phone.folders.order("wipe", targets) }
        assertEquals(bad, before, phone.disk.files())
        assertEquals(bad, keys, phone.hardware.keys.toMap())
      }
    }
  }
  @Test
  fun `tidying keys takes none when it cannot know which ones are needed`() {
    val gone = phoneWithWriting()
    gone.disk.delete("one")
    gone.disk.bare = true
    gone.folders.forgetUnusedKeys()
    assertTrue("one" in gone.hardware.keys)

    val phone = phoneWithWriting()
    val aside = phone.folders.setAside("one", "noRecord")!!
    phone.disk.plant(".aside/$aside/about", "")
    phone.folders.forgetUnusedKeys()
    assertTrue("one" in phone.hardware.keys)
  }
  @Test
  fun `a store is not made over a key that is there`() {
    val phone = phoneWithWriting()
    val key = phone.hardware.keys["one"]
    phone.folders.setAside("one", "noRecord")
    assertThrows { phone.folders.create("one", SERVER, "luis@example.com") }
    assertEquals(key, phone.hardware.keys["one"])
    assertFalse("one" in phone.folders.stores())
  }
  @Test
  fun `it is not said to be erased while the Keystore does not say what it has`() {
    val phone = phoneWithWriting()
    val targets = phone.folders.targets("one", SERVER, ANA, emptyList())
    phone.hardware.silent = true
    assertFalse(phone.folders.carryOut(targets))
    phone.hardware.silent = false
    assertTrue(phone.folders.carryOut(targets))
  }
  @Test
  fun `an account set aside takes its own keys, and no other`() {
    val phone = phoneWithWriting()
    phone.folders.account("one", "a2", "help@example.com")
    val aside = phone.folders.setAsideAccount("one", "a1", "notListed")!!
    assertEquals(listOf("a1"), (phone.folders.openAside(aside) as Opened.Open).keys.accounts.map { it.id })
    assertEquals(listOf("a2"), phone.keysOf("one").accounts.map { it.id })
  }
  @Test
  fun `an account is not set aside while nobody knows if its keys open`() {
    val phone = phoneWithWriting()
    val before = phone.disk.files()
    phone.hardware.trouble = { IOException("the Keystore is busy") }
    assertThrows { phone.folders.setAsideAccount("one", "a1", "notListed") }
    assertEquals(before, phone.disk.files())
    // Nor when they do not.
    phone.hardware.trouble = { KeyMissing() }
    assertThrows { phone.folders.setAsideAccount("one", "a1", "notListed") }
    assertEquals(before, phone.disk.files())
  }
  // ---- the phone stops after each step

  /** Runs `work` once for each step it has and each way of stopping, and looks after starting again. */
  private fun everyCut(prepare: (Int) -> FakePhone, work: (FakePhone) -> Unit, look: (FakePhone, String) -> Unit) {
    val whole = prepare(1)
    val from = whole.disk.steps
    work(whole)
    val steps = whole.disk.steps - from
    assertTrue("nothing was done", steps > 0)
    for (cut in Cut.entries) for (step in 1..steps) for (seed in 1..(if (cut == Cut.POWER_SOME) 40 else 1)) {
      val phone = prepare(seed)
      phone.disk.stopAfter = phone.disk.steps + step
      try {
        work(phone)
      } catch (_: Stopped) {
      }
      phone.restart(cut)
      look(phone, "$cut after step $step of $steps, seed $seed: ${phone.disk.files().keys}")
    }
  }

  @Test
  fun `wherever it stops while setting a store aside, the writing is there and opens`() = everyCut(
    ::phoneWithWriting,
    { it.folders.setAside("one", "noRecord") },
    { phone, where ->
      // What the next start does: again, if it is still in its place.
      if ("one" in phone.folders.stores()) phone.folders.setAside("one", "noRecord")
      phone.folders.forgetUnusedKeys()
      val aside = phone.folders.asides()
      assertEquals(where, 1, aside.size)
      for (text in listOf("Dear Luis", "and more", "a photo")) assertNotNull("$text, $where", phone.writing(text))
      assertTrue(where, phone.folders.openAside(aside.single().name) is Opened.Open)
    },
  )

  @Test
  fun `wherever it stops while setting an account aside, the writing is there and opens`() = everyCut(
    ::phoneWithWriting,
    { it.folders.setAsideAccount("one", "a1", "notListed") },
    { phone, where ->
      phone.folders.asides()
      phone.folders.setAsideAccount("one", "a1", "notListed")
      phone.folders.forgetUnusedKeys()
      for (text in listOf("Dear Luis", "and more", "a photo")) assertNotNull("$text, $where", phone.writing(text))
      val opened = phone.folders.asides().map { phone.folders.openAside(it.name) }
      assertTrue(where, opened.isNotEmpty() && opened.all { it is Opened.Open })
      assertNull(where, phone.keysOf("one").account("a1"))
    },
  )

  @Test
  fun `once an order is written it ends, wherever it stops`() = everyCut(
    { phoneWithWriting(it).also { phone -> phone.folders.order("removed", phone.folders.targets("one", SERVER, ANA, emptyList())) } },
    { it.folders.carryOutAll() },
    { phone, where ->
      // The next process, before anything else.
      assertTrue(where, phone.folders.carryOutAll())
      assertEquals(where, Opened.Erasing, phone.folders.open("one"))
      assertTrue(where, phone.hardware.keys.isEmpty())
      assertEquals(where, 1, phone.disk.files().size)
      assertTrue(where, phone.folders.finish(phone.folders.orders().single().id))
      assertEquals(where, emptyMap<String, String>(), phone.disk.files())
    },
  )

  @Test
  fun `from the first thing that goes, nothing opens any more`() = everyCut(
    ::phoneWithWriting,
    { it.folders.carryOut(it.folders.targets("one", SERVER, ANA, emptyList())) },
    { phone, where -> assertTrue(where, phone.hardware.keys.isEmpty()) },
  )

  @Test
  fun `an order that did not get to be written erased nothing`() = everyCut(
    ::phoneWithWriting,
    { phone ->
      val targets = phone.folders.targets("one", SERVER, ANA, emptyList())
      phone.folders.order("removed", targets)
      phone.folders.carryOut(targets)
    },
    { phone, where ->
      if (phone.folders.orders().isEmpty()) {
        assertTrue(where, phone.folders.open("one") is Opened.Open)
        assertNotNull(where, phone.writing("Dear Luis"))
      } else {
        // A key that is gone is always explained by an order.
        assertEquals(where, Opened.Erasing, phone.folders.open("one"))
      }
    },
  )

  @Test
  fun `wherever it stops while adding an account, no key that was handed out is lost`() {
    everyCut(
      ::phoneWithWriting,
      { it.folders.account("one", "a2", ANA) },
      { phone, where ->
        assertNotNull(where, phone.keysOf("one").account("a1"))
        phone.folders.account("one", "a2", ANA)
        for (file in listOf("keys", "keys.2")) {
          val good = phone.disk.read("one/$file")!!
          phone.disk.plant("one/$file", "????")
          assertEquals(where, listOf("a1", "a2"), phone.keysOf("one").accounts.map { it.id })
          assertTrue(good.isNotEmpty())
        }
      },
    )
  }

  @Test
  fun `wherever it stops while making a store, the next start makes another`() = everyCut(
    ::FakePhone,
    { it.folders.create("one", SERVER, ANA) },
    { phone, where ->
      if (phone.folders.open("one") !is Opened.Open) assertNull(where, phone.folders.setAside("one", "keyLost"))
      phone.folders.forgetUnusedKeys()
      phone.folders.create("two", SERVER, ANA)
      assertTrue(where, phone.folders.open("two") is Opened.Open)
      assertEquals(where, phone.folders.stores().toSet(), phone.hardware.keys.keys)
    },
  )

  // ---- a full disk

  @Test
  fun `the reserve is of an account that is there, and is nobody's writing`() {
    val phone = FakePhone()
    phone.folders.create("one", SERVER, ANA)
    phone.folders.keepReserve("one", "a1")
    assertFalse("it brings no account back", phone.disk.exists("one/a1"))
    phone.folders.account("one", "a1", ANA)
    phone.folders.keepReserve("one", "a1")
    assertEquals(4 * 1024 * 1024, phone.disk.read("one/a1/reserve")!!.size)
    assertFalse(phone.folders.isWritten("one", "a1"))
    val steps = phone.disk.steps
    phone.folders.keepReserve("one", "a1")
    assertEquals("once", steps, phone.disk.steps)
    assertNull(phone.folders.setAside("one", "noRecord"))
    assertFalse(phone.disk.exists("one"))
  }

  @Test
  fun `making room takes what can be downloaded again, and the reserve of who needs it`() {
    val phone = phoneWithWriting()
    phone.folders.account("one", "a2", "help@example.com")
    phone.disk.plant("one/a2/files/y", "another attachment")
    phone.folders.keepReserve("one", "a1")
    phone.folders.keepReserve("one", "a2")
    val before = phone.disk.files().filterKeys { "/files/" !in it && it != "one/a1/reserve" }
    assertTrue(phone.folders.makeRoom("one", "a1"))
    assertEquals(before, phone.disk.files())
    assertFalse("there is nothing more to give", phone.folders.makeRoom("one", "a1"))
    // For the copy alone: a reserve is for what somebody writes.
    phone.folders.makeRoom(null, null)
    assertTrue(phone.disk.exists("one/a2/reserve"))
  }

  @Test
  fun `making room goes on past what cannot be deleted, nor listed`() {
    val phone = phoneWithWriting()
    phone.folders.keepReserve("one", "a1")
    phone.disk.stuck += "one/a1/files"
    assertTrue(phone.folders.makeRoom("one", "a1"))
    assertFalse(phone.disk.exists("one/a1/reserve"))
    phone.folders.keepReserve("one", "a1")
    phone.disk.unreadable += ""
    assertTrue(phone.folders.makeRoom("one", "a1"))
    assertEquals("Dear Luis", phone.disk.read("one/a1/own.db")!!.toString(Charsets.UTF_8))
  }

  private fun assertThrows(work: () -> Unit) {
    try {
      work()
    } catch (_: IOException) {
      return
    }
    fail("It should have said that it could not")
  }
}
