package expo.modules.muuwrite.door

/** Whoever lends a file and gives nothing of it for this long gives nothing. */
internal const val SILENCE_MS = 20_000L

/** And all the files of one request together have this long, however little by little they come. */
internal const val LONGEST_MS = 5 * 60_000L

private const val LOOK_MS = 250L

/** A file that is being copied, in a thread that only the other app can free. */
internal interface Job {
  /** When something of it came for the last time. */
  val lastSign: Long
  fun isAlive(): Boolean
  fun join(ms: Long)
  /** What still comes is not wanted. The thread may stay for as long as the other app likes. */
  fun stop()
}

/** The time that one request has, for all of its files. */
internal class Turn(private val now: () -> Long, private val isWanted: () -> Boolean) {
  private val end = now() + LONGEST_MS

  fun isOver(): Boolean = !isWanted() || now() >= end

  /** False when it was given up. */
  fun wait(job: Job): Boolean {
    while (job.isAlive()) {
      job.join(LOOK_MS)
      if (job.isAlive() && (isOver() || now() - job.lastSign > SILENCE_MS)) {
        job.stop()
        return false
      }
    }
    return true
  }
}

/** A line for each request: what one waits for holds up nobody else. */
internal class Lines(private val start: (() -> Unit) -> Unit) {
  private val running = HashSet<String>()

  /** Nothing when it is being done already. */
  fun run(id: String, work: () -> Unit) {
    if (!synchronized(running) { running.add(id) }) return
    start {
      try {
        work()
      } finally {
        synchronized(running) { running.remove(id) }
      }
    }
  }
}

/** Those that were given up and still hold a thread. From whoever they are, nothing else is taken until they let it go. */
internal class Stuck {
  private val jobs = HashMap<String, MutableList<Job>>()

  fun add(owner: String, job: Job) = synchronized(jobs) { jobs.getOrPut(owner) { ArrayList() }.add(job) }

  fun has(owner: String): Boolean = synchronized(jobs) {
    jobs[owner]?.removeAll { !it.isAlive() }
    if (jobs[owner].isNullOrEmpty()) jobs.remove(owner)
    owner in jobs
  }
}
