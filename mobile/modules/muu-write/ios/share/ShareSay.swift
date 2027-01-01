import Foundation

/// The words of the share sheet.
enum ShareSay: CaseIterable {
  case bringing, kept, keptBody, some, full, fullBody, closed, closedBody, failed, failedBody, done, cancel

  static var isSpanish: Bool = {
    let first = Locale.preferredLanguages.first { $0.hasPrefix("es") || $0.hasPrefix("en") }
    return first?.hasPrefix("es") == true
  }()

  var text: String {
    let (english, spanish) = both
    return Self.isSpanish ? spanish : english
  }

  private var both: (String, String) {
    switch self {
    case .bringing: return ("Bringing it here…", "Trayéndolo…")
    case .kept: return ("It is in Muu", "Ya está en Muu")
    case .keptBody: return ("Open the app to say whom it goes to and send it. It waits for a day.", "Abrí la app para decir a quién va y enviarlo. Te espera un día.")
    case .some: return ("Some of the files could not be taken. The app says which.", "Algunos archivos no se pudieron tomar. La app dice cuáles.")
    case .full: return ("It was not taken", "No se tomó")
    case .fullBody: return ("There are too many waiting. Open the app, finish or discard one, and share it again.", "Hay demasiados esperando. Abrí la app, terminá o descartá uno, y compartilo de nuevo.")
    case .closed: return ("Open the app first", "Abrí primero la app")
    case .closedBody: return ("Nobody has opened it on this phone yet. Then share it again.", "Nadie la abrió todavía en este teléfono. Después compartilo de nuevo.")
    case .failed: return ("It could not be taken", "No se pudo tomar")
    case .failedBody: return ("There may be no room left on this phone.", "Puede que no quede lugar en este teléfono.")
    case .done: return ("Done", "Listo")
    case .cancel: return ("Cancel", "Cancelar")
    }
  }
}
