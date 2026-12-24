package expo.modules.muumail.webview

import android.annotation.SuppressLint
import android.content.Context
import android.os.Build
import android.view.MotionEvent
import android.webkit.CookieManager
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient

/** Hosts that cannot exist (RFC 2606). They only name things inside this app. */
internal const val DOCUMENT_URL = "https://message.invalid/"
internal const val IMAGES_URL = "https://image.invalid/"

/**
 * The document says the same in a `<meta>` (src/reader/html/document.ts). As a
 * header it also has `sandbox`, which a `<meta>` cannot: no script, no form and
 * an origin of its own, whatever the settings below say.
 */
internal const val CONTENT_SECURITY_POLICY =
  "default-src 'none'; img-src $IMAGES_URL; style-src 'unsafe-inline'; " +
    "form-action 'none'; base-uri 'none'; frame-ancestors 'none'; sandbox"

/**
 * The oldest WebView that draws a message. A message brings its images, and in
 * Android 7 they are drawn inside this app: before the fix of CVE-2023-4863 one
 * of them could take over the WebP decoder.
 *
 * That fix is in 116.0.5845.187. 117 is the first major version that has it from
 * the start, and only the major version can be read for sure. The last WebView
 * for Android 7 is 119, so every phone the app runs on can have one.
 *
 * To be looked at again when another decoder of images falls that way, and when
 * the app stops running on Android 7: then nothing holds it below 120.
 */
internal const val MIN_WEBVIEW = 117

/** The WebView of this phone, as Chromium numbers it. 0 when it does not say. */
internal fun webViewVersion(context: Context): Int = versionIn(WebSettings.getDefaultUserAgent(context))

internal fun versionIn(userAgent: String): Int = Regex("Chrome/(\\d+)").find(userAgent)?.groupValues?.get(1)?.toIntOrNull() ?: 0

/** Where the content of an image of the document comes from. May wait: it is asked on another thread. */
internal fun interface ImageProvider {
  fun open(index: Int): WebResourceResponse
}

/**
 * Shows the HTML of a message, written by a stranger.
 *
 * It runs no JavaScript, keeps nothing and has no network: the document and its
 * images are handed to it by the app, and every other request is refused, by
 * each of the CSP, [refuse] and `blockNetworkLoads`. A tap on a link comes out as
 * [Listener.onLink] and goes nowhere here.
 *
 * It knows nothing of Expo nor of React Native, so that android-test/ can try to
 * break it on a real WebView.
 */
@SuppressLint("ViewConstructor")
internal class MailWebView(context: Context, private val listener: Listener) : WebView(context) {
  interface Listener {
    /** A tap on a link, as the document says it. Whoever receives it decides. */
    fun onLink(url: String)

    /** The document is laid out. Its height is this view's, measured without a limit. */
    fun onReady()

    /** The message cannot be shown here: say it in text. */
    fun onFailed(reason: String)
  }

  private class Page(val document: ByteArray, val images: ImageProvider)

  @Volatile private var page: Page? = null
  private var lastY = 0f

  init {
    lockDown()
    webViewClient = Client()
    isHorizontalScrollBarEnabled = true
    isVerticalScrollBarEnabled = false
    overScrollMode = OVER_SCROLL_NEVER
  }

  @Suppress("DEPRECATION")
  private fun lockDown() {
    settings.apply {
      javaScriptEnabled = false
      javaScriptCanOpenWindowsAutomatically = false
      setSupportMultipleWindows(false)
      allowFileAccess = false
      allowContentAccess = false
      allowFileAccessFromFileURLs = false
      allowUniversalAccessFromFileURLs = false
      blockNetworkLoads = true
      domStorageEnabled = false
      databaseEnabled = false
      cacheMode = WebSettings.LOAD_NO_CACHE
      mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
      setGeolocationEnabled(false)
      saveFormData = false
      // Asks Google about the addresses it loads. It loads none.
      if (Build.VERSION.SDK_INT >= 26) safeBrowsingEnabled = false

      // The width of the screen, and smaller only when something does not fit.
      useWideViewPort = true
      loadWithOverviewMode = true
      builtInZoomControls = true
      displayZoomControls = false
      textZoom = (resources.configuration.fontScale * 100).toInt()
      // The colours are already the ones of the theme (core's darkColors.ts).
      when {
        Build.VERSION.SDK_INT >= 33 -> isAlgorithmicDarkeningAllowed = false
        Build.VERSION.SDK_INT >= 29 -> forceDark = WebSettings.FORCE_DARK_OFF
      }
    }
    // The app has no other WebView: nobody needs these.
    CookieManager.getInstance().apply {
      setAcceptCookie(false)
      setAcceptThirdPartyCookies(this@MailWebView, false)
    }
    // Asked, not assumed: some WebView may not have taken a word of it.
    val open = openDoors()
    check(open.isEmpty()) { "The WebView did not close: $open" }
  }

  /** What should be closed and is not. */
  @Suppress("DEPRECATION")
  internal fun openDoors(): List<String> = settings.run {
    listOfNotNull(
      "javascript".takeIf { javaScriptEnabled },
      "files".takeIf { allowFileAccess || allowFileAccessFromFileURLs || allowUniversalAccessFromFileURLs },
      "content".takeIf { allowContentAccess },
      "network".takeIf { !blockNetworkLoads },
      "storage".takeIf { domStorageEnabled || databaseEnabled },
      "cache".takeIf { cacheMode != WebSettings.LOAD_NO_CACHE },
      "cookies".takeIf {
        val cookies = CookieManager.getInstance()
        cookies.acceptCookie() || cookies.acceptThirdPartyCookies(this@MailWebView)
      }
    )
  }

  /** Shows a document that src/reader/html/ wrote. */
  fun show(document: String, images: ImageProvider) {
    val doors = openDoors()
    if (doors.isNotEmpty()) return listener.onFailed("open: $doors")
    page = Page(document.toByteArray(Charsets.UTF_8), images)
    loadUrl(DOCUMENT_URL)
  }

  fun close() {
    page = null
    stopLoading()
    destroy()
  }

  private inner class Client : WebViewClient() {
    override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest) = answer(request)

    override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest) = stay(request)

    /** The text is there. Its images may take a while, and the height grows with them. */
    override fun onPageCommitVisible(view: WebView, url: String) = listener.onReady()

    override fun onPageFinished(view: WebView, url: String) = listener.onReady()

    /** A message that brings the renderer down must not bring the app with it. */
    override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
      page = null
      listener.onFailed("renderer")
      return true
    }
  }

  /** Every request of the document. There is always an answer: none would mean "ask the network". */
  internal fun answer(request: WebResourceRequest): WebResourceResponse {
    val current = page ?: return refuse()
    val url = request.url.toString()
    if (request.isForMainFrame) return if (url == DOCUMENT_URL) documentOf(current) else refuse()
    val index = if (url.startsWith(IMAGES_URL)) url.substring(IMAGES_URL.length).toIntOrNull() else null
    return if (index == null) refuse() else current.images.open(index)
  }

  /** Nothing moves this view from its document. Only a finger can say that somebody wanted to go. */
  internal fun stay(request: WebResourceRequest): Boolean {
    if (request.isForMainFrame && request.hasGesture()) listener.onLink(request.url.toString())
    return true
  }

  private fun documentOf(page: Page) = WebResourceResponse(
    "text/html",
    "utf-8",
    200,
    "OK",
    mapOf(
      "Content-Security-Policy" to CONTENT_SECURITY_POLICY,
      "Referrer-Policy" to "no-referrer",
      "X-Content-Type-Options" to "nosniff",
      "X-DNS-Prefetch-Control" to "off",
      "Cache-Control" to "no-store"
    ),
    page.document.inputStream()
  )

  /**
   * The conversation scrolls, and this view only sideways or enlarged. Then the
   * finger is this view's, until it gets to the end of the message.
   */
  @SuppressLint("ClickableViewAccessibility")
  override fun onTouchEvent(event: MotionEvent): Boolean {
    val towards = if (event.y < lastY) 1 else -1
    val moves = event.actionMasked == MotionEvent.ACTION_DOWN || event.y == lastY || canScrollVertically(towards)
    val enlarged = computeVerticalScrollRange() > height + resources.displayMetrics.density
    lastY = event.y
    parent?.requestDisallowInterceptTouchEvent(event.pointerCount > 1 || (enlarged && moves))
    return super.onTouchEvent(event)
  }
}

internal fun refuse() =
  WebResourceResponse("text/plain", "utf-8", 403, "Forbidden", mapOf("Cache-Control" to "no-store"), ByteArray(0).inputStream())
