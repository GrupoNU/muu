package org.muu.storetest

import android.app.Activity
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.os.Bundle
import android.os.Process
import android.util.Log
import expo.modules.muustore.PhoneDisk
import expo.modules.muustore.PhoneKeys
import expo.modules.muustore.folder.Disk
import expo.modules.muustore.folder.Hardware
import expo.modules.muustore.folder.Opened
import expo.modules.muustore.folder.StoreFolders
import java.io.File
import java.security.KeyStore
import java.security.SecureRandom

private const val SERVER = "https://mail.example.com"
private const val ANA = "ana@example.com"
private const val LETTER = "Dear Luis"

private fun say(line: String) = Log.i("MUUSTORE", line)

/** The system closes the process here, with no time for anything. */
private class Counted(private val left: Int) {
  private var done = 0

  fun <T> step(work: () -> T): T {
    if (done == left) Process.killProcess(Process.myPid())
    return work().also { done += 1 }
  }
}

private class CutDisk(private val disk: Disk, private val count: Counted) : Disk by disk {
  override fun write(path: String, bytes: ByteArray) = count.step { disk.write(path, bytes) }
  override fun makeFolder(path: String) = if (disk.exists(path)) Unit else count.step { disk.makeFolder(path) }
  override fun rename(from: String, to: String) = count.step { disk.rename(from, to) }
  override fun delete(path: String) = count.step { disk.delete(path) }
  override fun sync(folder: String) = count.step { disk.sync(folder) }
}

private class CutKeys(private val keys: Hardware, private val count: Counted) : Hardware by keys {
  override fun create(name: String) = count.step { keys.create(name) }
  override fun delete(name: String) = count.step { keys.delete(name) }
}

private class Phone(context: Context) {
  val root = File(context.noBackupFilesDir, "mail")
  private val random = SecureRandom()

  fun folders(cutAfter: Int = Int.MAX_VALUE): StoreFolders {
    val count = Counted(cutAfter)
    return StoreFolders(CutDisk(PhoneDisk(root), count), CutKeys(PhoneKeys(), count), { ByteArray(it).also(random::nextBytes) }, System::currentTimeMillis)
  }

  val aliases get() = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }.aliases().toList().filter { it.startsWith("muu.store.") }
  val letters get() = if (root.exists()) root.walkTopDown().filter { it.isFile && it.name == "own.db" && it.readText() == LETTER }.toList() else emptyList()
  val orders get() = File(root, ".erase").list().orEmpty().toList()

  fun reset() {
    root.deleteRecursively()
    val keystore = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
    aliases.forEach(keystore::deleteEntry)
  }

  fun write(store: String = "one") {
    folders().create(store, SERVER, ANA)
    folders().account(store, "a1", ANA)
    File(root, "$store/a1/own.db").writeText(LETTER)
    File(root, "$store/a1/mail.db").writeText("the copy")
  }
}

class Notice : BroadcastReceiver() {
  override fun onReceive(context: Context, intent: Intent) {
    val phone = Phone(context)
    say("notice letters=${phone.letters.size} keys=${phone.aliases.size} orders=${phone.orders.size}")
  }
}

class Proof : Activity() {
  private var failed = 0
  private val phone by lazy { Phone(this) }

  private fun check(name: String, work: () -> Boolean) {
    val good = try {
      work()
    } catch (error: Exception) {
      say("info $name: $error")
      false
    }
    if (!good) failed += 1
    say("${if (good) "ok" else "FAIL"} $name")
  }

  override fun onCreate(state: Bundle?) {
    super.onCreate(state)
    val steps = intent.getIntExtra("cut", 0)
    when (intent.getStringExtra("do")) {
      "write" -> { phone.reset(); phone.write() }
      "aside" -> phone.folders(steps).setAside("one", "noRecord")
      "asideAccount" -> phone.folders(steps).setAsideAccount("one", "a1", "notListed")
      "order" -> phone.folders().run { order("wipe", targets("one", SERVER, ANA, emptyList())) }
      // In one process: in another, the order would have been carried out before this.
      "orderAndCut" -> {
        phone.folders().run { order("wipe", targets("one", SERVER, ANA, emptyList())) }
        phone.folders(steps).run { carryOut(targets("one", SERVER, ANA, emptyList())) }
      }
      "opens" -> check("it opens") { phone.folders().open("one") is Opened.Open && phone.letters.size == 1 }
      "kept" -> kept()
      "real" -> real()
      // What the next process found, before this activity did anything.
      "gone" -> {
        say("info letters=${phone.letters.size} keys=${phone.aliases.size} orders=${phone.orders.size} there=${phone.root.list()?.toList()}")
        // At least one: Android starts again, by itself, a screen whose process died.
        check("nothing is left but the order") { phone.letters.isEmpty() && phone.aliases.isEmpty() && !File(phone.root, "one").exists() && phone.orders.isNotEmpty() }
      }
    }
    say("done $failed")
  }

  /** After a cut in the middle of setting aside: the letter is there once, and opens. */
  private fun kept() = check("the letter is there, and opens") {
    val folders = phone.folders()
    folders.asides()
    if ("one" in folders.stores()) folders.setAsideAccount("one", "a1", "notListed")
    folders.forgetUnusedKeys()
    val opened = folders.asides().map { folders.openAside(it.name) }
    phone.letters.size == 1 && opened.size == 1 && opened.all { it is Opened.Open && it.keys.account("a1") != null }
  }

  private fun real() {
    phone.reset()
    phone.write()
    val before = (phone.folders().open("one") as Opened.Open).keys.account("a1")!!
    check("the keys come back the same") { before.own.contentEquals((phone.folders().open("one") as Opened.Open).keys.account("a1")!!.own) }
    check("nothing in keys can be read without the hardware") {
      listOf("keys", "keys.2").none { file ->
        val text = File(phone.root, "one/$file").readBytes().toString(Charsets.ISO_8859_1)
        ANA in text || SERVER in text || before.own.toString(Charsets.ISO_8859_1) in text
      }
    }
    check("whose it is cannot be read") { ANA !in File(phone.root, "one/whose").readBytes().toString(Charsets.ISO_8859_1) }
    check("a damaged copy is made again") {
      File(phone.root, "one/keys").writeText("??????????????????????????????????????????")
      phone.folders().open("one") is Opened.Open && File(phone.root, "one/keys").length() == File(phone.root, "one/keys.2").length()
    }
    check("the keys of another store do not open this one") {
      phone.write("two")
      File(phone.root, "two/keys").copyTo(File(phone.root, "one/keys"), true)
      File(phone.root, "two/keys").copyTo(File(phone.root, "one/keys.2"), true)
      (phone.folders().open("one") == Opened.Lost).also { phone.reset(); phone.write() }
    }
    check("a key that is not there is a lost one, and what it sealed stays") {
      KeyStore.getInstance("AndroidKeyStore").apply { load(null) }.deleteEntry("muu.store.one")
      val folders = phone.folders()
      folders.open("one") == Opened.Lost && folders.setAside("one", "keyLost") != null && phone.letters.size == 1
    }
    check("an order reaches it by whose it was") {
      phone.folders().run { carryOut(targets("three", SERVER, ANA, emptyList())) } && phone.letters.isEmpty()
    }
    check("a link is erased, and what it points to is not") {
      phone.reset()
      phone.write()
      val outside = File(phone.root.parentFile, "outside").apply { mkdirs() }
      File(outside, "of another").writeText("not mine")
      android.system.Os.symlink(outside.path, File(phone.root, "one/a1/link").path)
      val gone = phone.folders().run { carryOut(targets("one", SERVER, ANA, emptyList())) }
      val there = File(outside, "of another").exists()
      outside.deleteRecursively()
      gone && there
    }
    check("the names of the folders are not the case of the ids") {
      phone.reset()
      phone.folders().create("one", SERVER, ANA)
      val folders = listOf("aB", "Ab").map { phone.folders().account("one", it, ANA); StoreFolders.folderOf(it).lowercase() }
      folders.toSet().size == 2
    }
    phone.reset()
  }
}
