import Foundation

/// How a character looks. The same as in StyledText.kt.
struct Look: Equatable {
  static let plain = Look()
  static let styles = ["bold", "italic", "underline", "link", "color"]

  var bold = false
  var italic = false
  var underline = false
  var link: String?
  var color: String?

  func has(_ style: String) -> Bool {
    switch style {
    case "bold": return bold
    case "italic": return italic
    case "underline": return underline
    case "link": return link != nil
    case "color": return color != nil
    default: return false
    }
  }

  func with(_ style: String, _ value: String?, _ on: Bool) -> Look {
    var look = self
    switch style {
    case "bold": look.bold = on
    case "italic": look.italic = on
    case "underline": look.underline = on
    case "link": look.link = on ? value : nil
    case "color": look.color = on ? value : nil
    default: break
    }
    return look
  }

  /// What is typed after it. A link ends where its text does.
  var next: Look { with("link", nil, false) }
}

/// The looks of a text, one for each unit of UTF-16, as JavaScript counts, apart from the text itself.
///
/// They are not read from the attributes of the field: a keyboard that corrects a word replaces it
/// whole, again and again, and what comes in from outside has a look of its own. Here a replaced part
/// keeps the look of what it replaces.
struct Looks {
  struct Span: Equatable {
    let start: Int
    let end: Int
    let style: String
    var value: String?
  }

  private var looks: [Look] = []
  var size: Int { looks.count }

  subscript(_ index: Int) -> Look { looks.indices.contains(index) ? looks[index] : .plain }

  mutating func set(_ length: Int, _ spans: [Span]) {
    looks = Array(repeating: .plain, count: length)
    for span in spans {
      let start = min(max(span.start, 0), length)
      for at in start..<min(max(span.end, start), length) { looks[at] = looks[at].with(span.style, span.value, true) }
    }
  }

  /// The units `before` at `start` became `after`. Those at both ends that are the same ones keep
  /// their look; the new ones get `typed`, or that of their neighbour.
  mutating func replace(_ start: Int, _ before: [unichar], _ after: [unichar], _ typed: Look?) {
    let most = min(before.count, after.count)
    var head = 0
    while head < most, before[head] == after[head] { head += 1 }
    var tail = 0
    while tail < most - head, before[before.count - 1 - tail] == after[after.count - 1 - tail] { tail += 1 }
    let from = start + head
    let removed = before.count - head - tail
    let added = after.count - head - tail
    let near = removed > 0 ? self[from] : from > 0 ? self[from - 1].next : .plain
    let first = min(from, size)
    looks.replaceSubrange(first..<min(from + removed, size), with: Array(repeating: typed ?? near, count: added))
  }

  mutating func change(_ start: Int, _ end: Int, _ change: (Look) -> Look) {
    for at in start..<max(start, min(end, size)) { looks[at] = change(looks[at]) }
  }

  func all(_ start: Int, _ end: Int, _ style: String) -> Bool { (start..<end).allSatisfy { self[$0].has(style) } }

  /// Pieces of one look between two places.
  func runs(_ start: Int, _ end: Int) -> [(start: Int, end: Int, look: Look)] {
    var out: [(start: Int, end: Int, look: Look)] = []
    var from = start
    while from < end {
      var to = from + 1
      while to < end, self[to] == self[from] { to += 1 }
      out.append((from, to, self[from]))
      from = to
    }
    return out
  }

  /// As JavaScript has them: one span for each style, as long as it goes.
  func spans() -> [Span] {
    Look.styles.flatMap { style -> [Span] in
      func value(_ at: Int) -> String? {
        guard self[at].has(style) else { return nil }
        return style == "link" ? self[at].link : style == "color" ? self[at].color : ""
      }
      var out: [Span] = []
      var from = 0
      while from < size {
        let one = value(from)
        var to = from + 1
        while to < size, value(to) == one { to += 1 }
        if let one { out.append(Span(start: from, end: to, style: style, value: one.isEmpty ? nil : one)) }
        from = to
      }
      return out
    }
  }
}
