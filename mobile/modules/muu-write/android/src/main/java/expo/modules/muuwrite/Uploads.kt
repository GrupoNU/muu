package expo.modules.muuwrite

import expo.modules.kotlin.exception.CodedException
import java.io.File
import java.io.IOException
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException
import kotlinx.coroutines.suspendCancellableCoroutine
import okhttp3.Call
import okhttp3.Callback
import okhttp3.MediaType.Companion.toMediaTypeOrNull
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody
import okhttp3.Response
import okio.BufferedSink

internal class FileGoneException : CodedException("ERR_FILE", "There is no such file", null)

internal class NetworkException(cause: Throwable) : CodedException("ERR_NETWORK", "The server could not be reached", cause)

private const val PIECE = 32 * 1024

/** No answer of the server to an upload is longer. */
private const val MOST_ANSWER = 64L * 1024

/** Sends a file as it is read. Never the whole of it in memory: some are 25 MB, and some phones have 2 GB for everything. */
internal class Uploads(private val files: WritingFiles, private val onProgress: (id: String, bytes: Long) -> Unit) {
  private val client by lazy {
    OkHttpClient.Builder()
      .followRedirects(false)
      .connectTimeout(30, TimeUnit.SECONDS)
      .writeTimeout(60, TimeUnit.SECONDS)
      .readTimeout(60, TimeUnit.SECONDS)
      .build()
  }
  private val running = ConcurrentHashMap<String, Call>()

  suspend fun start(id: String, path: String, url: String, headers: Map<String, String>): Map<String, Any> {
    val file = files.file(path)
    if (!file.isFile) throw FileGoneException()
    val request = Request.Builder().url(url).apply { headers.forEach { (name, value) -> header(name, value) } }
      .post(FileBody(file, headers["Content-Type"]) { onProgress(id, it) })
      .build()
    val call = client.newCall(request)
    running[id] = call
    try {
      return suspendCancellableCoroutine { continuation ->
        continuation.invokeOnCancellation { call.cancel() }
        call.enqueue(object : Callback {
          override fun onFailure(call: Call, e: IOException) = continuation.resumeWithException(NetworkException(e))

          override fun onResponse(call: Call, response: Response) = try {
            continuation.resume(response.use(::read))
          } catch (error: IOException) {
            continuation.resumeWithException(NetworkException(error))
          }
        })
      }
    } finally {
      running.remove(id)
    }
  }

  private fun read(response: Response): Map<String, Any> = mapOf(
    "status" to response.code,
    "headers" to response.headers.names().associateWith { response.header(it).orEmpty() },
    "body" to response.peekBody(MOST_ANSWER).string()
  )

  fun cancel(id: String) {
    running[id]?.cancel()
  }
}

private class FileBody(private val file: File, private val type: String?, private val onProgress: (Long) -> Unit) : RequestBody() {
  override fun contentType() = type?.toMediaTypeOrNull()

  override fun contentLength() = file.length()

  override fun writeTo(sink: BufferedSink) {
    file.inputStream().use { input ->
      val piece = ByteArray(PIECE)
      var sent = 0L
      var told = 0L
      while (true) {
        val count = input.read(piece)
        if (count < 0) break
        sink.write(piece, 0, count)
        sent += count
        if (sent - told < contentLength() / 100) continue
        told = sent
        onProgress(sent)
      }
    }
  }
}
