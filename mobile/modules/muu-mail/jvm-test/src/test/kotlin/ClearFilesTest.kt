import expo.modules.muumail.clear.ClearFiles
import expo.modules.muumail.clear.ClearFiles.Companion.LENT_MS
import java.io.File
import java.io.IOException
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class ClearFilesTest {
  @get:Rule
  val disk = TemporaryFolder()

  /** In whole seconds: some disks keep no more. */
  private var now = 1_800_000_000_000L
  private val root by lazy { disk.newFolder("mail") }
  private val files by lazy { ClearFiles(root) { now } }

  private fun put(path: String) {
    files.write(path, "Dear Luis".toByteArray(), false)
    files.use(path)
  }

  private fun left() = root.walkTopDown().filter { it.isFile && it.name != ".lent" }.map { it.relativeTo(root).invariantSeparatorsPath }.toList().sorted()

  @Test
  fun `cleaning everything leaves nothing, of any age and at any depth`() {
    for (path in listOf("s1/a/one.pdf", "s1/data/x", "s2/b/two.png", "s2/b/.unfinished", "image1.tmp")) put(path)
    now -= 5_000
    files.clean(0)
    assertEquals(emptyList<String>(), left())
    assertEquals(emptyList<String>(), files.names())
  }

  @Test
  fun `what was lent stays for an hour, and nothing else of that sign-in`() {
    for (path in listOf("s1/a/plan.pdf", "s1/b/picture.png", "s1/data/x")) put(path)
    files.lend("s1/a/plan.pdf")
    now += LENT_MS - 1_000
    files.clean(0)
    assertEquals(listOf("s1/a/plan.pdf"), left())
    now += 1_000
    files.clean(0)
    assertEquals(emptyList<String>(), files.names())
  }

  @Test
  fun `lent again, it has another hour`() {
    put("s1/a/plan.pdf")
    files.lend("s1/a/plan.pdf")
    now += LENT_MS - 1_000
    files.lend("s1/a/plan.pdf")
    now += LENT_MS - 1_000
    files.clean(0)
    assertEquals(listOf("s1/a/plan.pdf"), left())
  }

  @Test
  fun `a clock that was ahead does not keep a file until it comes true`() {
    put("s1/a/plan.pdf")
    files.lend("s1/a/plan.pdf")
    now -= 86_400_000
    files.clean(0)
    assertEquals(emptyList<String>(), left())
  }

  @Test
  fun `leaving a conversation takes what it drew, and not what another app has`() {
    for (path in listOf("s1/a/plan.pdf", "s1/b/picture.png", "s1/data/x", "s1/data/y")) put(path)
    files.lend("s1/a/plan.pdf")
    for (path in listOf("s1/a/plan.pdf", "s1/b/picture.png", "s1/data/x", "s1/c/none")) files.release(path)
    assertEquals(listOf("s1/a/plan.pdf", "s1/data/y"), left())
    assertFalse(File(root, "s1/b").exists())
  }

  @Test
  fun `one that is used again is as new, and the old ones go`() {
    for (path in listOf("s1/a/one.png", "s1/b/two.png")) put(path)
    now += 3_000_000
    assertEquals(9, files.use("s1/a/one.png"))
    now += 1_000_000
    files.clean(3_600_000)
    assertEquals(listOf("s1/a/one.png"), left())
    assertEquals(-1, files.use("s1/b/two.png"))
  }

  @Test
  fun `an order to erase takes also what was lent`() {
    put("s1/a/plan.pdf")
    files.lend("s1/a/plan.pdf")
    assertTrue(files.erase("s1"))
    assertEquals(emptyList<String>(), files.names())
    assertThrows(IOException::class.java) { files.write("s1/a/plan.pdf", ByteArray(1), true) }
  }

  @Test
  fun `a link is not followed, and no path leaves the folder`() {
    val outside = disk.newFolder("own").resolve("own.db").apply { writeText("Dear Luis") }
    put("s1/a/one.png")
    java.nio.file.Files.createSymbolicLink(File(root, "s1/link").toPath(), outside.parentFile.toPath())
    now += 1_000
    files.clean(0)
    assertTrue(outside.exists())
    for (path in listOf("..", "../own/own.db", "s1/../../own/own.db", "")) assertThrows(IOException::class.java) { files.release(path) }
    assertTrue(outside.exists())
  }
}
