package expo.modules.muupush

import android.content.Context

/** For tests: a phone that Google never heard of, with a name of the form that it gives. What arrives comes by the [Door]. */
internal val transport: Transport? = object : Transport {
  override fun obstacle(context: Context): String? = null

  override fun token(context: Context, onEnd: (Result<String>) -> Unit) = onEnd(Result.success("invented:" + "x".repeat(140)))

  override fun forget(context: Context, onEnd: (Result<Unit>) -> Unit) = onEnd(Result.success(Unit))
}
