package expo.modules.muustore.folder

import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.DataInputStream
import java.io.DataOutputStream
import java.io.IOException

private const val VERSION = 1
private const val MOST_ACCOUNTS = 1000

/** The keys of one account's files, and whose they are. */
class AccountKeys(val id: String, val address: String, val mail: ByteArray, val own: ByteArray, val files: ByteArray)

/**
 * What the file `keys` of a store says when it is open. It names its owner for the
 * day when the record of the sign-in is not there.
 */
class Keys(val server: String, val address: String, val accounts: List<AccountKeys>) {
  fun account(id: String): AccountKeys? = accounts.find { it.id == id }

  fun with(account: AccountKeys) = Keys(server, address, accounts.filter { it.id != account.id } + account)

  fun without(id: String) = Keys(server, address, accounts.filter { it.id != id })

  fun toBytes(): ByteArray {
    val out = ByteArrayOutputStream()
    DataOutputStream(out).run {
      writeByte(VERSION)
      writeUTF(server)
      writeUTF(address)
      writeInt(accounts.size)
      for (account in accounts) {
        writeUTF(account.id)
        writeUTF(account.address)
        for (key in listOf(account.mail, account.own, account.files)) write(key)
      }
    }
    return out.toByteArray()
  }

  companion object {
    const val SIZE = 32

    /** Throws for what this version cannot read: a newer app wrote it. It is not a reason to lose anything. */
    @Throws(IOException::class)
    fun read(bytes: ByteArray): Keys = DataInputStream(ByteArrayInputStream(bytes)).run {
      val version = readByte().toInt()
      if (version != VERSION) throw IOException("Keys of version $version")
      val server = readUTF()
      val address = readUTF()
      val count = readInt()
      if (count !in 0..MOST_ACCOUNTS) throw IOException("Keys that make no sense")
      Keys(server, address, List(count) {
        AccountKeys(readUTF(), readUTF(), key(), key(), key())
      })
    }

    private fun DataInputStream.key() = ByteArray(SIZE).also(::readFully)
  }
}
