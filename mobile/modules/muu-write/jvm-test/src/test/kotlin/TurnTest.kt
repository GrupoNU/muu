import expo.modules.muuwrite.door.Job
import expo.modules.muuwrite.door.LONGEST_MS
import expo.modules.muuwrite.door.Lines
import expo.modules.muuwrite.door.SILENCE_MS
import expo.modules.muuwrite.door.Stuck
import expo.modules.muuwrite.door.Turn
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class TurnTest {
  private var time = 0L
  private var isWanted = true
  private val turn = Turn({ time }, { isWanted })

  /** Gives something each so often, and ends after so long. */
  private inner class Dripping(private val every: Long, private val ends: Long = Long.MAX_VALUE, private val onLook: () -> Unit = {}) : Job {
    private val start = time
    var isStopped = false
    override val lastSign get() = start + (time - start) / every * every
    override fun isAlive() = time - start < ends
    override fun join(ms: Long) {
      time += ms
      onLook()
    }
    override fun stop() {
      isStopped = true
    }
  }

  @Test fun `one that ends is waited for`() {
    val job = Dripping(1_000, ends = 60_000)
    assertTrue(turn.wait(job))
    assertFalse(job.isStopped)
  }

  @Test fun `one that says nothing is given up`() {
    val job = Dripping(Long.MAX_VALUE)
    assertFalse(turn.wait(job))
    assertTrue(job.isStopped && time in SILENCE_MS..SILENCE_MS + 1_000)
  }

  @Test fun `many that drip have the time of one request, and not each its own`() {
    repeat(30) { if (!turn.isOver()) turn.wait(Dripping(19_000)) }
    assertTrue("$time", time <= LONGEST_MS + 1_000)
  }

  @Test fun `one that nobody wants any more is left at once, in the middle of a file`() {
    val job = Dripping(1_000, onLook = { if (time > 5_000) isWanted = false })
    assertFalse(turn.wait(job))
    assertTrue("$time", job.isStopped && time < 6_000)
    assertTrue(turn.isOver())
  }

  @Test fun `one request does not wait for another, and is not done twice`() {
    val lines = Lines { work -> thread(isDaemon = true) { work() } }
    val held = CountDownLatch(1)
    val isDone = CountDownLatch(1)
    var times = 0
    lines.run("hostile") { times += 1; held.await() }
    lines.run("hostile") { times += 1 }
    lines.run("other") { isDone.countDown() }
    assertTrue(isDone.await(5, TimeUnit.SECONDS))
    held.countDown()
    Thread.sleep(200)
    assertEquals(1, times)
    // Once it is over it can be asked again.
    val again = CountDownLatch(1)
    lines.run("hostile") { again.countDown() }
    assertTrue(again.await(5, TimeUnit.SECONDS))
  }

  @Test fun `whoever holds a thread gets no other one, and nobody else pays for it`() {
    val stuck = Stuck()
    val job = Dripping(1_000, ends = 10_000)
    stuck.add("lies", job)
    assertTrue(stuck.has("lies"))
    assertFalse(stuck.has("photos"))
    time = 10_000
    assertFalse(stuck.has("lies"))
  }
}
