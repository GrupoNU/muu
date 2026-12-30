package expo.modules.muumail

import android.graphics.Color
import expo.modules.kotlin.exception.Exceptions
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

/** The parts of the reader no JavaScript should do: a WebView with nothing in it, and files. */
class MuuMailModule : Module() {
  private val files by lazy { MailFiles(appContext.reactContext ?: throw Exceptions.ReactContextLost()) }

  override fun definition() = ModuleDefinition {
    Name("MuuMail")

    AsyncFunction("write") { path: String, bytes: ByteArray, append: Boolean -> files.clear.write(path, bytes, append) }
    AsyncFunction("use") { path: String -> files.clear.use(path).toDouble() }
    AsyncFunction("move") { from: String, to: String -> files.clear.move(from, to) }
    AsyncFunction("release") { path: String -> files.clear.release(path) }
    AsyncFunction("erase") { path: String -> files.clear.erase(path) }
    AsyncFunction("names") { files.clear.names() }
    AsyncFunction("clean") { olderThanMs: Double -> files.clear.clean(olderThanMs.toLong()) }
    AsyncFunction("open") { path: String, type: String -> files.open(path, type) }
    AsyncFunction("share") { path: String, type: String -> files.share(path, type) }

    View(MailView::class) {
      Events("onHeight", "onLink", "onFail")
      Prop("document") { view: MailView, value: String -> view.document = value }
      Prop("proxy") { view: MailView, value: String -> view.proxy = value }
      Prop("images") { view: MailView, value: Map<String, String> -> view.places = value }
      Prop("ground") { view: MailView, value: String -> view.ground = Color.parseColor(value) }
      OnViewDidUpdateProps { view: MailView -> view.update() }
      OnViewDestroys { view: MailView -> view.close() }
    }
  }
}
