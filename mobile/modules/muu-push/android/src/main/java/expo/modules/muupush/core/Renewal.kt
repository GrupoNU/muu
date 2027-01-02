package expo.modules.muupush.core

/**
 * When the app has to look at its subscriptions, that end at 90 days and are made again from day
 * 30 on (docs/specs/L2-push.md §6.9, point 6). The app says the day, and [NEVER] while it has none.
 */
object Renewal {
  const val NEVER = Long.MAX_VALUE

  /** As the app says it: 0 when there are none. */
  fun dayOf(said: Double): Long = if (said > 0) said.toLong() else NEVER

  /** There is one to look after: somebody has to come back for it, although nothing arrives and nobody opens the app. */
  fun isKept(renewAt: Long): Boolean = renewAt != NEVER

  /** What is left of it when a subscription went: with the last one it goes too. */
  fun dayLeft(renewAt: Long, isAnyLeft: Boolean): Long = if (isAnyLeft) renewAt else NEVER

  private const val UNUSED = 90 * 86_400_000L

  /**
   * Somebody had the app in front of them, or did something from a notice, in the last 90 days. To make
   * a subscription again uses the session, and one of a phone that nobody uses has to end
   * (docs/specs/L2-device-sessions.md): it is not kept alive from here. 0: nobody ever did.
   */
  fun isUsed(usedAt: Long, now: Long): Boolean = now - usedAt < UNUSED

  /** One that is still to come was written by a clock that was wrong. */
  fun usedBy(usedAt: Long, now: Long): Long = minOf(usedAt, now)

  /** Before that day nobody has anything to ask. */
  fun isDue(renewAt: Long, now: Long): Boolean = isKept(renewAt) && renewAt < now
}
