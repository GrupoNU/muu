package expo.modules.muumail

import android.content.Context
import android.graphics.Color
import android.widget.LinearLayout
import expo.modules.kotlin.AppContext
import expo.modules.kotlin.viewevent.EventDispatcher
import expo.modules.kotlin.views.ExpoView
import expo.modules.muumail.webview.MailImages
import expo.modules.muumail.webview.MailWebView
import expo.modules.muumail.webview.MIN_WEBVIEW
import expo.modules.muumail.webview.webViewVersion
import kotlin.math.ceil

/** Taller than this, the message scrolls inside itself. */
private const val MAX_HEIGHT_DP = 60_000

/**
 * MailWebView as a component. It says how tall its document is, and is as tall
 * as it is told. Whatever goes wrong ends in `onFail`, and nothing is shown.
 */
class MailView(context: Context, appContext: AppContext) :
  ExpoView(context, appContext),
  MailWebView.Listener {
  private val onHeight by EventDispatcher<Map<String, Any>>()
  private val onLink by EventDispatcher<Map<String, Any>>()
  private val onFail by EventDispatcher<Map<String, Any>>()

  var document = ""
  var proxy = ""
  var places: Map<String, String> = emptyMap()
  var ground = Color.WHITE

  private val tooOld by lazy { runCatching { webViewVersion(context) }.getOrDefault(0) < MIN_WEBVIEW }
  private var web: MailWebView? = null
  private var images: MailImages? = null
  private var shown: Pair<String, String>? = null
  private var ready = false
  private var reported = 0
  private val density = resources.displayMetrics.density

  /** After each change of properties. */
  fun update() {
    if (document.isEmpty()) return
    if (shown != document to proxy) {
      shown = document to proxy
      if (tooOld) return onFailed("old")
      ready = false
      images?.close()
      images = MailImages(mailFolder(context), proxy)
      try {
        val view = web ?: MailWebView(context, this).also {
          web = it
          addView(it, LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT))
        }
        view.setBackgroundColor(ground)
        view.show(document, images!!)
      } catch (error: Throwable) {
        // No WebView on this phone, one being updated, or one that would not close.
        return onFailed(error.message ?: error.javaClass.simpleName)
      }
    }
    for ((index, place) in places) index.toIntOrNull()?.let { images?.put(it, place) }
    requestLayout()
  }

  fun close() {
    images?.close()
    images = null
    web?.let {
      removeView(it)
      it.close()
    }
    web = null
  }

  override fun onLink(url: String) = onLink(mapOf("url" to url))

  override fun onReady() {
    ready = true
    requestLayout()
  }

  override fun onFailed(reason: String) {
    close()
    onFail(mapOf("reason" to reason))
  }

  // React Native lays out this view and nothing inside it. The WebView asks for
  // it each time its document changes size: an image arrived, somebody zoomed.
  // This view has to go through a layout of its own each time: while it has one
  // pending, Android does not tell it of another.
  override fun requestLayout() {
    super.requestLayout()
    post(::measureAndLayout)
  }

  override fun onMeasure(widthSpec: Int, heightSpec: Int) =
    setMeasuredDimension(MeasureSpec.getSize(widthSpec), MeasureSpec.getSize(heightSpec))

  override fun onLayout(changed: Boolean, left: Int, top: Int, right: Int, bottom: Int) = layoutWeb()

  private fun layoutWeb() {
    val view = web ?: return
    if (width == 0) return
    val across = MeasureSpec.makeMeasureSpec(width, MeasureSpec.EXACTLY)
    view.measure(across, MeasureSpec.makeMeasureSpec(0, MeasureSpec.UNSPECIFIED))
    val limit = (MAX_HEIGHT_DP * density).toInt()
    if (view.measuredHeight > limit) view.measure(across, MeasureSpec.makeMeasureSpec(limit, MeasureSpec.EXACTLY))
    val tall = view.measuredHeight
    view.layout(0, 0, width, tall)
    if (!ready || tall == 0 || tall == reported) return
    reported = tall
    onHeight(mapOf("height" to ceil(tall / density).toInt()))
  }
}
