package expo.modules.muuwrite

import android.graphics.Color
import expo.modules.kotlin.Promise
import expo.modules.kotlin.exception.Exceptions
import expo.modules.kotlin.functions.Coroutine
import expo.modules.kotlin.functions.Queues
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

/** The parts of writing a message that no JavaScript can do. */
class MuuWriteModule : Module() {
  private val context get() = appContext.reactContext ?: throw Exceptions.ReactContextLost()
  private val files by lazy { WritingFiles(context) }
  private val pickers by lazy { Pickers(files) }
  private val uploads by lazy {
    Uploads(files) { id, bytes -> sendEvent("onUpload", mapOf("id" to id, "bytes" to bytes.toDouble())) }
  }

  override fun definition() = ModuleDefinition {
    Name("MuuWrite")
    Events("onUpload", "onArrivals")

    OnCreate { Arrivals.of(context).onChange = { sendEvent("onArrivals") } }
    OnDestroy { Arrivals.of(context).onChange = null }
    Function("arrivals") { Arrivals.of(context).list() }
    Function("closeArrival") { id: String -> Arrivals.of(context).close(id) }
    Function("closeArrivals") { but: List<String> -> Arrivals.of(context).clear(but) }
    Function("arrivalsTurnedAway") { Arrivals.of(context).turnedAway }

    AsyncFunction("seal") { path: String, text: String -> files.seal(path, text) }
    AsyncFunction("unseal") { path: String -> files.unseal(path) }
    AsyncFunction("list") { path: String -> files.list(path) }
    AsyncFunction("erase") { path: String -> files.erase(path) }
    AsyncFunction("move") { from: String, to: String -> files.move(from, to) }
    AsyncFunction("size") { path: String -> files.size(path).toDouble() }
    AsyncFunction("search") { path: String, texts: List<String> -> files.search(path, texts) }
    AsyncFunction("read") { path: String, at: Double, length: Int -> files.read(path, at.toLong(), length) }
    AsyncFunction("write") { path: String, at: Double, bytes: String -> files.write(path, at.toLong(), bytes) }

    AsyncFunction("copyIn") Coroutine { uri: String, path: String, most: Double ->
      withContext(Dispatchers.IO) { pickers.copyIn(context, uri, path, most).toDouble() }
    }
    AsyncFunction("pickPhotos") { promise: Promise -> pickers.pickPhotos(appContext.throwingActivity, promise) }
      .runOnQueue(Queues.MAIN)
    AsyncFunction("pickFiles") { promise: Promise -> pickers.pickFiles(appContext.throwingActivity, promise) }
      .runOnQueue(Queues.MAIN)
    AsyncFunction("takePhoto") { path: String, promise: Promise -> pickers.takePhoto(appContext.throwingActivity, path, promise) }
      .runOnQueue(Queues.MAIN)
    AsyncFunction("pickMoment") { start: Double, promise: Promise -> pickers.pickMoment(appContext.throwingActivity, start, promise) }
      .runOnQueue(Queues.MAIN)
    OnActivityResult { _, (code, result, data) -> pickers.answer(context, code, result, data) }

    AsyncFunction("upload") Coroutine { id: String, path: String, url: String, headers: Map<String, String> ->
      uploads.start(id, path, url, headers)
    }
    Function("cancelUpload") { id: String -> uploads.cancel(id) }

    View(RichEditor::class) {
      Events("onWrite", "onStyles", "onHeight", "onFocusChange")
      Prop("content") { view: RichEditor, value: Map<String, Any?> -> view.content = value }
      Prop("placeholder") { view: RichEditor, value: String -> view.input.hint = value }
      Prop("ink") { view: RichEditor, value: String -> view.input.setTextColor(Color.parseColor(value)) }
      Prop("placeholderInk") { view: RichEditor, value: String -> view.input.setHintTextColor(Color.parseColor(value)) }
      Prop("linkInk") { view: RichEditor, value: String -> view.linkInk = Color.parseColor(value) }
      Prop("dark") { view: RichEditor, value: Boolean -> view.dark = value }
      Prop("fontSize") { view: RichEditor, value: Float -> view.input.textSize = value }
      OnViewDidUpdateProps { view: RichEditor -> view.update() }
      AsyncFunction("toggle") { view: RichEditor, style: String, value: String? -> view.toggle(style, value) }
        .runOnQueue(Queues.MAIN)
      AsyncFunction("focus") { view: RichEditor -> view.takeFocus() }.runOnQueue(Queues.MAIN)
    }
  }
}
