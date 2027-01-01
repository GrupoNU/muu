import Foundation

/// The words of the notices, that are said with the app closed: the same as in android/src/main/res.
/// Here, and not in files of the bundle, because two programs say them.
enum Say: String, CaseIterable {
  case new, noSubject, returned, account, reply, send, archive, delete, read, waiting, replyFailed, kept, keptLate, keptCheck, keptFailed, actFailed
  case sendFailed, deviceAdded, deviceAddedBody, revoked, revokedBody, ready, readyBody, lapsing, lapsingBody
  /// For the system to put a number in.
  case hidden

  static var isSpanish: Bool = {
    let first = Locale.preferredLanguages.first { $0.hasPrefix("es") || $0.hasPrefix("en") }
    return first?.hasPrefix("es") == true
  }()

  var text: String { Self.isSpanish ? spanish : english }

  static func many(_ count: Int) -> String {
    if isSpanish { return count == 1 ? "1 correo nuevo" : "\(count) correos nuevos" }
    return count == 1 ? "1 new message" : "\(count) new messages"
  }

  static func more(_ count: Int) -> String {
    if isSpanish { return count == 1 ? "1 correo más" : "\(count) correos más" }
    return count == 1 ? "1 more message" : "\(count) more messages"
  }

  func with(_ word: String) -> String { text.replacingOccurrences(of: "%@", with: word) }

  private var english: String {
    switch self {
    case .new: return "New mail"
    case .noSubject: return "(no subject)"
    case .returned: return "Back in Inbox"
    case .account: return "About the account"
    case .reply: return "Reply"
    case .send: return "Send"
    case .archive: return "Archive"
    case .delete: return "Delete"
    case .read: return "Mark as read"
    case .waiting: return "Your reply will be sent when there is a connection"
    case .replyFailed: return "Your reply was not sent. Open the app to see the message"
    case .kept: return "Your reply was not sent"
    case .keptLate: return "It could not leave in time and was kept as a draft"
    case .keptCheck: return "It would go to another address than the one that wrote, or to several. Tap to see whom it goes to, and send it from there"
    case .keptFailed: return "It was kept as a draft. Tap to see it"
    case .actFailed: return "It could not be done. Open the app to see the message"
    case .sendFailed: return "A message was not sent"
    case .deviceAdded: return "New sign-in"
    case .deviceAddedBody: return "Somebody signed in to %@ on another device. If it was not you, change your password."
    case .revoked: return "Signed out"
    case .revokedBody: return "The session on this phone was closed"
    case .ready: return "Notifications"
    case .readyBody: return "Your server can reach this phone. Open the app to finish"
    case .lapsing: return "Notifications are about to stop"
    case .lapsingBody: return "Open the app to keep getting them"
    case .hidden: return "New messages: %u"
    }
  }

  private var spanish: String {
    switch self {
    case .new: return "Correo nuevo"
    case .noSubject: return "(sin asunto)"
    case .returned: return "Volvió a Recibidos"
    case .account: return "Sobre la cuenta"
    case .reply: return "Responder"
    case .send: return "Enviar"
    case .archive: return "Archivar"
    case .delete: return "Eliminar"
    case .read: return "Marcar como leído"
    case .waiting: return "Tu respuesta se va a enviar cuando haya conexión"
    case .replyFailed: return "Tu respuesta no se envió. Abrí la app para ver el mensaje"
    case .kept: return "Tu respuesta no se envió"
    case .keptLate: return "No pudo salir a tiempo y quedó como borrador"
    case .keptCheck: return "Iría a otra dirección que la de quien escribió, o a varias. Tocá para ver a quién va, y enviala desde ahí"
    case .keptFailed: return "Quedó como borrador. Tocá para verla"
    case .actFailed: return "No se pudo hacer. Abrí la app para ver el mensaje"
    case .sendFailed: return "Un mensaje no se envió"
    case .deviceAdded: return "Nuevo inicio de sesión"
    case .deviceAddedBody: return "Alguien entró a %@ en otro dispositivo. Si no fuiste vos, cambiá tu contraseña."
    case .revoked: return "Sesión cerrada"
    case .revokedBody: return "Se cerró la sesión en este teléfono"
    case .ready: return "Avisos"
    case .readyBody: return "Tu servidor ya puede avisarle a este teléfono. Abrí la app para terminar"
    case .lapsing: return "Los avisos están por dejar de llegar"
    case .lapsingBody: return "Abrí la app para seguir recibiéndolos"
    case .hidden: return "Correos nuevos: %u"
    }
  }
}
