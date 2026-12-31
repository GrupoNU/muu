package expo.modules.muuwrite

import android.annotation.SuppressLint
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.SystemClock
import expo.modules.muuwrite.door.Job
import expo.modules.muuwrite.door.Lines
import expo.modules.muuwrite.door.Request
import expo.modules.muuwrite.door.Stuck
import expo.modules.muuwrite.door.Turn
import java.io.File
import java.io.IOException
import java.util.UUID
import java.util.concurrent.Executors
import kotlin.concurrent.thread
import org.json.JSONArray
import org.json.JSONObject

/** The folder of what came and is not a draft yet. As in src/compose/draftFiles.ts. */
private const val FOLDER = "arrived"
private const val ABOUT = "about"

/** So many at once. Another one is not taken: whoever asks without stopping does not fill the phone. */
private const val MOST_WAITING = 5

/** For all the files of one. No server of ours takes more. As MOST_BYTES in src/compose/writing.ts. */
private const val MOST_BYTES = 50_000_000L
private const val ROOM = 50L * 1024 * 1024

/** Nobody opened it in this long: it was not wanted. */
private const val KEPT_MS = 24 * 60 * 60_000L

/**
 * What other apps asked to be written, until it is in a draft.
 *
 * It is on the disk from the start, its words sealed as those of a draft are, and its
 * files copied: the app may be closed at any moment, or have no account to write with
 * yet. What touches the disk is done in one line, away from the screen, and the files of
 * each request in one of its own: an app that lends a file and never gives it holds up
 * only what it asked for (door/Turn.kt).
 */
internal class Arrivals private constructor(private val context: Context) {
  private class Item(var state: String, var name: String = "", var type: String = "", var size: Long = -1)

  private class Arrival(val id: String, val at: Long, val request: Request, val items: List<Item>)

  private val files = WritingFiles(context)
  private val pickers = Pickers(files)
  private val line = Executors.newSingleThreadExecutor()
  private val lines = Lines { work -> thread(isDaemon = true, name = "muu-arrivals") { work() } }
  private val stuck = Stuck()
  private val waiting = LinkedHashMap<String, Arrival>()

  /** What came until then goes, but these, also what was not read from the disk yet. */
  private var clearedAt = 0L
  private var spared = emptySet<String>()

  /** How many were not taken since the app was opened. */
  @Volatile var turnedAway = 0
    private set

  /** Told each time that something changes, whoever is there to tell. */
  @Volatile var onChange: (() -> Unit)? = null

  init {
    line.execute { runCatching(::recover) }
  }

  /** False when there are too many already. */
  fun take(request: Request): Boolean {
    val arrival = Arrival(UUID.randomUUID().toString(), System.currentTimeMillis(), request, request.files.map { Item("coming") })
    val isTaken = synchronized(waiting) {
      if (waiting.size < MOST_WAITING) waiting[arrival.id] = arrival else turnedAway += 1
      arrival.id in waiting
    }
    if (!isTaken) {
      onChange?.invoke()
      return false
    }
    line.execute { store(arrival) }
    onChange?.invoke()
    return true
  }

  /** Copies the files of those that just came. */
  fun bring() {
    for (arrival in all()) {
      if (synchronized(waiting) { arrival.items.any { it.state == "coming" } }) lines.run(arrival.id) { bring(arrival) }
    }
  }

  fun list(): String = synchronized(waiting) {
    JSONArray(waiting.values.map(::describe)).toString()
  }

  /** It is a draft, or nobody wants it. Nothing of it stays here. */
  fun close(id: String) {
    synchronized(waiting) { waiting.remove(id) } ?: return
    erase(listOf(id))
    onChange?.invoke()
  }

  /** All of them, but these. */
  fun clear(but: Collection<String>) {
    synchronized(waiting) {
      clearedAt = System.currentTimeMillis()
      spared = but.toSet()
      waiting.keys.retainAll(spared)
    }
    // The line reads what was on the disk before it comes to this.
    erase(null)
    onChange?.invoke()
  }

  /** Off the disk. Null: whatever nobody waits for. */
  private fun erase(ids: List<String>?) = line.execute {
    for (id in ids ?: files.list(FOLDER)) if (synchronized(waiting) { id !in waiting }) files.erase("$FOLDER/$id")
    // With the last one goes the key. Nobody comes in meanwhile.
    synchronized(waiting) { if (waiting.isEmpty()) files.erase(FOLDER) }
  }

  private fun all(): List<Arrival> = synchronized(waiting) { waiting.values.toList() }

  private fun isWaiting(arrival: Arrival): Boolean = synchronized(waiting) { waiting[arrival.id] === arrival }

  private fun changed(arrival: Arrival) {
    store(arrival)
    onChange?.invoke()
  }

  private fun store(arrival: Arrival) {
    // Without room it is still in memory, and may get to be a draft.
    if (isWaiting(arrival)) synchronized(files) { runCatching { files.seal("$FOLDER/${arrival.id}/$ABOUT", describe(arrival).toString()) } }
  }

  private fun describe(arrival: Arrival): JSONObject = synchronized(waiting) {
    val request = arrival.request
    JSONObject()
      .put("id", arrival.id).put("at", arrival.at)
      .put("link", request.link)
      .put("to", JSONArray(request.to)).put("cc", JSONArray(request.cc)).put("bcc", JSONArray(request.bcc))
      .put("subject", request.subject).put("text", request.text)
      .put("refused", request.refused).put("cut", request.cut)
      .put("files", JSONArray(arrival.items.mapIndexed { at, item ->
        JSONObject().put("state", item.state).put("name", item.name).put("type", item.type).put("size", item.size)
          .put("path", "$FOLDER/${arrival.id}/$at")
      }))
  }

  /** What was here when the app was closed. A file that did not finish is lost: what was lent went with the app. */
  private fun recover() {
    val now = System.currentTimeMillis()
    for (id in files.list(FOLDER)) {
      if (synchronized(waiting) { id in waiting }) continue
      val arrival = runCatching { read(id) }.getOrNull()
      val isCleared = arrival != null && synchronized(waiting) { arrival.at <= clearedAt && id !in spared }
      if (arrival == null || isCleared || now - arrival.at !in 0..KEPT_MS) {
        files.erase("$FOLDER/$id")
        continue
      }
      for (item in arrival.items) if (item.state == "coming") item.state = "unreadable"
      synchronized(waiting) { waiting[id] = arrival }
    }
    onChange?.invoke()
  }

  private fun read(id: String): Arrival? {
    val about = JSONObject(files.unseal("$FOLDER/$id/$ABOUT") ?: return null)
    val texts = { name: String -> about.getJSONArray(name).let { list -> List(list.length()) { list.getString(it) } } }
    val items = about.getJSONArray("files").let { list ->
      List(list.length()) {
        val file = list.getJSONObject(it)
        Item(file.getString("state"), file.getString("name"), file.getString("type"), file.getLong("size"))
      }
    }
    val request = Request(
      about.getString("link"), texts("to"), texts("cc"), texts("bcc"), about.getString("subject"), about.getString("text"),
      emptyList(), about.getInt("refused"), about.getBoolean("cut"),
    )
    return Arrival(id, about.getLong("at"), request, items)
  }

  private fun bring(arrival: Arrival) {
    var rest = MOST_BYTES
    val turn = Turn(SystemClock::elapsedRealtime) { isWaiting(arrival) }
    for ((at, item) in arrival.items.withIndex()) {
      val uri = Uri.parse(arrival.request.files[at])
      // Once is enough to know that nothing comes from there.
      val isLost = turn.isOver() || stuck.has(uri.authority.orEmpty())
      val state = if (isLost) "unreadable" else copy(arrival, turn, uri, "$FOLDER/${arrival.id}/$at", item, rest)
      synchronized(waiting) { item.state = state }
      if (state == "here") rest -= item.size
      giveBack(arrival.request.files[at])
      if (isWaiting(arrival)) changed(arrival)
    }
    // It was let go in the middle, and something may have been written after that.
    if (!isWaiting(arrival)) erase(listOf(arrival.id))
  }

  /** It is not looked at again. Unless another one that waits was lent the same: there is one permission for both. */
  private fun giveBack(address: String) {
    val isNeeded = all().any { one -> one.items.withIndex().any { (at, item) -> item.state == "coming" && one.request.files[at] == address } }
    if (!isNeeded) runCatching { context.revokeUriPermission(Uri.parse(address), Intent.FLAG_GRANT_READ_URI_PERMISSION) }
  }

  /**
   * One file, in a thread of its own: the other app answers when it wants, or never, and
   * there is no other way to stop waiting for it.
   */
  private fun copy(arrival: Arrival, turn: Turn, uri: Uri, path: String, item: Item, most: Long): String {
    val job = Copy(uri, path, most) { name, type ->
      synchronized(waiting) {
        item.name = name
        item.type = type
      }
      changed(arrival)
    }
    job.start()
    if (!turn.wait(job)) {
      stuck.add(uri.authority.orEmpty(), job)
      return "unreadable"
    }
    synchronized(waiting) { item.size = job.size }
    return job.state
  }

  private inner class Copy(
    private val uri: Uri,
    private val path: String,
    private val most: Long,
    /** As soon as it is known: if the rest never comes, the person reads which file it was. */
    private val onName: (name: String, type: String) -> Unit,
  ) : Job {
    @Volatile override var lastSign = SystemClock.elapsedRealtime()
    private val worker = thread(start = false, isDaemon = true, name = "muu-arrival") { run() }
    @Volatile private var isStopped = false
    var state = "unreadable"
    var size = -1L

    fun start() = worker.start()

    override fun isAlive() = worker.isAlive

    override fun join(ms: Long) = worker.join(ms)

    override fun stop() {
      isStopped = true
    }

    private fun run() {
      // In a folder that may be erased meanwhile, under a name that is no file of anybody until it is whole.
      val part = files.file("$path.part")
      try {
        val about = pickers.describe(context.contentResolver, uri)
        lastSign = SystemClock.elapsedRealtime()
        if (isStopped) return
        onName((about["name"] as String).take(1000), (about["type"] as String).take(255))
        size = (about["size"] as Double).toLong()
        size = pour(part)
        if (isStopped || !part.renameTo(files.file(path))) throw IOException("Nobody waits for it")
        state = "here"
      } catch (_: TooLargeException) {
        state = "tooLarge"
      } catch (_: NoRoomException) {
        state = "noRoom"
      } catch (_: Throwable) {
        state = "unreadable"
      } finally {
        part.delete()
      }
    }

    /** Whatever size it says that it has: whoever lends it may never stop. */
    private fun pour(part: File): Long {
      part.parentFile?.mkdirs()
      val room = (part.parentFile?.usableSpace ?: 0L) - ROOM
      val source = context.contentResolver.openInputStream(uri) ?: throw IOException("Nothing there")
      var written = 0L
      source.use { input ->
        part.outputStream().use { output ->
          val piece = ByteArray(64 * 1024)
          while (true) {
            val count = input.read(piece)
            if (isStopped) throw IOException("Nobody waits for it")
            if (count < 0) return written
            if (count > 0) lastSign = SystemClock.elapsedRealtime()
            written += count
            if (written > most) throw TooLargeException()
            if (written > room) throw NoRoomException()
            output.write(piece, 0, count)
          }
        }
      }
    }
  }

  companion object {
    @SuppressLint("StaticFieldLeak") // It is the application's context.
    private var one: Arrivals? = null

    @Synchronized
    fun of(context: Context): Arrivals = one ?: Arrivals(context.applicationContext).also { one = it }
  }
}
