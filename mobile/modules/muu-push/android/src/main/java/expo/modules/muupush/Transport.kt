package expo.modules.muupush

import android.content.Context

/** Who brings the notices to this phone. Today it can only be Google, and in a build without it there is nobody. */
internal interface Transport {
  /** Why this phone cannot have any, or null: `play-services`. */
  fun obstacle(context: Context): String?

  /** The name of this phone there. Only now, and not before, it is asked for. */
  fun token(context: Context, onEnd: (Result<String>) -> Unit)

  /** Google forgets this phone. */
  fun forget(context: Context, onEnd: (Result<Unit>) -> Unit)
}
