import ExpoModulesCore
import UIKit

/// WritingField as a component.
public final class RichEditor: ExpoView {
  let onWrite = EventDispatcher()
  let onStyles = EventDispatcher()
  let onHeight = EventDispatcher()
  let onFocusChange = EventDispatcher()

  /// Read once for each `key`: from then on, what is on the field is what counts.
  var content: [String: Any] = [:]
  let field = WritingField()
  private var shown: String?

  public required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    addSubview(field)
    field.onWrite = { [weak self] text, spans in self?.onWrite(["text": text, "spans": spans.map(said)]) }
    field.onStyles = { [weak self] state in
      self?.onStyles(["styles": state.styles, "selected": state.selected, "link": state.link])
    }
    field.onHeight = { [weak self] height in self?.onHeight(["height": height]) }
    field.onFocusChange = { [weak self] focused in self?.onFocusChange(["focused": focused]) }
  }

  func update() {
    field.repaint()
    guard let key = content["key"] as? String, key != shown else { return }
    shown = key
    let spans = (content["spans"] as? [[String: Any]] ?? []).compactMap { span -> Looks.Span? in
      guard let start = span["start"] as? NSNumber, let end = span["end"] as? NSNumber, let style = span["style"] as? String else { return nil }
      return Looks.Span(start: start.intValue, end: end.intValue, style: style, value: span["value"] as? String)
    }
    field.set(content["text"] as? String ?? "", spans, caretAtEnd: content["caretAtEnd"] as? Bool ?? false)
  }

  public override func layoutSubviews() {
    super.layoutSubviews()
    field.frame = bounds
  }
}

private func said(_ span: Looks.Span) -> [String: Any] {
  var said: [String: Any] = ["start": span.start, "end": span.end, "style": span.style]
  if let value = span.value { said["value"] = value }
  return said
}
