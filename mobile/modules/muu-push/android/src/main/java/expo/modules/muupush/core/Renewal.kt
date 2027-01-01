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

  /** Before that day nobody has anything to ask. */
  fun isDue(renewAt: Long, now: Long): Boolean = isKept(renewAt) && renewAt < now
}
