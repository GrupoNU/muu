import expo.modules.muupush.core.*
import org.junit.Assert.*
import org.junit.Test

class ActsTest {
  private val shelf = MemoryShelf()
  private val seal = MemorySeal()
  private val acts = Acts(shelf, seal)
  private val item = MailItem("M1", "T1", listOf("b1"), "2026-12-23T14:02:10Z", "Ana", "Hola")

  private fun act(id: String, signIn: String = "ana", at: Long = 1, text: String? = null) = Act(id, if (text == null) Act.ARCHIVE else Act.REPLY, signIn, "a1", listOf(item), text, at)

  @Test fun `it waits until somebody says that it is done, also in another process`() {
    acts.add(act("x", text = "Voy\n¡ya!"))
    val again = Acts(shelf, seal)
    repeat(2) { assertEquals("Voy\n¡ya!", again.take(this).single().text) }
    again.done("x")
    assertTrue(again.take(this).isEmpty())
    assertTrue(again.isEmpty)
  }

  @Test fun `a second tap is not a second act`() {
    assertTrue(acts.add(act("x")))
    assertFalse(acts.add(act("x", at = 2)))
    assertEquals(1L, acts.take(this).single().at)
  }

  @Test fun `one engine takes them, and another only when it left`() {
    acts.add(act("x"))
    val (first, second) = listOf(Any(), Any())
    assertEquals(1, acts.take(first).size)
    assertEquals(0, acts.take(second).size)
    acts.leave(second)
    assertEquals(0, acts.take(second).size)
    acts.leave(first)
    assertEquals(1, acts.take(second).size)
  }

  @Test fun `in the order in which they were done`() {
    acts.add(act("a", at = 3))
    acts.add(act("b", at = 1))
    assertEquals(listOf("b", "a"), acts.take(this).map { it.id })
  }

  @Test fun `whoever leaves takes theirs`() {
    acts.add(act("a"))
    acts.add(act("b", signIn = "luis"))
    assertTrue(acts.eraseOf("ana"))
    assertEquals(listOf("b"), acts.take(this).map { it.id })
    shelf.isBroken = true
    assertFalse(acts.eraseOf("luis"))
    assertFalse(acts.isEmpty)
  }

  @Test fun `its name is not a way to another file`() {
    for (name in listOf("../subscriptions/s0", "", "a/b", "x".repeat(65))) {
      assertThrows(IllegalArgumentException::class.java) { acts.add(act(name)) }
      assertThrows(IllegalArgumentException::class.java) { acts.done(name) }
    }
    assertEquals(0, shelf.files.size)
  }

  @Test fun `nothing of it is readable on the disk`() {
    acts.add(act("x", text = "secreto"))
    assertEquals(setOf("acts"), seal.keys.keys)
  }
}
