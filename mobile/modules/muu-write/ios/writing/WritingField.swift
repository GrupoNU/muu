import UIKit

/// The field a message is written in: iOS's own, with a few styles.
///
/// It takes and gives text and marks, and never HTML: nothing here reads markup. Whatever comes in,
/// pasted, dropped, dictated or from the keyboard, comes in as text. It is as tall as its text, and
/// the page around it is what scrolls. RichEditor.kt is the same for Android.
final class WritingField: UIView, UITextViewDelegate, NSTextStorageDelegate {
  /// Starts a line of a list. The same as in src/compose/richText.ts.
  static let bullet = "\u{2022} "
  /// Stands for a picture or another thing that is not text.
  private static let object = "\u{FFFC}"
  private static let newLine = unichar(10)

  struct State: Equatable {
    var styles: [String] = []
    var selected = false
    var link = ""
  }

  let input = UITextView(usingTextLayoutManager: false)
  private let hint = UILabel()

  var onWrite: (String, [Looks.Span]) -> Void = { _, _ in }
  var onStyles: (State) -> Void = { _ in }
  var onHeight: (CGFloat) -> Void = { _ in }
  var onFocusChange: (Bool) -> Void = { _ in }

  var ink = UIColor.black
  var linkInk = UIColor.blue
  var hintInk = UIColor.gray { didSet { hint.textColor = hintInk } }
  var dark = false
  var fontSize: CGFloat = 15.5
  var placeholder = "" {
    didSet {
      hint.text = placeholder
      input.accessibilityLabel = placeholder
    }
  }

  private var looks = Looks()
  /// What is typed at a place looks like, when the person chose it with nothing selected there.
  private var typed: (at: Int, look: Look)?
  /// Text of ours, and not of the person's.
  private var isOurs = false
  private var before: [unichar] = []
  /// Since the field told of the last change: where, and how much was written there.
  private var changed: (from: Int, to: Int, wroteLine: Bool)?
  private var told: State?
  private var height: CGFloat = 0
  private var painted: (ink: UIColor, link: UIColor, dark: Bool, size: CGFloat)?

  override init(frame: CGRect) {
    super.init(frame: frame)
    input.delegate = self
    input.textStorage.delegate = self
    input.backgroundColor = .clear
    input.isScrollEnabled = false
    input.textContainerInset = .zero
    input.textContainer.lineFragmentPadding = 0
    // Without it iOS puts in the look that text had in another app, and pictures.
    input.allowsEditingTextAttributes = false
    input.dataDetectorTypes = []
    if #available(iOS 18, *) {
      input.supportsAdaptiveImageGlyph = false
      input.allowedWritingToolsResultOptions = .plainText
    }
    hint.numberOfLines = 0
    hint.isAccessibilityElement = false
    hint.textColor = hintInk
    addSubview(hint)
    addSubview(input)
  }

  required init?(coder: NSCoder) { nil }

  // MARK: What JavaScript asks

  func set(_ text: String, _ spans: [Looks.Span], caretAtEnd: Bool) {
    quietly { input.text = text }
    let length = units().count
    looks.set(length, spans)
    before = units()
    typed = nil
    changed = nil
    paint(0, length)
    input.selectedRange = NSRange(location: caretAtEnd ? length : 0, length: 0)
    grown()
  }

  /// After a change of colours or of size.
  func repaint() {
    if let painted, painted == (ink, linkInk, dark, size) { return }
    painted = (ink, linkInk, dark, size)
    hint.font = font(.plain)
    paint(0, looks.size)
    grown()
  }

  func takeFocus() { input.becomeFirstResponder() }

  /// On what is selected, or on what comes next.
  func toggle(_ style: String, _ value: String?) {
    let (start, end) = selection
    if style == "bullet" { return toggleBullets(start, end) }
    if start == end {
      if style == "link", let value { return insertLink(start, value) }
      let now = here(start)
      typed = (start, now.with(style, value, value != nil || !now.has(style)))
      dressTyping()
      return tellStyles()
    }
    // With a value it is given; without one it is put, or taken off when all of it has it.
    let on = value != nil || (style != "link" && style != "color" && !looks.all(start, end, style))
    looks.change(start, end) { $0.with(style, value, on) }
    paint(start, end)
    tellText()
    tellStyles()
  }

  // MARK: Changes

  private func insertLink(_ at: Int, _ address: String) {
    var text = address
    for start in ["mailto:", "https://"] where text.hasPrefix(start) { text.removeFirst(start.count) }
    if text.hasSuffix("/") { text.removeLast() }
    typed = (at, Look.plain.with("link", address, true))
    put(text, at, at)
    tellStyles()
  }

  private func toggleBullets(_ start: Int, _ end: Int) {
    let text = units()
    var lines: [Int] = []
    var line = lineStart(text, start)
    while true {
      lines.append(line)
      guard let next = text[line...].firstIndex(of: Self.newLine), next < end else { break }
      line = next + 1
    }
    let on = !lines.allSatisfy { isBullet(text, $0) }
    let size = Self.bullet.utf16.count
    var (from, to) = (start, end)
    // From the last one: each change moves what comes after it.
    for at in lines.reversed() where isBullet(text, at) != on {
      if on { put(Self.bullet, at, at) } else { put("", at, at + size) }
      // What was selected goes on being so.
      if at <= from { from = on ? from + size : max(at, from - size) }
      to = on ? to + size : max(from, to - size)
    }
    input.selectedRange = NSRange(location: from, length: to - from)
    dressTyping()
    tellStyles()
  }

  private func isBullet(_ text: [unichar], _ at: Int) -> Bool { text[min(at, text.count)...].starts(with: Self.bullet.utf16) }

  private func lineStart(_ text: [unichar], _ at: Int) -> Int {
    (text[..<min(max(at, 0), text.count)].lastIndex(of: Self.newLine) ?? -1) + 1
  }

  /// As if it was typed, so that the person can take it back. It tells of it as of any other change.
  private func put(_ text: String, _ start: Int, _ end: Int) {
    guard let from = input.position(from: input.beginningOfDocument, offset: start),
      let to = input.position(from: input.beginningOfDocument, offset: end), let range = input.textRange(from: from, to: to)
    else { return }
    input.replace(range, withText: text)
    settle()
  }

  /// The look of what is typed at a place.
  private func here(_ at: Int) -> Look {
    if let typed, typed.at == at { return typed.look }
    return looks[at > 0 ? at - 1 : 0].next
  }

  private func quietly(_ work: () -> Void) {
    isOurs = true
    work()
    isOurs = false
  }

  private func units() -> [unichar] { Array(input.textStorage.string.utf16) }

  private var selection: (Int, Int) { (input.selectedRange.location, input.selectedRange.location + input.selectedRange.length) }

  /// Every change goes through here, whoever makes it: the keyboard, a correction, dictation, a
  /// paste, undoing. It only takes note: nothing of the text can be touched now.
  func textStorage(
    _ storage: NSTextStorage, didProcessEditing mask: NSTextStorage.EditActions, range: NSRange, changeInLength delta: Int
  ) {
    guard !isOurs, mask.contains(.editedCharacters) else { return }
    let now = Array(storage.string.utf16)
    let removed = max(0, range.length - delta)
    let start = range.location
    let end = min(start + removed, before.count)
    let written = Array(now[start..<min(start + range.length, now.count)])
    let look = typed.flatMap { (start...start + range.length).contains($0.at) ? $0.look : nil }
    looks.replace(start, Array(before[min(start, end)..<end]), written, look)
    typed = nil
    before = now
    // One new line, typed. Of a paste nothing is guessed.
    changed = (start, start + range.length, delta == 1 && written.last == Self.newLine)
  }

  func textViewDidChange(_ view: UITextView) { settle() }

  /// What a change leaves to do, once: iOS tells of some of ours, and not of others.
  private func settle() {
    guard let change = changed else { return }
    changed = nil
    if dropObjects() { return }
    // The keyboard is still guessing: its marks are on the text, and it goes on from them.
    if input.markedTextRange == nil { paint(change.from, change.to) }
    if change.wroteLine { goOnWithList(change.to - 1) }
    dressTyping()
    tellText()
    tellStyles()
    grown()
  }

  /// True when there was something that is not text. Then this is told again, without it.
  private func dropObjects() -> Bool {
    let text = units()
    guard let at = text.lastIndex(of: Self.object.utf16.first!) else { return false }
    put("", at, at + 1)
    return true
  }

  /// A new line after one of a list starts another; after an empty one, it ends the list.
  private func goOnWithList(_ newLine: Int) {
    let text = units()
    let start = lineStart(text, newLine)
    guard isBullet(text, start) else { return }
    if newLine == start + Self.bullet.utf16.count { put("", start, newLine + 1) } else { put(Self.bullet, newLine + 1, newLine + 1) }
  }

  // MARK: How it looks

  private var size: CGFloat { UIFontMetrics(forTextStyle: .body).scaledValue(for: fontSize) }

  private func font(_ look: Look) -> UIFont {
    let plain = UIFont.systemFont(ofSize: size, weight: look.bold ? .bold : .regular)
    guard look.italic, let slanted = plain.fontDescriptor.withSymbolicTraits(plain.fontDescriptor.symbolicTraits.union(.traitItalic)) else { return plain }
    return UIFont(descriptor: slanted, size: size)
  }

  private func dress(_ look: Look) -> [NSAttributedString.Key: Any] {
    let lines = NSMutableParagraphStyle()
    lines.lineSpacing = size * 0.25
    var dress: [NSAttributedString.Key: Any] = [.font: font(look), .foregroundColor: ink, .paragraphStyle: lines]
    if look.link != nil { dress[.foregroundColor] = linkInk } else if let color = look.color { dress[.foregroundColor] = visible(color) }
    if look.underline || look.link != nil { dress[.underlineStyle] = NSUnderlineStyle.single.rawValue }
    return dress
  }

  /// Every attribute of whole lines, those of the change: what came in with a look of its own loses it.
  private func paint(_ start: Int, _ end: Int) {
    let text = units()
    let from = lineStart(text, start)
    let last = min(max(end, 0), text.count)
    let to = text[last...].firstIndex(of: Self.newLine) ?? text.count
    quietly {
      input.textStorage.beginEditing()
      for run in looks.runs(from, to + (to < text.count ? 1 : 0)) {
        input.textStorage.setAttributes(dress(run.look), range: NSRange(location: run.start, length: run.end - run.start))
      }
      input.textStorage.endEditing()
    }
    dressTyping()
  }

  private func dressTyping() { input.typingAttributes = dress(here(selection.0)) }

  /// The colours are chosen for the white paper of a message. On a dark screen, the same one but lighter.
  private func visible(_ color: String) -> UIColor {
    guard color.hasPrefix("#"), color.count == 7, let value = Int(color.dropFirst(), radix: 16) else { return .gray }
    func part(_ shift: Int) -> CGFloat {
      let part = CGFloat(value >> shift & 0xFF) / 255
      return dark ? part * 0.55 + 0.45 : part
    }
    return UIColor(red: part(16), green: part(8), blue: part(0), alpha: 1)
  }

  // MARK: What it tells

  private func tellText() { onWrite(input.textStorage.string, looks.spans()) }

  private func tellStyles() {
    let (start, end) = selection
    let text = units()
    var state = State(
      styles: Look.styles.filter { start == end ? here(start).has($0) : looks.all(start, end, $0) }, selected: start != end,
      link: looks[start == end ? start - 1 : start].link ?? "")
    if isBullet(text, lineStart(text, start)) { state.styles.append("bullet") }
    if state == told { return }
    told = state
    onStyles(state)
  }

  func textViewDidChangeSelection(_ view: UITextView) {
    if isOurs || changed != nil { return }
    if let typed, typed.at != selection.0 { self.typed = nil }
    dressTyping()
    tellStyles()
    showCaret()
  }

  func textViewDidBeginEditing(_ view: UITextView) { onFocusChange(true) }
  func textViewDidEndEditing(_ view: UITextView) { onFocusChange(false) }

  // MARK: How tall it is

  override func layoutSubviews() {
    super.layoutSubviews()
    grown()
    // The page has made room for one line more, and everything of it is in its place after this.
    DispatchQueue.main.async { [weak self] in self?.showCaret() }
  }

  private func grown() {
    hint.isHidden = !input.textStorage.string.isEmpty
    guard bounds.width > 0 else { return }
    let wanted = input.sizeThatFits(CGSize(width: bounds.width, height: .greatestFiniteMagnitude)).height.rounded(.up)
    // Never shorter than its own box: a tap under the text is a tap on it.
    input.frame = CGRect(x: 0, y: 0, width: bounds.width, height: max(wanted, bounds.height))
    hint.frame = CGRect(origin: .zero, size: hint.sizeThatFits(CGSize(width: bounds.width, height: .greatestFiniteMagnitude)))
    if wanted == height { return }
    height = wanted
    onHeight(wanted)
  }

  /// The page scrolls, and does not know where in this field somebody writes.
  private func showCaret() {
    guard input.isFirstResponder, let place = input.selectedTextRange?.end else { return }
    let caret = input.caretRect(for: place)
    guard caret.minY.isFinite, caret.height > 0 else { return }
    var view = superview
    while let around = view, !(around is UIScrollView) { view = around.superview }
    guard let page = view as? UIScrollView else { return }
    page.scrollRectToVisible(input.convert(caret.insetBy(dx: 0, dy: -12), to: page), animated: false)
  }
}
