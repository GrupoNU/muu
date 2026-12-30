package expo.modules.muustore

import android.content.Context
import android.os.PowerManager
import expo.modules.kotlin.exception.Exceptions
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import expo.modules.muustore.folder.AccountKeys
import expo.modules.muustore.folder.Opened
import expo.modules.muustore.folder.SealedFiles
import expo.modules.muustore.folder.StoreFolders
import expo.modules.muustore.folder.Targets
import java.io.File
import java.security.SecureRandom

/** The folders and the keys of the mail on the phone, for JavaScript. The rules are in folder/. */
class MuuStoreModule : Module() {
  private val context get() = appContext.reactContext ?: throw Exceptions.ReactContextLost()
  private val folders by lazy { storeFolders(context) }
  private val files by lazy { SealedFiles(storeRoot(context)) { ByteArray(it).also(SecureRandom()::nextBytes) } }

  override fun definition() = ModuleDefinition {
    Name("MuuStore")

    // One queue for all of them, which is that of the module: one at a time.
    AsyncFunction("stores") { folders.stores() }
    AsyncFunction("create") { name: String, server: String, address: String -> folders.create(name, server, address) }
    AsyncFunction("open") { name: String -> said(name, folders.open(name)) }
    AsyncFunction("openAside") { name: String -> said(StoreFolders.asideAt(name), folders.openAside(name)) }
    AsyncFunction("account") { name: String, id: String, address: String -> said(name, folders.account(name, id, address)) }
    AsyncFunction("isWritten") { name: String, id: String -> folders.isWritten(name, id) }
    AsyncFunction("eraseCopy") { name: String, id: String? ->
      if (id == null) folders.eraseCopies(name) else folders.eraseCopy(name, id)
    }

    AsyncFunction("setAside") { name: String, id: String?, reason: String ->
      if (id == null) folders.setAside(name, reason) else folders.setAsideAccount(name, id, reason)
    }
    AsyncFunction("asides") {
      folders.asides().map {
        mapOf(
          "name" to it.name, "reason" to it.reason, "store" to it.store, "since" to it.since.toDouble(), "shown" to it.shown.toDouble(),
          "days" to it.days, "lastDay" to it.lastDay.toDouble(), "overdue" to it.overdue.toDouble()
        )
      }
    }
    AsyncFunction("asidesOf") { server: String, address: String -> folders.asidesOf(server, address) }
    AsyncFunction("note") { name: String, shown: Double, days: Int, lastDay: Double, overdue: Double ->
      folders.note(name, shown.toLong(), days, lastDay.toLong(), overdue.toLong())
    }

    AsyncFunction("targets") { store: String?, server: String, address: String, others: List<String> ->
      folders.targets(store, server, address, others).let { mapOf("stores" to it.stores, "asides" to it.asides) }
    }
    AsyncFunction("order") { reason: String, stores: List<String>, asides: List<String>, server: String?, address: String? ->
      folders.order(reason, Targets(stores, asides), server, address)
    }
    AsyncFunction("carryOut") { stores: List<String>, asides: List<String> -> folders.carryOut(Targets(stores, asides)) }
    AsyncFunction("orders") {
      folders.orders().map { mapOf("id" to it.id, "reason" to it.reason, "stores" to it.targets.stores, "asides" to it.targets.asides) }
    }
    AsyncFunction("finish") { id: String -> folders.finish(id) }
    AsyncFunction("forgetUnusedKeys") { folders.forgetUnusedKeys() }

    AsyncFunction("sealBlock") { account: String, name: String, key: String, about: String, number: Int, bytes: ByteArray, last: Boolean ->
      files.add(account, name, unhex(key), about, number, bytes, last)
    }
    AsyncFunction("sealedBlocks") { account: String, name: String -> files.blocks(account, name) }
    // As text, with one character for each byte.
    AsyncFunction("openBlock") { account: String, name: String, key: String, about: String, number: Int ->
      String(files.read(account, name, unhex(key), about, number), Charsets.ISO_8859_1)
    }
    AsyncFunction("eraseSealed") { account: String, name: String -> files.erase(account, name) }
    AsyncFunction("sealedNames") { account: String -> files.names(account) }
    AsyncFunction("conditions") {
      val power = context.getSystemService(Context.POWER_SERVICE) as PowerManager
      mapOf("free" to context.noBackupFilesDir.usableSpace.toDouble(), "saving" to power.isPowerSaveMode)
    }
  }

  private fun said(store: String, opened: Opened): Map<String, Any> = when (opened) {
    Opened.Absent -> mapOf("status" to "absent")
    Opened.Lost -> mapOf("status" to "lost")
    Opened.Erasing -> mapOf("status" to "erasing")
    is Opened.Open -> mapOf(
      "status" to "open",
      "server" to opened.keys.server,
      "address" to opened.keys.address,
      "accounts" to opened.keys.accounts.map { said(store, it) }
    )
  }

  private fun said(store: String, account: AccountKeys): Map<String, String> = mapOf(
    "id" to account.id,
    "address" to account.address,
    "folder" to File(File(storeRoot(context), store), StoreFolders.folderOf(account.id)).path,
    "mail" to hex(account.mail),
    "own" to hex(account.own),
    "files" to hex(account.files)
  )

  private fun hex(bytes: ByteArray) = bytes.joinToString("") { "%02x".format(it) }

  private fun unhex(text: String) = ByteArray(text.length / 2) { text.substring(2 * it, 2 * it + 2).toInt(16).toByte() }
}
