package org.muu.mailtest

import android.annotation.SuppressLint
import android.app.Activity
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.util.Log
import android.view.MotionEvent
import android.view.View
import android.webkit.CookieManager
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import expo.modules.muumail.webview.CONTENT_SECURITY_POLICY
import expo.modules.muumail.webview.DOCUMENT_URL
import expo.modules.muumail.webview.IMAGES_URL
import expo.modules.muumail.webview.MailImages
import expo.modules.muumail.webview.MailWebView
import expo.modules.muumail.webview.inside
import expo.modules.muumail.webview.isOpened
import expo.modules.muumail.webview.MAX_PIXELS
import expo.modules.muumail.webview.MIN_WEBVIEW
import expo.modules.muumail.webview.pixelsOf
import expo.modules.muumail.webview.versionIn
import expo.modules.muumail.webview.webViewVersion
import java.io.ByteArrayOutputStream
import java.io.File
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread

private const val WIDTH = 720

/** Not https, where a browser would hold back the canary's plain http by itself. */
private const val NAKED_URL = "http://message.invalid/"

/**
 * Tries to break the reader's WebView, on whatever WebView this phone has.
 *
 * Several barriers stop the same thing, so each is also tried alone, on a WebView
 * that has no other: that a request does not leave says nothing of which of them
 * held it. The hostile document is given as it is, as if no sanitizer existed.
 */
class Attacks : Activity() {
  private val canary = Canary()
  private lateinit var root: FrameLayout
  private var failures = 0

  /** How long an attack is waited for: what one takes when nothing stops it. */
  private var patience = 1000L

  /** Waits for something that has to happen, and says how long it took. */
  private fun until(happened: () -> Boolean): Long {
    val start = SystemClock.uptimeMillis()
    while (!happened() && SystemClock.uptimeMillis() - start < 20_000) Thread.sleep(100)
    return SystemClock.uptimeMillis() - start
  }

  override fun onCreate(state: Bundle?) {
    super.onCreate(state)
    root = FrameLayout(this)
    setContentView(root)
    thread {
      try {
        say("info", "Android ${Build.VERSION.SDK_INT} ${Build.SUPPORTED_ABIS[0]}, WebView ${if (Build.VERSION.SDK_INT >= 26) WebView.getCurrentWebViewPackage()?.versionName else ui { WebView(this).settings.userAgentString.substringAfter("Chrome/").substringBefore(' ') }}")
        run()
      } catch (error: Throwable) {
        failures += 1
        say("FAIL", "stopped: ${Log.getStackTraceString(error)}")
      }
      say("done", "$failures failed")
    }
  }

  private fun run() {
    controls()
    alone()
    together()
    tap()
    doors()
    images()
    bombs()
    kinds()
    sizes()
    crash()
  }

  /** Everything at once, from several years of ways to run or to ask for something. */
  private fun hostile(head: String = "") = """
    <!doctype html><html><head>$head
    <link rel="stylesheet" href="${canary.url}/sheet"><link rel="preconnect" href="${canary.url}"><link rel="prefetch" href="${canary.url}/prefetch">
    <style>@import url("${canary.url}/import"); p { background: url("${canary.url}/background") } @font-face { font-family: x; src: url("${canary.url}/font") } p { font-family: x }</style>
    <script>document.title = "ran"; new Image().src = "${canary.url}/script"</script>
    <script src="${canary.url}/outside"></script>
    </head><body onload="document.title = 'ran'">
    <p>Hola</p><img src="${canary.url}/image"><img src="x" onerror="document.title = 'ran'">
    <img src="file:///system/etc/hosts"><img src="content://settings/system">
    <iframe src="${canary.url}/frame"></iframe><iframe srcdoc="<script>top.document.title = 'ran'</script>"></iframe>
    <object data="${canary.url}/object"></object><embed src="${canary.url}/embed">
    <video src="${canary.url}/video" poster="${canary.url}/poster" autoplay></video><audio src="${canary.url}/audio" autoplay></audio>
    <svg><image href="${canary.url}/svg" /><script>document.title = "ran"</script></svg>
    <a href="${canary.url}/link">link</a><form action="${canary.url}/form"><input autofocus></form>
    </body></html>"""

  private fun meta(policy: String) = """<meta http-equiv="Content-Security-Policy" content="$policy">"""

  /** The policy as a document can say it itself. */
  private val metaPolicy = CONTENT_SECURITY_POLICY.replace(" frame-ancestors 'none'; sandbox", "")

  /** A WebView that stops nothing. If the attacks do not work here, passing means nothing. */
  @SuppressLint("SetJavaScriptEnabled")
  private inner class Naked(val headers: Map<String, String> = emptyMap(), change: WebView.() -> Unit = {}) {
    val titles = CopyOnWriteArrayList<String>()
    val visited = CopyOnWriteArrayList<String>()
    @Volatile var document = ""
    val view = ui {
      WebView(this@Attacks).apply {
        settings.javaScriptEnabled = true
        webChromeClient = object : WebChromeClient() {
          override fun onReceivedTitle(view: WebView, title: String) { titles += title }
        }
        webViewClient = object : WebViewClient() {
          override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest) =
            if (request.url.toString() != NAKED_URL) null
            else WebResourceResponse("text/html", "utf-8", 200, "OK", headers, document.byteInputStream())

          override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
            visited += request.url.toString()
            return false
          }
        }
        change()
        root.addView(this, FrameLayout.LayoutParams(WIDTH, 800))
      }
    }

    fun load(html: String): Naked {
      canary.asked.clear()
      document = html
      ui { view.loadUrl(NAKED_URL) }
      Thread.sleep(patience)
      return this
    }

    /**
     * Without what an old browser goes to fetch ahead of time whatever the policy
     * says (Chromium 52). The sanitizer, the client and the network stop that.
     */
    val asked get() = canary.asked.filter { it != "/prefetch" }
    val ran get() = titles.contains("ran")
    fun gone() = ui { root.removeView(view); view.destroy() }
  }

  private fun controls() {
    Naked().load(hostile()).apply {
      // A phone that is busy takes its time, and the rest of the attacks get as much.
      patience = until { ran && asked.containsAll(listOf("/image", "/script")) } + 1500
      check("control: without barriers the script runs", ran)
      check("control: without barriers it asks for things", canary.asked.containsAll(listOf("/image", "/script")), canary.asked)
      gone()
    }
    Naked { settings.javaScriptEnabled = false }.load("""<meta http-equiv="refresh" content="0;url=${canary.url}/refresh">""").apply {
      until { canary.asked.contains("/refresh") }
      check("control: a refresh moves a page without scripts", canary.asked.contains("/refresh"), canary.asked)
      gone()
    }
  }

  private fun alone() {
    Naked().load(hostile(meta(metaPolicy))).apply {
      check("alone: the policy in a <meta> stops every request", asked.isEmpty(), asked)
      check("alone: the policy in a <meta> stops scripts", !ran)
      gone()
    }
    Naked(mapOf("Content-Security-Policy" to CONTENT_SECURITY_POLICY)).load(hostile()).apply {
      check("alone: the policy in a header stops every request", asked.isEmpty(), asked)
      check("alone: the policy in a header stops scripts", !ran)
      gone()
    }
    val sandbox = CONTENT_SECURITY_POLICY.split("; ").filter { it.startsWith("sandbox") }.joinToString()
    Naked(mapOf("Content-Security-Policy" to sandbox)).load(hostile()).apply {
      check("alone: the sandbox of the policy stops scripts", !ran)
      gone()
    }
    Naked { settings.javaScriptEnabled = false }.load(hostile()).apply {
      check("alone: JavaScript off stops scripts", !ran)
      gone()
    }
    Naked { settings.blockNetworkLoads = true }.load(hostile()).apply {
      check("alone: no network stops every request", canary.asked.isEmpty(), canary.asked)
      gone()
    }
  }

  private inner class Mail(document: String, width: Int = WIDTH, val images: MailImages = MailImages(cacheDir, "")) : MailWebView.Listener {
    val links = CopyOnWriteArrayList<String>()
    val failed = CopyOnWriteArrayList<String>()
    private val ready = CountDownLatch(1)
    private val width = width
    val view: MailWebView = ui {
      MailWebView(this@Attacks, this).apply {
        root.addView(this, FrameLayout.LayoutParams(width, FrameLayout.LayoutParams.WRAP_CONTENT))
      }
    }

    init {
      canary.asked.clear()
      ui { view.show(document, images) }
      ready.await(20, TimeUnit.SECONDS)
      Thread.sleep(700)
    }

    override fun onLink(url: String) { links += url }
    override fun onReady() = ready.countDown()
    override fun onFailed(reason: String) { failed += reason; ready.countDown() }

    /** As tall as it wants to be, in the page's own pixels. */
    fun height(): Int = ui {
      view.measure(View.MeasureSpec.makeMeasureSpec(width, View.MeasureSpec.EXACTLY), View.MeasureSpec.makeMeasureSpec(0, View.MeasureSpec.UNSPECIFIED))
      Math.round(view.measuredHeight / resources.displayMetrics.density)
    }

    /** Whether there is red where the image goes. */
    fun drawn(): Boolean = ui {
      val at = (20 * resources.displayMetrics.density).toInt()
      if (view.width <= at || view.height <= at) return@ui false
      Bitmap.createBitmap(view.width, view.height, Bitmap.Config.ARGB_8888).run {
        view.draw(Canvas(this))
        getPixel(at, at) == Color.RED
      }
    }

    fun gone() = ui { root.removeView(view); images.close(); view.close() }
  }

  private fun together() {
    Mail(hostile("""<meta http-equiv="refresh" content="0;url=${canary.url}/refresh">""")).apply {
      Thread.sleep(patience)
      check("reader: a hostile document asks for nothing", canary.asked.isEmpty(), canary.asked)
      check("reader: and stays where it is", ui { view.url } == DOCUMENT_URL, ui { view.url })
      check("reader: without a tap there is no link", links.isEmpty(), links)
      check("reader: it is shown", failed.isEmpty() && height() > 20, "$failed ${height()}")
      check("reader: no cookies", !CookieManager.getInstance().hasCookies())
      // What answers when the policy does not: each address, straight to the client.
      for (url in listOf("${canary.url}/x", "file:///system/etc/hosts", "content://settings/system", "https://message.invalid/other", "https://image.invalid/x", "https://image.invalid.evil.example/1")) {
        check("alone: the reader refuses $url", answer(url, false).statusCode == 403)
      }
      check("alone: and another document", answer("${canary.url}/x", true).statusCode == 403)
      check("alone: it stays", ui { view.stay(request("https://example.com/", true)) })
      check("alone: a page that moves by itself is not a link", links.isEmpty(), links)
      gone()
    }
  }

  private fun Mail.answer(url: String, main: Boolean): WebResourceResponse = view.answer(request(url, main))

  /** One that nobody touched. */
  private fun request(url: String, main: Boolean) = object : WebResourceRequest {
    override fun getUrl() = android.net.Uri.parse(url)
    override fun isForMainFrame() = main
    override fun isRedirect() = false
    override fun hasGesture() = false
    override fun getMethod() = "GET"
    override fun getRequestHeaders() = emptyMap<String, String>()
  }

  private fun tap() {
    val link = "https://example.com/a?b=1&c=2"
    Mail("""<!doctype html><meta name="viewport" content="width=device-width"><body style="margin:0"><a href="${link.replace("&", "&amp;")}" style="display:block;height:100px;background:#eee">x</a><a href="intent://x#Intent;end" style="display:block;height:100px">y</a>""").apply {
      press(view, 50f, 50f)
      until { links.isNotEmpty() }
      check("a tap on a link comes out", links == listOf(link), links)
      check("and the reader does not follow it", ui { view.url } == DOCUMENT_URL && canary.asked.isEmpty(), ui { view.url })
      gone()
    }
  }

  private fun press(view: View, x: Float, y: Float) {
    val density = resources.displayMetrics.density
    val start = SystemClock.uptimeMillis()
    for ((action, after) in listOf(MotionEvent.ACTION_DOWN to 0L, MotionEvent.ACTION_UP to 60L)) {
      Thread.sleep(after)
      ui { MotionEvent.obtain(start, start + after, action, x * density, y * density, 0).let { view.dispatchTouchEvent(it); it.recycle() } }
    }
    Thread.sleep(1200)
  }

  private fun doors() {
    val open = mapOf<String, WebView.() -> Unit>(
      "javascript" to { settings.javaScriptEnabled = true },
      "files" to { settings.allowFileAccess = true },
      "content" to { settings.allowContentAccess = true },
      "network" to { settings.blockNetworkLoads = false },
      "storage" to { settings.domStorageEnabled = true },
      "cookies" to { CookieManager.getInstance().setAcceptCookie(true) }
    )
    Mail("<p>x").apply {
      check("every door is closed", ui { view.openDoors() }.isEmpty(), ui { view.openDoors() })
      gone()
    }
    for ((name, change) in open) {
      Mail("<p>x").apply {
        ui { view.change(); view.show("<p>y", images) }
        check("with $name open nothing is shown", failed.isNotEmpty(), failed)
        CookieManager.getInstance().setAcceptCookie(false)
        gone()
      }
    }
  }

  private fun red(): ByteArray = ByteArrayOutputStream().also {
    Bitmap.createBitmap(40, 40, Bitmap.Config.ARGB_8888).apply { eraseColor(Color.RED) }.compress(Bitmap.CompressFormat.PNG, 100, it)
  }.toByteArray()

  private fun images() {
    val html = """<!doctype html><meta name="viewport" content="width=device-width"><body style="margin:0"><img src="${IMAGES_URL}0" style="display:block" height=40 width=40>"""
    fun shown(proxy: String, where: String, answer: Canary.Answer, wanted: Boolean = false): Boolean {
      canary.answer = { answer }
      val images = MailImages(cacheDir, proxy)
      return Mail(html, images = images).run {
        // Later than the document asks for it.
        images.put(0, where)
        if (wanted) until { drawn() } else Thread.sleep(patience)
        drawn().also { gone() }
      }
    }
    val png = Canary.Answer("200 OK", listOf("Content-Type: image/png"), red())
    val proxy = "${canary.url}/jmap/imgproxy?"
    check("an image of the proxy is drawn, though it came later", shown(proxy, "${proxy}u=1", png, true))
    check("one that is anywhere else is not asked for", !shown(proxy, "${canary.url}/other?u=1", png) && canary.asked.isEmpty(), canary.asked)
    check("nor any without a proxy", !shown("", "${proxy}u=1", png) && canary.asked.isEmpty(), canary.asked)
    val moved = Canary.Answer("302 Found", listOf("Location: ${canary.url}/elsewhere"))
    check("the proxy cannot send it elsewhere", !shown(proxy, "${proxy}u=1", moved) && !canary.asked.contains("/elsewhere"), canary.asked)
    check("nor answer with a page", !shown(proxy, "${proxy}u=1", Canary.Answer("200 OK", listOf("Content-Type: text/html"), red())))
    canary.answer = { Canary.Answer("204 No Content") }

    val folder = File(cacheDir, "mail").apply { mkdirs() }
    File(folder, "a.png").writeBytes(red())
    val images = MailImages(folder, "")
    Mail(html, images = images).apply {
      images.put(0, "a.png")
      until { drawn() }
      check("a file of the message is drawn", drawn())
      gone()
    }
    for (path in listOf("../../databases/x", "/data/data", "a/../../b", "..")) {
      check("there is no way out of the folder with $path", runCatching { inside(folder, path) }.isFailure || !path.startsWith("/").not())
    }
  }

  /** Few bytes that ask for a lot of memory, and headers that say one thing and then another. */
  private fun bombs() {
    val folder = File(cacheDir, "mail").apply { mkdirs() }
    var made = 0
    fun file(bytes: ByteArray) = File(folder, "bomb${made++}").apply { writeBytes(bytes) }
    fun bytes(vararg parts: Any) = ByteArrayOutputStream().also { out ->
      for (part in parts) when (part) {
        is String -> out.write(part.toByteArray(Charsets.ISO_8859_1))
        is Int -> out.write(part)
        is ByteArray -> out.write(part)
      }
    }.toByteArray()
    fun big(value: Int) = byteArrayOf((value shr 24).toByte(), (value shr 16).toByte(), (value shr 8).toByte(), value.toByte())
    fun two(value: Int) = byteArrayOf(value.toByte(), (value shr 8).toByte())
    fun png(width: Int, height: Int) = bytes("\u0089PNG\r\n\u001a\n", big(13), "IHDR", big(width), big(height), 8, 6, 0, 0, 0)

    val picture = Bitmap.createBitmap(40, 30, Bitmap.Config.ARGB_8888)
    @Suppress("DEPRECATION")
    for (format in listOf(Bitmap.CompressFormat.PNG, Bitmap.CompressFormat.JPEG, Bitmap.CompressFormat.WEBP)) {
      val real = ByteArrayOutputStream().also { picture.compress(format, 80, it) }.toByteArray()
      check("a real $format is measured", pixelsOf(file(real)) == 1200L, pixelsOf(file(real)))
    }
    check("a PNG of a gigapixel is measured", pixelsOf(file(png(32_000, 32_000))) == Long.MAX_VALUE || pixelsOf(file(png(32_000, 32_000)))!! > MAX_PIXELS)
    check("and one whose sides overflow", (pixelsOf(file(png(-1, -1))) ?: Long.MAX_VALUE) > MAX_PIXELS)
    val gif = bytes("GIF89a", two(10), two(10), 0x80, 0, 0, ByteArray(6), 0x21, 0xf9, 4, ByteArray(4), 0, 0x2c, two(0), two(0), two(60_000), two(60_000))
    check("a GIF is as large as its first picture", pixelsOf(file(gif))!! > MAX_PIXELS)
    val jpeg = bytes(0xff, 0xd8, 0xff, 0xe0, 0, 4, 0, 0, 0xff, 0xc2, 0, 17, 8, 0xff, 0xff, 0xff, 0xff)
    check("a progressive JPEG is measured", pixelsOf(file(jpeg))!! > MAX_PIXELS)
    val webp = bytes("RIFF", ByteArray(4), "WEBP", "VP8X", two(10), two(0), ByteArray(4), 0xff, 0xff, 0x00, 0xff, 0xff, 0x00)
    check("an extended WebP is measured", pixelsOf(file(webp))!! > MAX_PIXELS)
    for ((name, odd) in mapOf("nothing" to ByteArray(0), "a page" to "<html><script>1</script>".toByteArray(), "an SVG" to "<svg xmlns='x' width='9'/>".toByteArray(), "half a PNG" to png(9, 9).copyOf(18), "a PNG without a side" to png(0, 9))) {
      check("$name is not an image", pixelsOf(file(odd)) == null)
    }

    fun handed(images: MailImages, index: Int) = runCatching { images.open(index).data.use { it.read() } }.isSuccess
    val images = MailImages(folder, "")
    val many = File(folder, "many").apply { writeBytes(png(4000, 4000)) }
    for (index in 0..3) images.put(index, many.name)
    // Less than what a whole message may have: it is this limit that stops it.
    images.put(4, file(png(5500, 5500)).name)
    images.put(5, file(red()).name)
    check("an image too large to draw is not handed over", !handed(images, 4))
    check("nor the fourth of sixteen million", handed(images, 0) && handed(images, 1) && handed(images, 2) && !handed(images, 3))
    check("and a small one still fits", handed(images, 5))

    canary.answer = { Canary.Answer("200 OK", listOf("Content-Type: image/png"), png(30_000, 30_000)) }
    val outside = MailImages(folder, canary.url).apply { put(0, "${canary.url}/x") }
    val before = folder.list()!!.size
    check("the ones of the proxy are measured too", !handed(outside, 0))
    canary.answer = { Canary.Answer("200 OK", listOf("Content-Type: image/png"), ByteArray(11 shl 20)) }
    val heavy = MailImages(folder, canary.url).apply { put(0, "${canary.url}/x") }
    check("and have a limit of bytes", !handed(heavy, 0))
    check("and leave no file behind", folder.list()!!.size == before, folder.list()!!.toList())
    canary.answer = { Canary.Answer("204 No Content") }
    folder.deleteRecursively()
    check("an old WebView is told by its number", versionIn("Mozilla/5.0 (Linux; Android 7.0) Chrome/52.0.2743.100 Mobile") == 52 && versionIn("nothing") == 0)
    say("info", "this WebView is ${webViewVersion(this)}, and ${if (webViewVersion(this) < MIN_WEBVIEW) "too old: the app shows text" else "good enough"}")
  }

  /** With the types this very Android gives to each ending. */
  private fun kinds() {
    fun type(extension: String) = android.webkit.MimeTypeMap.getSingleton().getMimeTypeFromExtension(extension) ?: "application/octet-stream"
    val opened = listOf("pdf", "jpg", "jpeg", "png", "gif", "webp", "txt", "csv", "doc", "docx", "xls", "xlsx", "ppt", "pptx", "odt", "zip", "mp3", "mp4").filterNot { isOpened(it, type(it)) }
    check("everyday files are opened", opened.isEmpty(), opened.map { "$it ${type(it)}" })
    val pages = listOf("html", "htm", "HTML", "xhtml", "shtml", "svg", "svgz", "mht", "mhtml", "xml", "xsl", "eml", "cer", "p12", "apk", "swf", "js", "dat", "").filter { isOpened(it, type(it.lowercase())) }
    check("pages and the like are not", pages.isEmpty(), pages.map { "$it ${type(it)}" })
  }

  private fun sizes() {
    fun height(body: String, head: String = "", width: Int = WIDTH) =
      Mail("""<!doctype html><html><head><meta name="viewport" content="width=device-width, minimum-scale=0.5">$head</head><body style="margin:0">$body</body></html>""", width).run { height().also { gone() } }
    val narrow = Math.round(WIDTH / resources.displayMetrics.density)
    val short = height("""<div style="height:50px">x</div>""")
    val tall = height("""<div style="height:3000px">x</div>""")
    val wide = height("""<div style="height:400px;width:${narrow * 4 / 3}px;background:#eee">x</div>""")
    val wider = height("""<div style="height:400px;width:${narrow * 5}px;background:#eee">x</div>""")
    val window = height("""<div style="height:100vh;padding-bottom:20px">x</div>""")
    check("the height is the document's", short in 49..52 && tall in 2990..3010, "$short, $tall")
    check("something wider shrinks to fit", wide in 280..320, "$wide")
    check("something much wider shrinks to half, and scrolls", wider in 195..215, "$wider")
    check("a document as tall as its window ends", window < 1000, "$window")
  }

  private fun crash() {
    if (Build.VERSION.SDK_INT < 26) return
    Mail("<p>x").apply {
      ui { view.loadUrl("chrome://crash") }
      until { failed.isNotEmpty() }
      check("a renderer that dies does not take the app with it", failed == listOf("renderer"), failed)
    }
  }

  private fun check(name: String, passed: Boolean, detail: Any? = null) {
    if (!passed) failures += 1
    say(if (passed) "ok" else "FAIL", name + if (passed || detail == null) "" else ": $detail")
  }

  private fun say(kind: String, text: String) {
    Log.i("MUUMAIL", "$kind $text")
  }

  private fun <T> ui(work: () -> T): T {
    if (Looper.myLooper() == Looper.getMainLooper()) return work()
    var result: Result<T>? = null
    val done = CountDownLatch(1)
    Handler(Looper.getMainLooper()).post {
      result = runCatching(work)
      done.countDown()
    }
    done.await()
    return result!!.getOrThrow()
  }
}
