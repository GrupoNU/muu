package org.muu.bench

import android.app.ActivityManager
import android.content.Context
import android.content.pm.PackageManager
import android.os.Build
import android.os.Debug
import android.os.Process
import android.os.SystemClock
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Log
import expo.modules.kotlin.exception.Exceptions
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.io.File
import java.io.RandomAccessFile
import java.security.KeyStore
import java.security.SecureRandom
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

private const val ALIAS = "bench"

/** What the benchmark needs of the phone and no library of the app gives. */
class BenchModule : Module() {
  private val context: Context get() = appContext.reactContext ?: throw Exceptions.ReactContextLost()
  private val root get() = File(context.noBackupFilesDir, "bench").apply { mkdirs() }

  override fun definition() = ModuleDefinition {
    Name("Bench")

    Function("root") { root.path }

    Function("info") {
      val memory = ActivityManager.MemoryInfo()
      val manager = context.getSystemService(Context.ACTIVITY_SERVICE) as ActivityManager
      manager.getMemoryInfo(memory)
      mapOf(
        "model" to "${Build.MANUFACTURER} ${Build.MODEL}",
        "android" to Build.VERSION.RELEASE,
        "sdk" to Build.VERSION.SDK_INT,
        "abi" to (if (Process.is64Bit()) Build.SUPPORTED_64_BIT_ABIS else Build.SUPPORTED_32_BIT_ABIS).first(),
        "cores" to Runtime.getRuntime().availableProcessors(),
        "ramMb" to (memory.totalMem shr 20).toInt(),
        "ramFreeMb" to (memory.availMem shr 20).toInt(),
        "lowRam" to manager.isLowRamDevice,
        "diskFreeMb" to (root.usableSpace shr 20).toInt(),
        "strongBox" to (Build.VERSION.SDK_INT >= 28 && context.packageManager.hasSystemFeature(PackageManager.FEATURE_STRONGBOX_KEYSTORE)),
      )
    }

    /** What the launcher asked for: `am start --es run full`. */
    Function("asked") { name: String -> appContext.currentActivity?.intent?.getStringExtra(name) }
    Function("sinceStart") { (SystemClock.elapsedRealtime() - Process.getStartElapsedRealtime()).toDouble() }

    Function("memory") {
      val info = Debug.MemoryInfo().also { Debug.getMemoryInfo(it) }
      mapOf("pssMb" to info.totalPss / 1024.0, "nativeMb" to Debug.getNativeHeapAllocatedSize() / 1048576.0)
    }

    Function("files") {
      root.walkTopDown().filter { it.isFile }.associate { it.relativeTo(root).path to it.length().toDouble() }
    }
    Function("erase") { name: String -> File(root, name).deleteRecursively() }
    Function("write") { name: String, text: String -> File(root, name).writeText(text) }
    Function("read") { name: String -> File(root, name).let { if (it.exists()) it.readText() else null } }
    Function("log") { text: String -> text.chunked(3000).forEach { Log.i("MuuBench", it) } }
    Function("kill") { Process.killProcess(Process.myPid()) }

    /** Turns over `bytes` bytes of a file, as a failing disk would. */
    Function("damage") { name: String, at: Double, bytes: Int ->
      RandomAccessFile(File(root, name), "rw").use { file ->
        val part = ByteArray(bytes)
        file.seek(at.toLong())
        file.readFully(part)
        for (i in part.indices) part[i] = (part[i].toInt() xor 0xff).toByte()
        file.seek(at.toLong())
        file.write(part)
      }
    }

    /**
     * The database's key as the app would keep it: 32 random bytes, sealed with
     * a key of the phone's hardware that needs no unlocking. Returns how long
     * opening it takes, and the key.
     */
    Function("key") {
      val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
      val file = File(context.noBackupFilesDir, "bench.key")
      if (!file.exists() || !store.containsAlias(ALIAS)) {
        KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore").run {
          init(
            KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
              .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
              .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
              .setKeySize(256)
              .build()
          )
          generateKey()
        }
        val cipher = Cipher.getInstance("AES/GCM/NoPadding").apply { init(Cipher.ENCRYPT_MODE, store.getKey(ALIAS, null)) }
        file.writeBytes(cipher.iv + cipher.doFinal(ByteArray(32).also { SecureRandom().nextBytes(it) }))
      }
      val before = System.nanoTime()
      val sealed = file.readBytes()
      val key = Cipher.getInstance("AES/GCM/NoPadding").run {
        init(Cipher.DECRYPT_MODE, store.getKey(ALIAS, null) as SecretKey, GCMParameterSpec(128, sealed, 0, 12))
        doFinal(sealed, 12, sealed.size - 12)
      }
      mapOf("ms" to (System.nanoTime() - before) / 1e6, "hex" to key.joinToString("") { "%02x".format(it) })
    }
  }
}
