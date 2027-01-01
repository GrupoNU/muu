package expo.modules.muupush.core

/** The phone, as whoever takes a notice needs it. Any of these may fail. */
interface Host {
  /** Puts it on the screen, or takes off what it says that is over. */
  fun show(verdict: Verdict)

  /** "New mail", and no more. */
  fun neutral()

  /** Runs the app soon, when there is a connection. If it is to run already, nothing changes. */
  fun later()

  /** Runs it now: a session may be over. */
  fun now()

  /** The server sent what proves this subscription. */
  fun verified(id: String)

  /** Something failed. Its own words are not for anybody: they may name something. */
  fun failed(error: Exception)
}

/**
 * What is done with each thing that arrives, one at a time.
 *
 * Whatever fails on the way, what was sent to be shown ends with something on the screen, and
 * the process goes on: Google brings less and less to an app that shows nothing (docs/specs/L2-push.md §6.9).
 */
class Taking(private val subscriptions: Subscriptions, private val acts: Acts, private val host: Host, private val clock: () -> Long) {
  private val incoming = Incoming(subscriptions)

  /** `isErasing`: an order to erase is not finished, and whose mail this is nobody has to see. `renewAt`: when the app has to look at its subscriptions. */
  fun take(version: String?, sealed: String?, isVisible: Boolean, isErasing: Boolean, renewAt: Long) {
    val verdict = try {
      if (isErasing) Verdict.Neutral else incoming.read(version, sealed, isVisible)
    } catch (error: Exception) {
      host.failed(error)
      Verdict.Neutral
    }
    val isShown = trying { tell(verdict, isVisible) }
    if (!isShown && isVisible) trying(host::neutral)
    // Closed before this, it would be shown again in its own place. One that nobody saw is not
    // one that was seen; but a session that may be over is asked about in any case.
    if (isShown || verdict is Verdict.Revoked) trying { remember(verdict) }
    if (verdict is Verdict.Revoked) trying(host::now)
    trying { if (Renewal.isDue(renewAt, clock()) || isAppNeeded()) host.later() }
  }

  /**
   * What only the app can do, and that nobody else would ask it for: after the phone was turned
   * off, the system has forgotten that it was to be run.
   */
  private fun isAppNeeded(): Boolean = !acts.isEmpty || subscriptions.all().any { it.isRevoked || it.isBehind(clock()) }

  private fun tell(verdict: Verdict, isVisible: Boolean) = when (verdict) {
    is Verdict.Nothing, is Verdict.Verify -> Unit
    is Verdict.Neutral -> if (isVisible) host.neutral() else Unit
    is Verdict.NotNew -> {
      val now = subscriptions.change(verdict.of.id) { it.with(repeats = minOf(it.repeats + 1, Subscription.MOST_REPEATS)) }
      if (isVisible && now?.isBehind(clock()) == true) host.neutral() else Unit
    }
    else -> host.show(verdict)
  }

  private fun remember(verdict: Verdict) {
    val of = verdict.of ?: return
    if (verdict is Verdict.NotNew) return
    subscriptions.change(of.id) { one ->
      val seq = verdict.seq
      one.with(
        seen = when {
          verdict is Verdict.Picture -> one.seen.with(verdict.picture)
          seq != null -> one.seen.with(seq)
          else -> one.seen
        },
        repeats = if (seq != null) 0 else one.repeats,
        code = if (verdict is Verdict.Verify) verdict.code else one.code,
        isRevoked = one.isRevoked || verdict is Verdict.Revoked,
      )
    }
    if (verdict is Verdict.Verify) host.verified(of.id)
  }

  /** True when it was done. */
  private inline fun trying(work: () -> Unit): Boolean = try {
    work()
    true
  } catch (error: Exception) {
    host.failed(error)
    false
  }
}
