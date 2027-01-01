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

  @Test fun `without subscriptions nobody comes back for any`() {
    val renewAt = Renewal.dayOf(0.0)
    assertFalse(Renewal.isKept(renewAt))
    assertFalse(Renewal.isDue(renewAt, 1_000_000 * day))
  }
}
