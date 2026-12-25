package expo.modules.muustore.folder

import java.io.IOException

/**
 * What the folders of the stores need of a disk. Each call that changes something
 * is one step, so that a test can stop the phone after any of them.
 *
 * A step that was done is seen at once and may be forgotten in a power cut. Only
 * [sync] and what is inside a file that was [write]n are sure to stay.
 */
interface Disk {
  fun exists(path: String): Boolean

  /** Names right inside. Throws when it cannot say: "I cannot read it" is not "it is empty". */
  @Throws(IOException::class)
  fun list(path: String): List<String>

  /** Null when there is no such file. Throws when there is and it cannot be read. */
  @Throws(IOException::class)
  fun read(path: String): ByteArray?

  /** The new file whole, or the one there was. Its name is sure to stay after [sync] of its folder. */
  @Throws(IOException::class)
  fun write(path: String, bytes: ByteArray)

  @Throws(IOException::class)
  fun makeFolder(path: String)

  /** Whole or not at all, inside the same disk. */
  @Throws(IOException::class)
  fun rename(from: String, to: String)

  /** A file or a folder with everything in it. Nothing there is not a failure. */
  @Throws(IOException::class)
  fun delete(path: String)

  /** What was made, renamed or deleted right inside a folder stays after a power cut. */
  @Throws(IOException::class)
  fun sync(folder: String)
}

/** There is no such key in this phone's hardware. */
class KeyMissing : Exception()

/** The key is there and did not seal this. */
class KeyWrong : Exception()

/**
 * The keys in the phone's security hardware. Anything it throws that is neither
 * [KeyMissing] nor [KeyWrong] means that nobody knows, and passes.
 */
interface Hardware {
  /** For tidying up, and for nothing else: Android answers "none" also when it could not ask. */
  fun names(): List<String>

  /** Throws when the phone cannot say. */
  fun has(name: String): Boolean

  fun create(name: String)

  fun delete(name: String)

  fun seal(name: String, plain: ByteArray, about: String): ByteArray

  @Throws(KeyMissing::class, KeyWrong::class)
  fun open(name: String, sealed: ByteArray, about: String): ByteArray

  /** Opens the system's store of keys again, for a second look. */
  fun again()
}
