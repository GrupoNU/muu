package expo.modules.muustore

import android.content.ContentProvider
import android.content.ContentValues
import android.content.Context
import android.database.Cursor
import android.net.Uri
import android.util.Log
import expo.modules.muustore.folder.StoreFolders
import java.io.File
import java.security.SecureRandom

internal fun storeRoot(context: Context) = File(context.noBackupFilesDir, "mail")

internal fun storeFolders(context: Context): StoreFolders {
  val random = SecureRandom()
  return StoreFolders(PhoneDisk(storeRoot(context)), PhoneKeys(), { ByteArray(it).also(random::nextBytes) }, System::currentTimeMillis)
}

/**
 * Finishes what an order to erase left halfway, when the process starts and before
 * anything else of the app, whoever started it: a tap, a notice or the system.
 *
 * It obeys orders that are written down, and decides nothing.
 */
class EraseFirst : ContentProvider() {
  override fun onCreate(): Boolean {
    val context = context ?: return false
    try {
      // Nearly always there is nothing, and it is one question to the disk.
      if (File(storeRoot(context), ".erase").exists()) storeFolders(context).carryOutAll()
    } catch (error: Exception) {
      // The app tries again, and says it when it cannot. Without the reason's own words: they may name files.
      Log.w("MuuStore", "An order to erase could not be finished yet (${error.javaClass.simpleName})")
    }
    return true
  }

  override fun query(uri: Uri, projection: Array<String>?, selection: String?, args: Array<String>?, order: String?): Cursor? = null

  override fun getType(uri: Uri): String? = null

  override fun insert(uri: Uri, values: ContentValues?): Uri? = null

  override fun delete(uri: Uri, selection: String?, args: Array<String>?): Int = 0

  override fun update(uri: Uri, values: ContentValues?, selection: String?, args: Array<String>?): Int = 0
}
