package expo.modules.muumail.webview

import android.webkit.WebResourceResponse
import java.io.File
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.CompletableFuture
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Semaphore
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicLong

/** As the server's own limit (internal/jmaphttp/imgproxy.go). */
private const val MAX_BYTES = 10L shl 20

/** And all the ones of a message together. */
private const val MAX_MESSAGE_BYTES = 60L shl 20
private const val WAIT_SECONDS = 30L
private val RASTER = Regex("image/(?:png|jpeg|gif|webp)")

/** Fewer than the six at once the server gives an account, on every message together. */
private val downloads = Semaphore(4)

/**
 * The images of one document. The document asks for them by number, at once; the
 * app says later where each one is, and the request waits.
 *
 * There are two places: a file in [folder], for the images the message brought,
 * and an address that starts with [proxy], the image proxy of the account's own
 * server. The app itself could not have one taken from anywhere else.
 */
internal class MailImages(private val folder: File, private val proxy: String) : ImageProvider {
  private val places = ConcurrentHashMap<Int, CompletableFuture<String>>()
  @Volatile private var closed = false
  private val bytes = AtomicLong()
  private val pixels = AtomicLong()
  private val connections = ConcurrentHashMap.newKeySet<HttpURLConnection>()

  private fun place(index: Int) = places.computeIfAbsent(index) { CompletableFuture<String>() }

  /** An address of the proxy, a path inside the folder, or nothing: there is no such image. */
  fun put(index: Int, where: String) {
    place(index).complete(where)
  }

  fun close() {
    closed = true
    places.values.forEach { it.complete("") }
    connections.forEach { it.disconnect() }
  }

  // The type is only a name: what draws images looks at their bytes.
  override fun open(index: Int) =
    WebResourceResponse("image/png", null, 200, "OK", mapOf("Cache-Control" to "no-store"), Lazy { find(index) })

  private fun find(index: Int): InputStream {
    val where = place(index).get(WAIT_SECONDS, TimeUnit.SECONDS)
    return when {
      closed || where.isEmpty() -> throw IOException("There is no image $index")
      proxy.isNotEmpty() && where.startsWith(proxy) -> {
        val file = File.createTempFile("image", null, folder)
        try {
          file.outputStream().use { download(where, it) }
          measured(file)
        } finally {
          // Its name goes at once, and its bytes when it has been read: nothing
          // of the message stays behind, whatever happens to the app.
          file.delete()
        }
      }
      else -> inside(folder, where).let {
        take(bytes, it.length(), MAX_MESSAGE_BYTES)
        measured(it)
      }
    }
  }

  /** The file, if drawing it is within reason. */
  private fun measured(file: File): InputStream {
    val size = pixelsOf(file) ?: throw IOException("Not an image")
    if (size > MAX_PIXELS) throw IOException("The image is too large to draw")
    take(pixels, size, MAX_MESSAGE_PIXELS)
    return file.inputStream()
  }

  private fun take(from: AtomicLong, amount: Long, limit: Long) {
    if (from.addAndGet(amount) > limit) {
      // A smaller one may still fit.
      from.addAndGet(-amount)
      throw IOException("The message has too much to draw")
    }
  }

  private fun download(address: String, out: OutputStream) {
    downloads.acquire()
    try {
      for (attempt in 0..3) {
        val connection = URL(address).openConnection() as HttpURLConnection
        connections += connection
        try {
          connection.instanceFollowRedirects = false
          connection.useCaches = false
          connection.connectTimeout = 10_000
          connection.readTimeout = 20_000
          connection.setRequestProperty("User-Agent", "Muu")
          val status = connection.responseCode
          // The server is busy with other images of ours.
          if (status == 503 && attempt < 3 && !closed) {
            Thread.sleep(1500L * (attempt + 1))
            continue
          }
          if (status != 200 || !RASTER.matches(connection.contentType ?: "")) throw IOException("No image: $status")
          return connection.inputStream.use { copy(it, out) }
        } finally {
          connections -= connection
          connection.disconnect()
        }
      }
      throw IOException("The server stayed busy")
    } finally {
      downloads.release()
    }
  }

  /** A piece at a time: an image is never whole in memory here. */
  private fun copy(from: InputStream, to: OutputStream) {
    val buffer = ByteArray(16 * 1024)
    var size = 0L
    while (true) {
      val count = from.read(buffer)
      if (count < 0) return
      size += count
      if (size > MAX_BYTES) throw IOException("The image is too large")
      take(bytes, count.toLong(), MAX_MESSAGE_BYTES)
      to.write(buffer, 0, count)
    }
  }
}

/** A path that stays inside [folder], whatever it is made of. */
internal fun inside(folder: File, path: String): File {
  val root = folder.canonicalFile
  val file = File(root, path).canonicalFile
  if (!file.path.startsWith(root.path + File.separator)) throw IOException("Outside of the folder")
  return file
}

/** Opened when it is first read, on the thread that reads. */
private class Lazy(private val open: () -> InputStream) : InputStream() {
  private var stream: InputStream? = null

  private fun stream(): InputStream = stream ?: try {
    open().also { stream = it }
  } catch (error: IOException) {
    throw error
  } catch (error: Exception) {
    // A wait that ran out or was cut short.
    throw IOException(error)
  }

  override fun read() = stream().read()

  override fun read(buffer: ByteArray, offset: Int, length: Int) = stream().read(buffer, offset, length)

  override fun close() {
    stream?.close()
  }
}
