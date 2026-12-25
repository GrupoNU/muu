import expo.modules.muustore.folder.Disk
import expo.modules.muustore.folder.Hardware
import expo.modules.muustore.folder.KeyMissing
import expo.modules.muustore.folder.KeyWrong
import expo.modules.muustore.folder.StoreFolders
import java.io.IOException
import kotlin.random.Random

/** The phone stopped here. */
class Stopped : Error()

/** How it stopped, and so what is found on starting again. */
enum class Cut {
  /** The system closed the app: whatever was done is there. */
  KILLED,

  /** The power went, and nothing that was not synchronized arrived. */
  POWER,

  /** The power went, and some of it arrived, in any combination. */
  POWER_SOME,
}

/**
 * A disk where the name of a file is one thing and its content another, as in a real
 * one: what is done to names waits for [sync] of the folder.
 *
 * It takes one thing for granted, that ext4 and f2fs promise and Android's phones have:
 * a rename from one folder to another arrives whole or does not arrive. After a power
 * cut what was renamed is in one of both places, and never in none.
 */
class FakeDisk(private val dice: Random = Random(1)) : Disk {
  sealed interface Node
  class Bytes(val value: ByteArray) : Node
  class Folder(val now: MutableMap<String, Node> = LinkedHashMap(), var kept: Map<String, Node> = emptyMap()) : Node

  private class Move(val from: Folder, val old: String, val to: Folder, val new: String, val node: Node)

  private val moves = mutableListOf<Move>()
  var root = Folder()
  var steps = 0
  var stopAfter = Int.MAX_VALUE
  /** Paths that cannot be read, or listed, right now. */
  val unreadable = mutableSetOf<String>()
  /** Paths that cannot be deleted right now. */
  val stuck = mutableSetOf<String>()

  private fun parts(path: String) = path.split('/').filter { it.isNotEmpty() }

  private fun find(path: String): Node? {
    var at: Node = root
    for (part in parts(path)) at = (at as? Folder)?.now?.get(part) ?: return null
    return at
  }

  private fun parent(path: String) = find(parts(path).dropLast(1).joinToString("/")) as? Folder ?: throw IOException("no folder for $path")

  private fun step(work: () -> Unit) {
    if (steps >= stopAfter) throw Stopped()
    work()
    steps += 1
    if (steps >= stopAfter) throw Stopped()
  }

  /** The folder of all the others is not there. */
  var bare = false

  override fun exists(path: String) = !bare && find(path) != null

  override fun list(path: String): List<String> {
    if (path in unreadable) throw IOException("cannot list $path")
    return (find(path) as? Folder ?: throw IOException("not a folder: $path")).now.keys.toList()
  }

  override fun read(path: String): ByteArray? {
    if (path in unreadable) throw IOException("cannot read $path")
    return (find(path) as? Bytes)?.value
  }

  override fun write(path: String, bytes: ByteArray) = step { parent(path).now[parts(path).last()] = Bytes(bytes.copyOf()) }

  override fun makeFolder(path: String) {
    if (path.isEmpty()) bare = false
    if (!exists(path)) step { parent(path).now[parts(path).last()] = Folder() }
  }

  override fun rename(from: String, to: String) = step {
    if (exists(to)) throw IOException("$to is there")
    val node = find(from) ?: throw IOException("$from is not there")
    val move = Move(parent(from), parts(from).last(), parent(to), parts(to).last(), node)
    move.from.now.remove(move.old)
    move.to.now[move.new] = node
    moves += move
  }

  /** From the inside out and one by one, as a real one: a cut leaves half of it. */
  override fun delete(path: String) {
    val node = find(path) ?: return
    if (path in stuck) throw IOException("cannot delete $path")
    if (node is Folder) for (name in node.now.keys.toList()) delete("$path/$name")
    step { parent(path).now.remove(parts(path).last()) }
  }

  override fun sync(folder: String) = step {
    val synced = find(folder) as? Folder ?: return@step
    moves.filter { it.from === synced || it.to === synced }.forEach(::arrive)
    synced.kept = synced.now.toMap()
  }

  private fun arrive(move: Move) {
    moves -= move
    move.from.kept -= move.old
    move.to.kept += move.new to move.node
  }

  /** What a person did in the meantime, that is on the disk for good. */
  fun plant(path: String, text: String) {
    var at = root
    val all = parts(path)
    for (part in all.dropLast(1)) at = at.now.getOrPut(part) { Folder() } as Folder
    at.now[all.last()] = Bytes(text.toByteArray())
    settle(root)
  }

  private fun settle(folder: Folder) {
    folder.now.values.filterIsInstance<Folder>().forEach(::settle)
    folder.kept = folder.now.toMap()
  }

  fun restart(cut: Cut) {
    if (cut == Cut.POWER_SOME) moves.filter { dice.nextBoolean() }.forEach(::arrive)
    if (cut != Cut.KILLED) lose(root, cut, moves.toList())
    moves.clear()
    settle(root)
    stopAfter = Int.MAX_VALUE
  }

  private fun lose(folder: Folder, cut: Cut, undone: List<Move>) {
    val after = LinkedHashMap<String, Node>()
    for (name in folder.kept.keys + folder.now.keys) {
      // One that did not arrive is where it was, and that is all.
      val moved = undone.any { (it.from === folder && it.old == name) || (it.to === folder && it.new == name) }
      val arrived = !moved && cut == Cut.POWER_SOME && dice.nextBoolean()
      (if (arrived) folder.now[name] else folder.kept[name])?.let { after[name] = it }
    }
    folder.now.clear()
    folder.now.putAll(after)
    folder.now.values.filterIsInstance<Folder>().forEach { lose(it, cut, undone) }
  }

  fun files(at: Folder = root, path: String = ""): Map<String, String> = at.now.entries.flatMap { (name, node) ->
    when (node) {
      is Bytes -> listOf("$path$name" to String(node.value))
      is Folder -> files(node, "$path$name/").toList()
    }
  }.toMap()
}

/** Keys that are there from the moment they are made, and gone from the moment they are deleted. */
class FakeHardware(private val disk: FakeDisk) : Hardware {
  val keys = mutableMapOf<String, Int>()
  private var made = 0
  /** What the Keystore does now, by the number of times it was opened again. */
  var trouble: (Int) -> Exception? = { null }
  var again = 0

  override fun names(): List<String> = keys.keys.toList()

  /** The Keystore does not say what it has right now. */
  var silent = false

  override fun has(name: String): Boolean = if (silent) throw IOException("the Keystore is busy") else name in keys

  override fun create(name: String) = counted { keys[name] = ++made }

  override fun delete(name: String) = counted { keys.remove(name) }

  private fun counted(work: () -> Unit) {
    if (disk.steps >= disk.stopAfter) throw Stopped()
    work()
    disk.steps += 1
    if (disk.steps >= disk.stopAfter) throw Stopped()
  }

  override fun seal(name: String, plain: ByteArray, about: String): ByteArray =
    "${keys[name] ?: throw KeyMissing()}|$about|".toByteArray() + plain

  override fun open(name: String, sealed: ByteArray, about: String): ByteArray {
    trouble(again)?.let { throw it }
    val head = "${keys[name] ?: throw KeyMissing()}|$about|".toByteArray()
    if (sealed.size < head.size || !sealed.copyOf(head.size).contentEquals(head)) throw KeyWrong()
    return sealed.copyOfRange(head.size, sealed.size)
  }

  override fun again() {
    again += 1
  }
}

class FakePhone(seed: Int = 1) {
  private val dice = Random(seed)
  val disk = FakeDisk(Random(seed + 1))
  val hardware = FakeHardware(disk)
  var now = 1_000L
  val folders get() = StoreFolders(disk, hardware, { dice.nextBytes(it) }, { now })

  fun restart(cut: Cut) {
    disk.restart(cut)
    hardware.again = 0
  }

  /** Where the writing of this text is, wherever it was moved. Null when it is nowhere. */
  fun writing(text: String): String? = disk.files().entries.find { it.value == text }?.key
}
