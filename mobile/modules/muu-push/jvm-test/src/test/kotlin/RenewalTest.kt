import expo.modules.muupush.core.Renewal
import org.junit.Assert.*
import org.junit.Test

class RenewalTest {
  private val day = 86_400_000L

  @Test fun `nothing is asked before its day, and from then on each time until it is done`() {
    val renewAt = Renewal.dayOf(30.0 * day)
    assertEquals(listOf(false, false, true, true), listOf(1 * day, 30 * day, 30 * day + 1, 89 * day).map { Renewal.isDue(renewAt, it) })
    assertTrue(Renewal.isKept(renewAt))
  }

  @Test fun `a phone that nobody used in 90 days is left alone, until somebody does`() {
    val used = 10 * day
    assertEquals(listOf(true, true, false, false), listOf(10 * day, 100 * day - 1, 100 * day, 400 * day).map { Renewal.isUsed(used, it) })
    assertFalse(Renewal.isUsed(0, 1_000 * day))
  }

  @Test fun `a day that is still to come is of a clock that was wrong, and counts from now`() {
    assertEquals(5 * day, Renewal.usedBy(900 * day, 5 * day))
    assertEquals(3 * day, Renewal.usedBy(3 * day, 5 * day))
  }

  @Test fun `with the last subscription its day goes too`() {
    assertEquals(30 * day, Renewal.dayLeft(30 * day, true))
    assertEquals(Renewal.NEVER, Renewal.dayLeft(30 * day, false))
  }

  @Test fun `without subscriptions nobody comes back for any`() {
    val renewAt = Renewal.dayOf(0.0)
    assertFalse(Renewal.isKept(renewAt))
    assertFalse(Renewal.isDue(renewAt, 1_000_000 * day))
  }
}
