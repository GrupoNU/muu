import expo.modules.muustore.folder.SealedFiles
import expo.modules.muustore.folder.SealedFiles.Companion.BLOCK
import java.io.File
import java.io.IOException
import java.security.SecureRandom
import kotlin.random.Random
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class SealedFilesTest {
  @get:Rule
  val disk = TemporaryFolder()

  private val key = ByteArray(32) { it.toByte() }
  private val files by lazy { SealedFiles(disk.root) { ByteArray(it).also(SecureRandom()::nextBytes) } }
  private val account by lazy { File(disk.root, "store/ana").apply { mkdirs() }.path }

  private fun keep(name: String, bytes: ByteArray, about: String = "b1", with: ByteArray = key) {
    val parts = if (bytes.isEmpty()) listOf(bytes) else bytes.toList().chunked(BLOCK).map { it.toByteArray() }
    parts.forEachIndexed { n, part -> files.add(account, name, with, about, n, part, n == parts.size - 1) }
  }

  private fun read(name: String, about: String = "b1", with: ByteArray = key): ByteArray =
    (0 until files.blocks(account, name)).fold(ByteArray(0)) { all, n -> all + files.read(account, name, with, about, n) }

  private fun onDisk(name: String) = File(account, "files/$name")
  private fun refused(work: () -> Unit) = assertThrows(IOException::class.java) { work() }

  @Test
  fun `gives back what was kept, of any size`() {
    for (size in listOf(0, 1, 15, 16, 17, BLOCK - 1, BLOCK, BLOCK + 1, 2 * BLOCK, 2 * BLOCK + 5)) {
      val bytes = Random(size).nextBytes(size)
      keep("f$size", bytes)
      assertArrayEquals("$size", bytes, read("f$size"))
    }
  }

  @Test
  fun `nothing of it is in clear, and the same file twice is not the same`() {
    val text = "Dear Luis, ".repeat(9_000).toByteArray()
    keep("f1", text)
    keep("f2", text)
    val (one, other) = listOf(onDisk("f1").readBytes(), onDisk("f2").readBytes())
    assertFalse(String(one, Charsets.ISO_8859_1).contains("Dear"))
    val sealed = one.toList().chunked(16).toSet()
    assertTrue(other.toList().chunked(16).none { it in sealed })
    assertEquals(listOf("f1", "f2"), files.names(account).sorted())
  }

  @Test
  fun `does not open cut, shuffled, changed, under another name or with another key`() {
    val bytes = Random(1).nextBytes(3 * BLOCK)
    val block = BLOCK + 16
    fun changed(work: (ByteArray) -> ByteArray) {
      onDisk("f1").delete()
      keep("f1", bytes)
      onDisk("f1").writeBytes(work(onDisk("f1").readBytes()))
      refused { read("f1") }
    }
    changed { it.copyOf(it.size - block) }
    changed { it.copyOf(it.size - 1) }
    changed { it.copyOf(32) + it.copyOfRange(32 + block, 32 + 2 * block) + it.copyOfRange(32, 32 + block) + it.copyOfRange(32 + 2 * block, it.size) }
    for (at in listOf(0, 40, 32 + block + 3)) changed { it.also { all -> all[at] = (all[at] + 1).toByte() } }
    onDisk("f1").delete()
    keep("f1", bytes)
    refused { read("f1", about = "b2") }
    refused { read("f1", with = ByteArray(32)) }
    refused { files.read(account, "f1", key, "b1", 3) }
  }

  @Test
  fun `a cut file is known, or does not open`() {
    keep("f1", ByteArray(BLOCK + 9))
    val whole = onDisk("f1").readBytes()
    for (size in listOf(0, 31, 32, 40, 47)) {
      onDisk("f1").writeBytes(whole.copyOf(size))
      assertEquals("$size", 0, files.blocks(account, "f1"))
    }
    assertEquals(0, files.blocks(account, "none"))
  }

  @Test
  fun `only adds at the end, so no block is sealed twice`() {
    val part = ByteArray(BLOCK)
    files.add(account, "f1", key, "b1", 0, part, false)
    refused { files.add(account, "f1", key, "b1", 0, part, false) }
    refused { files.add(account, "f1", key, "b1", 2, part, false) }
    files.add(account, "f1", key, "b1", 1, part, false)
    refused { files.add(account, "f1", key, "b1", 1, part, false) }
    refused { files.add(account, "f1", key, "b1", 2, ByteArray(5), false) }
    refused { files.add(account, "f1", key, "b1", 2, ByteArray(BLOCK + 1), true) }
    // Without its last block, it is not whole.
    refused { read("f1") }
  }

  @Test
  fun `what was arriving when an order erased the account brings nothing back`() {
    val part = ByteArray(BLOCK)
    files.add(account, "f1", key, "b1", 0, part, false)
    files.erase(account, "f1")
    refused { files.add(account, "f1", key, "b1", 1, part, true) }
    assertEquals(emptyList<String>(), files.names(account))
    files.add(account, "f1", key, "b1", 0, part, false)
    File(account, "files").deleteRecursively()
    refused { files.add(account, "f1", key, "b1", 1, part, true) }
    assertEquals(emptyList<String>(), File(account).list()?.toList())
    File(disk.root, "store").deleteRecursively()
    refused { files.add(account, "f1", key, "b1", 1, part, true) }
    refused { files.add(account, "f2", key, "b1", 0, part, true) }
    assertEquals(emptyList<String>(), disk.root.list()?.toList())
  }

  @Test
  fun `one erased between looking and opening does not stay behind, empty`() {
    keep("f1", ByteArray(5))
    // What opening it for writing makes.
    onDisk("f1").writeBytes(ByteArray(0))
    refused { files.add(account, "f1", key, "b1", 1, ByteArray(5), true) }
    assertEquals(emptyList<String>(), files.names(account))
  }

  @Test
  fun `the folder of the files is a folder, and not a link to another place`() {
    val outside = disk.newFolder("outside")
    java.nio.file.Files.createSymbolicLink(File(account, "files").toPath(), outside.toPath())
    refused { keep("f1", ByteArray(5)) }
    refused { files.names(account) }
    assertEquals(0, outside.list()!!.size)
  }

  @Test
  fun `reaches the files of an account, and no other thing`() {
    keep("f1", ByteArray(5))
    File(account, "own.db").writeText("Dear Luis")
    File(disk.root, ".aside/x").mkdirs()
    val elsewhere = disk.newFolder("other", "ana", "files").parentFile.path
    for (name in listOf("", "..", "../own.db", "a/b", ".x", "f1\u0000")) refused { files.erase(account, name) }
    for (folder in listOf(disk.root.path, File(disk.root, "store").path, "$account/files", "$account/../../..", File(disk.root, ".aside/x").path, "")) {
      refused { files.add(folder, "f9", key, "b1", 0, ByteArray(1), true) }
    }
    assertEquals(0, files.blocks(elsewhere, "f1"))
    assertTrue(files.erase(account, "f1"))
    assertTrue(files.erase(account, "f1"))
    assertEquals(emptyList<String>(), files.names(account))
    assertTrue(File(account, "own.db").exists())
  }
}
