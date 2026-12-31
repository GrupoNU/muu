package expo.modules.muustore.folder

import java.io.IOException
import java.security.MessageDigest

private const val KEYS = "keys"
private const val SECOND = "keys.2"
private const val WHOSE = "whose"
private const val ABOUT = "about"
private const val ASIDE = ".aside"
private const val ERASE = ".erase"
private const val SALT = 16
private const val RESERVE = "reserve"
/** Room for a draft and for what SQLite writes besides. */
private const val RESERVE_SIZE = 4 * 1024 * 1024

/** What is found on opening a store. */
sealed interface Opened {
  class Open(val keys: Keys) : Opened

  /** There is no folder of that name. */
  data object Absent : Opened

  /** Its key is not there, or opens neither copy of `keys`. Two looks said so. It may still come back. */
  data object Lost : Opened

  /** There is an order to erase it. */
  data object Erasing : Opened
}

/** Something set aside, by what can be known without opening anything. */
class Aside(val name: String, val reason: String, val store: String, val since: Long, val shown: Long, val days: Int, val lastDay: Long, val overdue: Long)

/** The folders an order reaches: stores, and what was set aside. */
class Targets(val stores: List<String>, val asides: List<String>)

/** When it is not `whole`, it could not be known yet what else it reaches. */
class Order(val id: String, val reason: String, val targets: Targets, val whole: Boolean)

/**
 * The folders where the mail of each sign-in lives (docs/specs/L2-mobile-store.md
 * §4.1, §5, §6).
 *
 * One rule is above the others: **what somebody was writing is erased by an order and
 * by nothing else.** A key that is missing, a record that is missing or an account that is
 * not listed set it aside, by renaming its folder. So everything here that deletes
 * is one of three: [carryOut], that does what an order says; [eraseCopy], of what
 * can be downloaded again; and what [holdsWriting] looked at and found empty.
 *
 * It uses nothing of Android, to be tested with a disk whose power goes at any step.
 */
class StoreFolders(
  private val disk: Disk,
  private val hardware: Hardware,
  private val random: (Int) -> ByteArray,
  private val now: () -> Long,
) {
  // -------------------------------------------------------------------------
  // stores
  // -------------------------------------------------------------------------

  /** The stores there are, without those set aside. */
  fun stores(): List<String> = if (disk.exists("")) disk.list("").filter { !it.startsWith(".") } else emptyList()

  /** A new one, with its key. It is there for good, or it will be found without `keys` and empty. */
  fun create(name: String, server: String, address: String) {
    check(name)
    if (disk.exists(name) || hardware.has(name)) throw IOException("There is a store with that name")
    disk.makeFolder("")
    disk.makeFolder(name)
    val salt = random(SALT)
    disk.write("$name/$WHOSE", salt + digest(salt, server, address))
    hardware.create(name)
    writeKeys(name, name, Keys(server, address, emptyList()))
    disk.sync("")
  }

  private fun writeKeys(folder: String, key: String, keys: Keys) {
    val plain = keys.toBytes()
    // One after the other, and each one on the disk: there is always a good one.
    for (file in listOf(KEYS, SECOND)) {
      disk.write("$folder/$file", hardware.seal(key, plain, key))
      disk.sync(folder)
    }
  }

  /**
   * Opens a store. Throws when nobody knows, as when the Keystore fails in a way of
   * its own: then nothing has to be moved, and the next start tries again.
   */
  fun open(name: String): Opened {
    check(name)
    if (orders().any { name in it.targets.stores }) return Opened.Erasing
    if (!disk.exists(name)) return Opened.Absent
    return openAt(name, name)
  }

  private fun openAt(folder: String, key: String): Opened {
    val first = look(folder, key)
    if (first is Opened.Open) return first
    // The Keystore has bad moments. What it says once is not enough.
    hardware.again()
    return look(folder, key)
  }

  private fun look(folder: String, key: String): Opened {
    var unknown: Throwable? = null
    val found = listOf(KEYS, SECOND).map { file ->
      try {
        disk.read("$folder/$file")?.let { hardware.open(key, it, key) }
      } catch (_: KeyMissing) {
        null
      } catch (_: KeyWrong) {
        null
      } catch (error: Exception) {
        unknown = error
        null
      }
    }
    val good = found.firstOrNull { it != null }
    if (good == null) {
      unknown?.let { throw it }
      return Opened.Lost
    }
    val keys = Keys.read(good)
    // The first one is always the newest. A second that is behind, or damaged, would
    // lose an account the day the first one fails.
    if (unknown == null && (found[0] == null || found[1] == null || !found[0].contentEquals(found[1]))) {
      writeKeys(folder, key, keys)
    }
    return Opened.Open(keys)
  }

  /**
   * The keys of an account, made the first time. Throws when there is something of
   * that account and no key for it: another one would never open it. And when the keys
   * are of another address: after a restore, an id can name another mailbox.
   */
  fun account(name: String, id: String, address: String): AccountKeys {
    val keys = (open(name) as? Opened.Open)?.keys ?: throw IOException("The store is not open")
    keys.account(id)?.let {
      if (!it.address.equals(address, ignoreCase = true)) throw IOException("That account was of another address")
      return it
    }
    if (holdsWriting("$name/${folderOf(id)}")) throw IOException("There is writing without its key")
    val made = AccountKeys(id, address, random(Keys.SIZE), random(Keys.SIZE), random(Keys.SIZE))
    disk.makeFolder("$name/${folderOf(id)}")
    writeKeys(name, name, keys.with(made))
    return made
  }

  /** The downloaded mail of an account, which can be downloaded again. Nothing else. */
  fun eraseCopy(name: String, id: String) {
    check(name)
    eraseCopyIn("$name/${folderOf(id)}")
  }

  fun eraseCopies(name: String) {
    check(name)
    for (account in accountsIn(name)) eraseCopyIn("$name/$account")
  }

  private fun eraseCopyIn(folder: String) {
    if (!disk.exists(folder)) return
    for (file in disk.list(folder)) if (isCopy(file)) disk.delete("$folder/$file")
  }

  private fun accountsIn(folder: String): List<String> =
    if (disk.exists(folder)) disk.list(folder).filter { it !in setOf(KEYS, SECOND, WHOSE, ABOUT) && !it.endsWith(".new") } else emptyList()

  /**
   * Whether there is anything of an account besides its copy. Whatever is not known to
   * be a copy counts as writing.
   */
  private fun holdsWriting(folder: String): Boolean =
    disk.exists(folder) && disk.list(folder).any { !isCopy(it) && !(it == OUTGOING && disk.list("$folder/$it").isEmpty()) }

  // -------------------------------------------------------------------------
  // a full disk
  // -------------------------------------------------------------------------

  /**
   * A file next to `own.db` that is there only to be deleted when there is no room for what
   * somebody writes. It never makes the folder of an account. It has bytes, and not zeros,
   * that some disks would not give a place to.
   */
  fun keepReserve(name: String, id: String) {
    check(name)
    val folder = "$name/${folderOf(id)}"
    if (!disk.exists(folder) || disk.exists("$folder/$RESERVE")) return
    try {
      disk.write("$folder/$RESERVE", random(RESERVE_SIZE))
    } catch (error: IOException) {
      // Half of one would take the last room there is, and give none back.
      attempt { disk.delete("$folder/$RESERVE.new") }
      throw error
    }
  }

  /**
   * Room for what somebody writes, with nothing that is theirs: first the files that messages
   * brought, that can be downloaded again and whose deletion needs no room, of every store that
   * is in use. With an account, its reserve too. It goes as far as it can. True when something went.
   */
  fun makeRoom(name: String?, id: String?): Boolean {
    var isMore = false
    fun give(path: String) = attempt {
      if (disk.exists(path)) {
        disk.delete(path)
        isMore = true
      }
    }
    attempt { for (store in stores()) for (account in accountsIn(store)) give("$store/$account/$FILES") }
    if (name != null && id != null) {
      check(name)
      give("$name/${folderOf(id)}/$RESERVE")
    }
    return isMore
  }

  /** Whether somebody wrote anything with an account, by what its folder has. */
  fun isWritten(name: String, id: String): Boolean {
    check(name)
    return holdsWriting("$name/${folderOf(id)}")
  }

  private fun storeHoldsWriting(folder: String): Boolean = accountsIn(folder).any { holdsWriting("$folder/$it") }

  // -------------------------------------------------------------------------
  // setting aside
  // -------------------------------------------------------------------------

  /**
   * Takes a store out of the way without erasing what somebody was writing. Its copy goes.
   * The name it has now, or null when there was nothing to keep.
   */
  fun setAside(name: String, reason: String): String? {
    check(name)
    if (!disk.exists(name) || orders().any { name in it.targets.stores }) return null
    eraseCopies(name)
    if (!storeHoldsWriting(name)) {
      // Nothing of anybody: a store that was never used, or that did not get to be one.
      hardware.delete(name)
      disk.delete(name)
      disk.sync("")
      return null
    }
    val aside = newAside()
    disk.write("$name/$ABOUT", aboutOf(reason, name))
    disk.sync(name)
    disk.rename(name, "$ASIDE/$aside")
    disk.sync(ASIDE)
    disk.sync("")
    return aside
  }

  /**
   * The same for one account of a store that goes on being used. If the account comes
   * back it gets other keys: these go with what they open.
   */
  fun setAsideAccount(name: String, id: String, reason: String): String? {
    check(name)
    if (orders().any { name in it.targets.stores }) return null
    // Without them nothing is moved: what was written would go without what opens it.
    val keys = (open(name) as? Opened.Open)?.keys ?: throw IOException("The store does not open")
    val aside = moveAside(name, id, reason, keys)
    if (keys.account(id) != null) writeKeys(name, name, keys.without(id))
    return aside
  }

  private fun moveAside(name: String, id: String, reason: String, keys: Keys): String? {
    val folder = "$name/${folderOf(id)}"
    if (!disk.exists(folder)) return null
    eraseCopyIn(folder)
    if (!holdsWriting(folder)) {
      disk.delete(folder)
      disk.sync(name)
      return null
    }
    val aside = newAside()
    val target = "$ASIDE/$aside"
    disk.makeFolder(target)
    // What opens it goes first, and opens nothing else. A folder with this alone is of nobody.
    disk.read("$name/$WHOSE")?.let { disk.write("$target/$WHOSE", it) }
    writeKeys(target, name, Keys(keys.server, keys.address, listOfNotNull(keys.account(id))))
    disk.write("$target/$ABOUT", aboutOf(reason, name))
    disk.sync(target)
    disk.sync(ASIDE)
    disk.rename(folder, "$target/${folderOf(id)}")
    disk.sync(target)
    disk.sync(name)
    return aside
  }

  private fun newAside(): String {
    disk.makeFolder("")
    disk.makeFolder(ASIDE)
    disk.sync("")
    return hex(random(8))
  }

  fun asides(): List<Aside> = asideNames().mapNotNull { name ->
    val folder = "$ASIDE/$name"
    if (!storeHoldsWriting(folder)) {
      // It was cut before anything came in.
      disk.delete(folder)
      return@mapNotNull null
    }
    val about = about(name)
    Aside(name, about["reason"] ?: "unknown", about["key"].orEmpty(), long(about, "since"), long(about, "shown"), long(about, "days").toInt(), long(about, "lastDay"), long(about, "overdue"))
  }

  private fun asideNames(): List<String> = if (disk.exists(ASIDE)) disk.list(ASIDE) else emptyList()

  /** What the rules about its ending need to remember. The rules are in keeper.ts. */
  fun note(name: String, shown: Long, days: Int, lastDay: Long, overdue: Long) {
    check(name)
    val about = about(name) + mapOf("shown" to "$shown", "days" to "$days", "lastDay" to "$lastDay", "overdue" to "$overdue")
    disk.write("$ASIDE/$name/$ABOUT", text(about))
    disk.sync("$ASIDE/$name")
  }

  /** The keys of something set aside. It is for whoever has a right to see it, which this does not check. */
  fun openAside(name: String): Opened {
    check(name)
    if (orders().any { name in it.targets.asides }) return Opened.Erasing
    if (!disk.exists("$ASIDE/$name")) return Opened.Absent
    return openAt("$ASIDE/$name", keyOf(name))
  }

  private fun about(aside: String): Map<String, String> =
    disk.read("$ASIDE/$aside/$ABOUT")?.toString(Charsets.UTF_8).orEmpty().lines()
      .filter { '=' in it }.associate { it.substringBefore('=') to it.substringAfter('=') }

  private fun aboutOf(reason: String, key: String) = text(mapOf("reason" to reason.replace(Regex("[^a-zA-Z]"), ""), "since" to "${now()}", "key" to key))

  private fun text(about: Map<String, String>) = about.entries.joinToString("\n") { "${it.key}=${it.value}" }.toByteArray()

  private fun long(about: Map<String, String>, key: String) = about[key]?.toLongOrNull() ?: 0

  /** The hardware key that opens something set aside. */
  private fun keyOf(aside: String): String = about(aside)["key"].orEmpty()

  // -------------------------------------------------------------------------
  // orders to erase
  // -------------------------------------------------------------------------

  /** Whether a folder was of that address at that server, without opening it. */
  private fun isOf(folder: String, server: String, address: String): Boolean {
    val whose = disk.read("$folder/$WHOSE") ?: return false
    if (whose.size <= SALT) return false
    return MessageDigest.isEqual(whose.copyOfRange(SALT, whose.size), digest(whose.copyOf(SALT), server, address))
  }

  fun asidesOf(server: String, address: String): List<String> =
    asideNames().filter { isOf("$ASIDE/$it", server, address) }

  /**
   * What an order for a server and an address reaches: the store of its session, and
   * everything else here of the same person, whatever its name. Never `others`, which
   * are the stores of the other sign-ins of the phone.
   */
  fun targets(store: String?, server: String, address: String, others: List<String>): Targets {
    store?.let(::check)
    val stores = stores().filter { it == store || (it !in others && isOf(it, server, address)) }
    // One that is not there any more may have left its key.
    return Targets((stores + listOfNotNull(store)).distinct(), asidesOf(server, address))
  }

  /**
   * Writes an order down, before anything is erased. After this it is carried out, whatever
   * happens. With a server and an address it is one whose [targets] could not be looked for:
   * the rest of what was set aside until now is found when the disk answers.
   */
  fun order(reason: String, targets: Targets, server: String? = null, address: String? = null): String {
    checkAll(targets)
    val id = hex(random(8))
    disk.makeFolder("")
    disk.makeFolder(ERASE)
    val lines = listOf("reason=${reason.replace(Regex("[^a-zA-Z]"), "")}") + targets.stores.map { "store=$it" } + targets.asides.map { "aside=$it" } +
      if (server == null || address == null) emptyList() else listOf("made=${now()}", "server=${hex(server.toByteArray())}", "address=${hex(address.toByteArray())}")
    disk.write("$ERASE/$id", lines.joinToString("\n").toByteArray())
    disk.sync(ERASE)
    disk.sync("")
    return id
  }

  fun orders(): List<Order> {
    if (!disk.exists(ERASE)) return emptyList()
    return disk.list(ERASE).filter { !it.endsWith(".new") }.mapNotNull { id ->
      val lines = disk.read("$ERASE/$id")?.toString(Charsets.UTF_8)?.lines() ?: return@mapNotNull null
      fun all(kind: String) = lines.filter { it.startsWith("$kind=") }.map { it.substringAfter('=') }
      fun of(kind: String) = all(kind).filter(NAME::matches)
      val rest = setAsideBefore(all("made").firstOrNull()?.toLongOrNull(), all("server").firstOrNull(), all("address").firstOrNull())
      Order(id, of("reason").firstOrNull() ?: "unknown", Targets(of("store"), (of("aside") + rest.orEmpty()).distinct()), rest != null)
    }
  }

  /** What was set aside later is of somebody who signed in again. Null when it cannot be known now. */
  private fun setAsideBefore(made: Long?, server: String?, address: String?): List<String>? {
    if (made == null || server == null || address == null) return emptyList()
    return try {
      asidesOf(unhex(server), unhex(address)).filter { long(about(it), "since") <= made }
    } catch (_: IOException) {
      null
    }
  }

  /**
   * Erases, keys first: from then on nothing can be read, wherever this is cut. It goes
   * as far as it can. True when nothing is left.
   */
  fun carryOut(targets: Targets): Boolean {
    checkAll(targets)
    // A key may still open something that this order does not reach. When that cannot be
    // known, the keys of what was set aside stay: without its files one opens nothing.
    val others = try {
      (asideNames() - targets.asides.toSet()).map(::keyOfOrNone) + (stores() - targets.stores.toSet())
    } catch (_: IOException) {
      listOf("")
    }
    val asideKeys = if ("" in others) emptyList() else targets.asides.map(::keyOfOrNone).filter { it.isNotEmpty() }
    val keys = (targets.stores + asideKeys).distinct() - others.toSet()
    for (key in keys) attempt { hardware.delete(key) }
    for (store in targets.stores) attempt { disk.delete(store) }
    for (aside in targets.asides) attempt { disk.delete("$ASIDE/$aside") }
    if (disk.exists(ASIDE)) attempt { disk.sync(ASIDE) }
    if (disk.exists("")) attempt { disk.sync("") }
    return try {
      isGone(targets, keys)
    } catch (_: Exception) {
      false
    }
  }

  /** Looks, and does not trust what was done. */
  private fun isGone(targets: Targets, keys: List<String>): Boolean {
    val left = targets.stores.any(disk::exists) || targets.asides.any { disk.exists("$ASIDE/$it") }
    return !left && keys.none(hardware::has)
  }

  private fun keyOfOrNone(aside: String): String = try {
    keyOf(aside)
  } catch (_: IOException) {
    ""
  }

  private fun attempt(work: () -> Unit) {
    try {
      work()
    } catch (_: Exception) {
      // The next thing has to be tried all the same. What is left is seen at the end.
    }
  }

  /** What was ordered before and may not have ended. It runs when the process starts, before anything else. */
  fun carryOutAll(): Boolean = orders().map { carryOut(it.targets) && it.whole }.all { it }

  /** The record of the sign-in is gone too: the order can go. False, and it stays, while something is left. */
  fun finish(id: String): Boolean {
    check(id)
    val order = orders().find { it.id == id } ?: return true
    if (!carryOut(order.targets) || !order.whole) return false
    disk.delete("$ERASE/$id")
    disk.sync(ERASE)
    return true
  }

  /**
   * Keys that open nothing that is here. A power cut can leave one behind. None goes when
   * it is not known which ones are needed: without the folder, or with something set aside
   * that does not say what opens it.
   */
  fun forgetUnusedKeys() {
    if (!disk.exists("")) return
    val aside = asideNames().map(::keyOf)
    if ("" in aside) return
    val used = stores() + aside + orders().flatMap { it.targets.stores }
    for (name in hardware.names()) if (name !in used) hardware.delete(name)
  }

  // -------------------------------------------------------------------------

  /**
   * Every name before the first thing goes. This is what erases, and to a disk an empty
   * name is the folder with everybody's.
   */
  private fun checkAll(targets: Targets) = (targets.stores + targets.asides).forEach(::check)

  private fun check(name: String) {
    if (!NAME.matches(name)) throw IOException("Not a name")
  }

  companion object {
    const val OUTGOING = "outgoing"
    private val NAME = Regex("[A-Za-z0-9_-]{1,64}")
    private val PLAIN = Regex("[a-z0-9_-]{1,64}")

    private const val FILES = "files"

    /** What can go without anybody losing anything. */
    private fun isCopy(file: String) = file == FILES || file == RESERVE || file == "$RESERVE.new" || file == "mail.db" || file.startsWith("mail.db-")

    /** Where something set aside is, from the folder of all of them. */
    fun asideAt(name: String) = "$ASIDE/$name"

    /** The folder of an account. Not every disk tells "A" from "a", so whatever is not plain gets another name. */
    fun folderOf(id: String): String =
      if (PLAIN.matches(id)) id else "=" + hex(MessageDigest.getInstance("SHA-256").digest(id.toByteArray()))

    private fun digest(salt: ByteArray, server: String, address: String): ByteArray =
      MessageDigest.getInstance("SHA-256").digest(salt + "${server.lowercase()}\n${address.lowercase()}".toByteArray())

    private fun hex(bytes: ByteArray) = bytes.joinToString("") { "%02x".format(it) }

    private fun unhex(text: String) = String(text.chunked(2).map { it.toInt(16).toByte() }.toByteArray())
  }
}
