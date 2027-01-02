import CryptoKit
import UserNotifications
import XCTest

/// What a person ends up with on the screen, with the real folder, the real Keychain and the code that the
/// extension runs. Only the screen is invented, and that Apple brings it.
final class NoticesTests: XCTestCase {
  private let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
  private let keys = SealingKeys("muu.push.tests")
  private lazy var phone = PushPhone(root, keys, isApp: true)
  private let screen = FakeScreen()
  private let box = MemoryShelf()
  private lazy var acts = Acts(box, MemorySeal())
  private let info = AccountInfo(id: "a1", server: "https://mail.example.com", address: "ana@example.com", canWrite: true)
  private let other = AccountInfo(id: "a2", server: "https://mail.example.com", address: "soporte@example.com", canWrite: false)

  override func setUpWithError() throws {
    try keys.deleteAll()
    Say.isSpanish = true
  }

  override func tearDown() {
    try? keys.deleteAll()
    try? FileManager.default.removeItem(at: root)
  }

  /// As iOS does it: the extension fills in the notice, and then it is on the screen.
  @discardableResult
  private func arrive(_ of: Subscription, _ json: [String: Any]) throws -> UNNotificationContent {
    let content = UNMutableNotificationContent()
    (content.title, content.body) = ("push_fallback_title", "push_fallback_body")
    content.userInfo = ["muu": try payload(of.keys, json)]
    let service = NotificationService()
    // It makes its own: it is another process, and it cannot make keys.
    service.phone = { [root, keys] in PushPhone(root, keys, isApp: false) }
    service.screen = { [screen] _ in screen }
    let answered = expectation(description: "answered once")
    var said: UNNotificationContent?
    service.didReceive(UNNotificationRequest(identifier: "apple", content: content, trigger: nil)) {
      said = $0
      answered.fulfill()
    }
    wait(for: [answered], timeout: 20)
    service.serviceExtensionTimeWillExpire()
    let shown = try XCTUnwrap(said)
    screen.all.append((UUID().uuidString, shown))
    return shown
  }

  private func subscribe(_ accounts: [AccountInfo]? = nil, signIn: String = "ana") throws -> Subscription {
    try phone.turn.take {
      _ = phone.stamp()
      return try phone.subscriptions.create(signIn, accounts ?? [info])
    }
  }

  // ---------------------------------------------------------------------------

  func testItSaysWhoAndWhatAndNothingOfTheText() throws {
    let ana = try subscribe()
    var json = mailJson("a1", ["Presupuesto"], count: 4)
    var emails = try XCTUnwrap(json["emails"] as? [[String: Any]])
    emails[0]["preview"] = "la clave es 1234"
    json["emails"] = emails
    let content = try arrive(ana, json)
    XCTAssertEqual(screen.words, ["Ana Pérez / Presupuesto"])
    XCTAssertEqual(content.badge, 4)
    XCTAssertNotNil(content.sound)
    XCTAssertEqual(content.categoryIdentifier, "muu.mail.reply.archive")
    XCTAssertEqual(content.threadIdentifier, "ana/a1/")
    // What Apple brought does not stay with it.
    XCTAssertNil(content.userInfo["muu"])
    XCTAssertFalse("\(content.userInfo)".contains("1234"))
  }

  func testOneConversationIsOneNotice() throws {
    let ana = try subscribe()
    try arrive(ana, mailJson("a1", seq: 1, ["Presupuesto"], thread: "T"))
    try arrive(ana, mailJson("a1", seq: 2, ["Re: Presupuesto"], thread: "T", from: "Bea"))
    try arrive(ana, mailJson("a1", seq: 3, ["Otro"], thread: "U"))
    XCTAssertEqual(screen.words, ["Ana Pérez, Bea  2 / Bea  Re: Presupuesto\nAna Pérez  Presupuesto", "Ana Pérez / Otro"])
    // The two of the first are for the one button.
    XCTAssertEqual(About.read(screen.all[0].content.userInfo)?.emails.map(\.id), ["M1-0", "M2-0"])
  }

  func testSeveralTogetherAreOneEachAndSoundOnce() throws {
    let ana = try subscribe()
    try arrive(ana, mailJson("a1", ["Uno", "Dos"], omitted: 3))
    XCTAssertEqual(Set(screen.words), ["Ana Pérez / Uno", "Ana Pérez / Dos", "3 correos más / ana@example.com"])
    XCTAssertEqual(screen.words.last, "Ana Pérez / Uno", "the newest is the one that arrived")
    XCTAssertEqual(screen.all.filter { $0.content.sound != nil }.count, 1)
    // More that are not named: one number for all of them.
    try arrive(ana, mailJson("a1", seq: 2, ["Tres"], thread: "V", omitted: 2))
    XCTAssertEqual(screen.words.filter { $0.contains("más") }, ["5 correos más / ana@example.com"])
  }

  func testAServerThatNamesNobodyIsOnlyCounted() throws {
    let ana = try subscribe()
    var json = mailJson()
    json["emails"] = [["id": "M1", "threadId": "T1", "muu:redacted": true]]
    let content = try arrive(ana, json)
    XCTAssertEqual(screen.words, ["1 correo nuevo / ana@example.com"])
    XCTAssertEqual(content.categoryIdentifier, "muu.mail")
    json["muu:seq"] = 2
    try arrive(ana, json)
    XCTAssertEqual(screen.words, ["2 correos nuevos / ana@example.com"])
  }

  func testWithMoreThanOneAccountEachNoticeSaysWhoseItIs() throws {
    let ana = try subscribe([info, other])
    try phone.set(PushPhone.Settings(removal: "delete", renewAt: nil))
    let content = try arrive(ana, mailJson("a2"))
    XCTAssertEqual(screen.words, ["Ana Pérez / soporte@example.com / Presupuesto"])
    // Nobody writes from that one, and the button deletes.
    XCTAssertEqual(content.categoryIdentifier, "muu.mail.delete")
  }

  func testWhatCannotBeOpenedSaysThatThereIsMailAndNoMore() throws {
    let ana = try subscribe()
    let stranger = Subscription(id: "x", signIn: "x", keys: WebPush.makeKeys(), accounts: [], madeAt: 0)
    for json in [mailJson(), mailJson("a9")] { try arrive(stranger, json) }
    XCTAssertEqual(screen.words, ["Correo nuevo"], "ten of them say as much as one")
    try arrive(ana, mailJson("a9", ["Secreto"]))
    try arrive(ana, ["@type": "Tomorrow", "accountId": "a1", "subject": "Secreto"])
    XCTAssertEqual(screen.words, ["Correo nuevo"])
    // The keys went with the account.
    XCTAssertTrue(try phone.subscriptions.erase(ana.id))
    try arrive(ana, mailJson(["Secreto"]))
    XCTAssertEqual(screen.words, ["Correo nuevo"])
  }

  func testOneThatWasShownAlreadyIsNotShownAgain() throws {
    let ana = try subscribe()
    try arrive(ana, mailJson(["Hola"]))
    let again = try arrive(ana, mailJson(["Hola"]))
    // iOS shows something whatever we say: without a sound, and with nothing of it.
    XCTAssertEqual(screen.words, ["Ana Pérez / Hola", "Correo nuevo"])
    XCTAssertNil(again.sound)
    XCTAssertEqual(again.interruptionLevel, .passive)
  }

  func testAScreenThatTakesNoMoreStillSaysThatThereIsMail() throws {
    let ana = try subscribe()
    try arrive(ana, mailJson(["Uno"]))
    screen.isStuck = true
    try arrive(ana, mailJson("a1", seq: 2, ["Uno", "Dos"]))
    XCTAssertEqual(screen.words, ["Ana Pérez / Uno", "Correo nuevo"], "and nothing that was there is gone")
  }

  /// A system that does not answer, asked several times for one notice: the time is one for all of it.
  private struct SilentScreen: Screen {
    let end: Date
    func shown() -> [Shown] { SystemScreen.waiting(end) { (_: @escaping ([Shown]) -> Void) in } ?? [] }
    func put(_ id: String, _ content: UNNotificationContent) throws {
      let answer: Bool? = SystemScreen.waiting(end) { _ in }
      if answer == nil { throw Turn.TooLong() }
    }
    func take(_ ids: [String]) {}
    func number(_ count: Int) {}
  }

  func testWithASystemThatDoesNotAnswerItStillSpeaksInTime() throws {
    let ana = try subscribe()
    func arrive(_ json: [String: Any]) throws -> (said: String, seconds: TimeInterval) {
      let content = UNMutableNotificationContent()
      content.userInfo = ["muu": try payload(ana.keys, json)]
      let service = NotificationService()
      service.seconds = 1
      service.phone = { [root, keys] in PushPhone(root, keys, isApp: false) }
      service.screen = { SilentScreen(end: $0) }
      let answered = expectation(description: "answered")
      let start = Date()
      var said = ""
      service.didReceive(UNNotificationRequest(identifier: "apple", content: content, trigger: nil)) {
        said = $0.title
        answered.fulfill()
      }
      wait(for: [answered], timeout: 30)
      return (said, Date().timeIntervalSince(start))
    }
    // Of one conversation it knows enough to say it, and remembers it.
    let one = try arrive(mailJson(["Hola"]))
    XCTAssertEqual(one.said, "Ana Pérez")
    let again = try arrive(mailJson(["Hola"]))
    XCTAssertEqual(again.said, "Correo nuevo")
    // Another next to it cannot be put.
    let three = try arrive(mailJson("a1", seq: 2, ["Uno", "Dos", "Tres"]))
    XCTAssertEqual(three.said, "Correo nuevo")
    for each in [one, again, three] { XCTAssertLessThan(each.seconds, 5) }
  }

  func testAClosedSessionTakesItsNoticesAndTheAppIsToAsk() throws {
    let (ana, luis) = (try subscribe(), try subscribe(signIn: "luis"))
    try arrive(ana, mailJson(["De Ana"]))
    try arrive(luis, mailJson(["De Luis"]))
    try arrive(ana, ["@type": "MuuNotice", "kind": "session.revoked", "muu:seq": 2])
    XCTAssertEqual(screen.words, ["Ana Pérez / ana@example.com / De Luis", "Sesión cerrada / ana@example.com"])
    XCTAssertEqual(try phone.subscriptions.one(ana.id)?.isRevoked, true)
    phone.notices(screen).notRevoked("luis")
    XCTAssertEqual(screen.all.count, 2)
    phone.notices(screen).notRevoked("ana")
    XCTAssertEqual(screen.all.count, 1)
  }

  func testWhatIsOfTheAccount() throws {
    let ana = try subscribe()
    try arrive(ana, ["@type": "MuuNotice", "accountId": "a1", "kind": "send.failed", "muu:seq": 1])
    try arrive(ana, ["@type": "MuuNotice", "accountId": "a1", "kind": "device.added", "muu:seq": 2])
    var returned = mailJson("a1", seq: 3, ["Presupuesto"])
    (returned["@type"], returned["kind"]) = ("MuuNotice", "mail.returned")
    try arrive(ana, returned)
    XCTAssertEqual(screen.words, [
      "Un mensaje no se envió / ana@example.com",
      "Nuevo inicio de sesión / Alguien entró a ana@example.com en otro dispositivo. Si no fuiste vos, cambiá tu contraseña.",
      "Ana Pérez / Volvió a Recibidos / Presupuesto",
    ])
  }

  func testTheProofThatTheServerAsksForIsKeptAndSaysWhatItIs() throws {
    let ana = try subscribe()
    let content = try arrive(ana, ["@type": "PushVerification", "verificationCode": "c0de"])
    XCTAssertEqual(try phone.subscriptions.one(ana.id)?.code, "c0de")
    XCTAssertEqual(About.read(content.userInfo)?.what, .verify)
    XCTAssertEqual(content.title, "Avisos")
    XCTAssertNil(content.sound)
  }

  /// The silent ones, that the app takes: what was read or moved somewhere else goes from here.
  func testWhatWasReadElsewhereGoes() throws {
    let ana = try subscribe()
    try arrive(ana, mailJson("a1", seq: 1, ["Uno"], thread: "T"))
    try arrive(ana, mailJson("a1", seq: 2, ["Dos"], thread: "T", omitted: 3))
    var returned = mailJson("a1", seq: 3, ["Volvió"], thread: "R")
    (returned["@type"], returned["kind"]) = ("MuuNotice", "mail.returned")
    try arrive(ana, returned)
    func picture(_ second: Int, _ live: [String], isCut: Bool = false) throws {
      Silent.take(try payload(ana.keys, countJson("a1", "2026-12-23T15:00:0\(second)Z", live: live, isCut: isCut)), phone, screen, isVisible: false) { false }
    }
    try picture(1, [], isCut: true)
    XCTAssertEqual(screen.all.count, 3, "of a list that is cut nobody deduces what left")
    try picture(2, ["M2-0", "M3-0", "N1", "N2"])
    XCTAssertEqual(Set(screen.words), ["Ana Pérez / Dos", "Ana Pérez / Volvió a Recibidos / Volvió", "2 correos más / ana@example.com"])
    XCTAssertEqual(screen.all.filter { $0.content.sound != nil }.map(\.content.body), ["Volvió"], "nobody hears of it")
    XCTAssertEqual(screen.count, 4)
    try picture(3, [])
    // What came back is told also when it is read.
    XCTAssertEqual(screen.words, ["Ana Pérez / Volvió a Recibidos / Volvió"])
    XCTAssertEqual(screen.count, 0)
    try phone.notices(screen).seen(Place(signIn: "ana", info: info), ["M3-0"])
    XCTAssertEqual(screen.words, [])
  }

  func testWhatTheExtensionDidNotOpenTheAppDoesAndWithoutASound() throws {
    let ana = try subscribe()
    Silent.take(try payload(ana.keys, mailJson(["Hola"])), phone, screen, isVisible: true) { false }
    XCTAssertEqual(screen.words, ["Ana Pérez / Hola"])
    XCTAssertNil(screen.all[0].content.sound)
    XCTAssertEqual(screen.all[0].content.interruptionLevel, .active)
  }

  func testAnAccountThatLeavesTakesItsNotices() throws {
    let (ana, luis) = (try subscribe(), try subscribe(signIn: "luis"))
    try arrive(ana, mailJson("a1", ["De Ana"], omitted: 1))
    try arrive(luis, mailJson(["De Luis"]))
    phone.notices(screen).erase("ana")
    XCTAssertEqual(screen.all.count, 1)
    phone.notices(screen).keepOnly(["ana"])
    XCTAssertEqual(screen.words, [])
  }

  // ---------------------------------------------------------------------------
  // what is done from them
  // ---------------------------------------------------------------------------

  private func touch(_ verb: String, _ text: String? = nil) throws -> Bool {
    // iOS takes it off the screen.
    let one = try XCTUnwrap(screen.all.popLast())
    return Acting(phone: phone, notices: phone.notices(screen), acts: acts, clock: { 5 }).take(verb, one.content.userInfo, text)
  }

  func testAButtonIsWrittenDownOnceAndWithoutWhoNorWhat() throws {
    let ana = try subscribe()
    try arrive(ana, mailJson(["Hola"]))
    let same = screen.all
    XCTAssertTrue(try touch("archive"))
    screen.all = same
    XCTAssertTrue(try touch("archive"))
    let all = try acts.take(self)
    XCTAssertEqual(all.map { [$0.verb, $0.signIn, $0.account, $0.emails[0].id, $0.emails[0].receivedAt] }, [["archive", "ana", "a1", "M1-0", "2026-12-23T14:01:10Z"]])
    XCTAssertFalse(String(decoding: try all[0].toBytes(), as: UTF8.self).contains("Hola"))
    XCTAssertEqual(screen.words, [])
  }

  func testAnAnswerIsWrittenDownAndOneWithoutWordsIsNot() throws {
    let ana = try subscribe()
    try arrive(ana, mailJson(["Hola"]))
    XCTAssertFalse(try touch("reply", "  \n"))
    XCTAssertEqual(screen.words, ["Ana Pérez / Hola"], "it is there again")
    XCTAssertTrue(try touch("reply", " Voy "))
    let act = try XCTUnwrap(acts.take(self).first)
    XCTAssertEqual([act.verb, act.text], ["reply", "Voy"])
    // And how it went.
    let (notices, place) = (phone.notices(screen), Place(signIn: "ana", info: info))
    try notices.answered(place, act.id, act.emails, .waiting)
    XCTAssertEqual(screen.words, ["Correo nuevo / Tu respuesta se va a enviar cuando haya conexión"])
    try notices.answered(place, act.id, act.emails, nil)
    try notices.kept(place, act.id, .keptCheck)
    XCTAssertEqual(screen.words.count, 1)
    XCTAssertEqual(About.read(screen.all[0].content.userInfo)?.draft, act.id)
    try notices.kept(place, act.id, nil)
    XCTAssertEqual(screen.words, [])
  }

  func testWhatCouldNotBeWrittenDownIsSaid() throws {
    let ana = try subscribe()
    try arrive(ana, mailJson(["Hola"]))
    box.isFull = true
    XCTAssertFalse(try touch("reply", "Voy"))
    XCTAssertEqual(screen.words, ["Ana Pérez / Tu respuesta no se envió. Abrí la app para ver el mensaje"])
  }

  func testNothingIsDoneForAnAccountThatLeftNorFromAnythingElse() throws {
    let ana = try subscribe()
    try arrive(ana, mailJson(["Hola"]))
    let info = screen.all[0].content.userInfo
    let acting = Acting(phone: phone, notices: phone.notices(screen), acts: acts, clock: { 5 })
    XCTAssertFalse(acting.take("erase", info, nil))
    var more = try XCTUnwrap(About.read(info))
    more.what = .more
    XCTAssertFalse(acting.take("archive", phone.stamp().info(more), nil))
    XCTAssertTrue(phone.subscriptions.eraseOf("ana"))
    XCTAssertFalse(acting.take("archive", info, nil))
    XCTAssertEqual(try acts.take(self), [])
  }

  /// Whoever has the relay can put a notice on the screen without the extension, with everything inside that ours has.
  func testNothingIsDoneFromANoticeThatTheAppDidNotWrite() throws {
    let ana = try subscribe()
    try arrive(ana, mailJson(["Hola"]))
    let info = screen.all[0].content.userInfo
    let acting = Acting(phone: phone, notices: phone.notices(screen), acts: acts, clock: { 5 })
    var other = try XCTUnwrap(About.read(info))
    XCTAssertFalse(acting.take("archive", other.info, nil), "without a mark")
    other.emails = [MailItem(id: "M9", threadId: "T0", from: "Banco", subject: "Urgente")]
    var moved = phone.stamp().info(other)
    moved["muu.stamp"] = info["muu.stamp"]
    XCTAssertFalse(acting.take("reply", moved, "Voy"), "with the mark of another")
    moved["muu.stamp"] = Stamp(secret: .init(size: .bits256)).info(other)["muu.stamp"]
    XCTAssertFalse(acting.take("archive", moved, nil), "with the mark of another phone")
    XCTAssertEqual(try acts.take(self), [])
    // Nor does the next one of ours take anything from it.
    let forged = UNMutableNotificationContent()
    forged.userInfo = other.info
    screen.all.append(("apple", forged))
    try arrive(ana, mailJson(seq: 2, ["Otra"], thread: "T0"))
    XCTAssertEqual(screen.words.last, "Ana Pérez  2 / Otra\nHola")
    // And ours goes on being ours when the system gives it back.
    let given = try XCTUnwrap(PropertyListSerialization.propertyList(from: PropertyListSerialization.data(fromPropertyList: info, format: .binary, options: 0), format: nil) as? [AnyHashable: Any])
    XCTAssertTrue(acting.take("archive", given, nil))
  }

  /// The one of the app is the one of the extension, the same after starting again, and only the app makes it.
  func testMakingOneQuietGivesNoMarkToWhatSomebodyElseWrote() throws {
    _ = try subscribe()
    let stamp = phone.stamp()
    let notices = phone.notices(screen)
    var about = About(what: .thread, signIn: "ana", account: "a1")
    about.thread = "T"
    about.emails = [MailItem(id: "M1", threadId: "T", mailboxIds: ["b1"])]
    let content = UNMutableNotificationContent()
    content.userInfo = about.info
    let theirs = notices.quiet(content).userInfo
    XCTAssertNil(stamp.read(theirs))
    XCTAssertEqual(About.read(theirs)?.isQuiet, true)
    content.userInfo = stamp.info(about)
    XCTAssertEqual(stamp.read(notices.quiet(content).userInfo)?.isQuiet, true)
  }

  func testTheKeyOfTheMarksIsOneForThePhone() throws {
    let about = About(what: .thread)
    XCTAssertNil(PushPhone(root, keys, isApp: false).stamp().secret)
    let ours = phone.stamp().info(about)
    XCTAssertNotNil(PushPhone(root, keys, isApp: true).stamp().read(ours))
    XCTAssertNotNil(PushPhone(root, keys, isApp: false).stamp().read(ours))
    // It is not one of a subscription that was left without its file.
    try phone.subscriptions.tidy()
    XCTAssertTrue(phone.subscriptions.eraseOf("ana"))
    XCTAssertNotNil(phone.stamp().read(ours))
    // Without its key nobody knows what it was, and the next one is another.
    try keys.deleteAll()
    XCTAssertNil(phone.stamp().read(ours))
    XCTAssertNotNil(phone.stamp().secret)
  }

  /// iOS asks to unlock the phone before it hands over what was touched, and hides who and what.
  func testEveryButtonAsksToUnlockAndNothingHiddenSaysWho() {
    let all = Notices.categories()
    XCTAssertEqual(Set(all.map(\.identifier)), ["muu.mail", "muu.about", "muu.answer", "muu.mail.reply.archive", "muu.mail.reply.delete", "muu.mail.archive", "muu.mail.delete"])
    for one in all {
      for action in one.actions { XCTAssertTrue(action.options.contains(.authenticationRequired), "\(one.identifier) \(action.identifier)") }
      XCTAssertFalse(one.actions.contains { $0.options.contains(.foreground) })
      XCTAssertEqual(one.actions.contains { $0 is UNTextInputNotificationAction }, one.identifier.contains("reply"))
      if one.identifier == "muu.about" { continue }
      XCTAssertEqual(one.options, [])
      XCTAssertEqual(one.hiddenPreviewsBodyPlaceholder, one.identifier == "muu.answer" ? "Sobre la cuenta" : "Correos nuevos: %u")
    }
  }

  /// iOS says it by itself, and it is of no account: none of them going takes it away, nor says whose it is.
  func testThatTheyAreAboutToStopIsSaidOnItsDayAndOfNobody() throws {
    let day = Date(timeIntervalSince1970: 1_800_000_000)
    let one = Reminder.request(day.addingTimeInterval(85 * 86_400), phone.notices(screen).lapsing(), now: day)
    XCTAssertEqual((one.trigger as? UNTimeIntervalNotificationTrigger)?.timeInterval, 85 * 86_400)
    XCTAssertEqual([one.identifier, one.content.title, one.content.body], ["muu.lapsing", "Los avisos están por dejar de llegar", "Abrí la app para seguir recibiéndolos"])
    XCTAssertEqual(one.content.categoryIdentifier, "muu.about")
    // One whose day went by, as with the clock changed, waits a minute: iOS takes no moment that is over.
    let late = Reminder.request(day.addingTimeInterval(-5), one.content, now: day)
    XCTAssertEqual((late.trigger as? UNTimeIntervalNotificationTrigger)?.timeInterval, 60)
    screen.all.append((one.identifier, one.content))
    phone.notices(screen).keepOnly([])
    XCTAssertEqual(screen.all.count, 1)
  }

  func testEverythingIsSaidInBothLanguages() {
    for one in Say.allCases {
      Say.isSpanish = true
      let spanish = one.text
      Say.isSpanish = false
      XCTAssertNotEqual(one.text, spanish)
      XCTAssertEqual(one.text.contains("%@"), spanish.contains("%@"))
    }
    XCTAssertEqual([Say.many(1), Say.more(2)], ["1 new message", "2 more messages"])
  }

  // ---------------------------------------------------------------------------
  // what both processes share
  // ---------------------------------------------------------------------------

  func testNothingInTheFolderOfBothIsInClear() throws {
    let ana = try subscribe()
    try arrive(ana, mailJson(["Presupuesto"]))
    try phone.set(PushPhone.Settings(removal: "delete", renewAt: 9))
    XCTAssertEqual([phone.settings.removal, "\(phone.settings.renewAt ?? 0)"], ["delete", "9"])
    let files = try XCTUnwrap(FileManager.default.enumerator(at: root, includingPropertiesForKeys: [.isRegularFileKey, .isExcludedFromBackupKey])).compactMap { $0 as? URL }
      .filter { try $0.resourceValues(forKeys: [.isRegularFileKey]).isRegularFile == true }
    XCTAssertEqual(Set(files.map(\.lastPathComponent)), ["settings", "stamp", "turn", ana.id])
    for file in files {
      let text = String(decoding: try Data(contentsOf: file), as: UTF8.self)
      for word in ["ana", "example", "Presupuesto", Base64Url.encode(ana.keys.secret), Base64Url.encode(ana.keys.auth)] {
        XCTAssertFalse(text.contains(word), "\(file.lastPathComponent) has \(word)")
      }
    }
    XCTAssertEqual(try URL(fileURLWithPath: root.path).resourceValues(forKeys: [.isExcludedFromBackupKey]).isExcludedFromBackup, true)
  }

  /// iOS gives it 30 seconds and some 24 MB, and it tries each key until one opens: 16 is the most there can be (§6.1).
  func testWithAllTheSubscriptionsThereCanBeItIsStillLittleWork() throws {
    func footprint() -> Int {
      var (about, count) = (task_vm_info_data_t(), mach_msg_type_number_t(MemoryLayout<task_vm_info_data_t>.size / MemoryLayout<natural_t>.size))
      let status = withUnsafeMutablePointer(to: &about) {
        $0.withMemoryRebound(to: integer_t.self, capacity: Int(count)) { task_info(mach_task_self_, task_flavor_t(TASK_VM_INFO), $0, &count) }
      }
      return status == KERN_SUCCESS ? Int(about.phys_footprint) : 0
    }
    let all = try (0..<16).map { try subscribe(signIn: "s\($0)") }
    let (start, before) = (Date(), footprint())
    for one in all { try arrive(one, mailJson(["Hola"])) }
    let (each, more) = (Date().timeIntervalSince(start) / 16, footprint() - before)
    print("A notice among 16 subscriptions: \(Int(each * 1000)) ms, and \(more / 1024) KB more after all of them")
    XCTAssertEqual(screen.all.count, 16)
    XCTAssertLessThan(each, 3)
    XCTAssertLessThan(more, 8 * 1024 * 1024)
  }

  /// Without its key the extension cannot make another: whatever it sealed with that one the app would not know of.
  func testTheExtensionMakesNoKeys() throws {
    let ana = try subscribe()
    let theirs = PushPhone(root, keys, isApp: false)
    XCTAssertNotNil(try theirs.subscriptions.change(ana.id) { $0.repeats = 1 })
    XCTAssertThrowsError(try theirs.subscriptions.create("luis", []))
    XCTAssertEqual(Set(try keys.names()), ["stamp", ana.id])
  }

  /// Two of them in one process wait for each other as two processes do: the system holds it by the opening of the file.
  func testOneWaitsForTheOther() throws {
    let (mine, theirs) = (Turn(root.appendingPathComponent("turn")), Turn(root.appendingPathComponent("turn")))
    let (isHeld, isOver) = (expectation(description: "held"), expectation(description: "over"))
    let end = DispatchSemaphore(value: 0)
    DispatchQueue.global().async {
      _ = try? theirs.take {
        isHeld.fulfill()
        end.wait()
      }
      isOver.fulfill()
    }
    wait(for: [isHeld], timeout: 10)
    XCTAssertThrowsError(try mine.take(wait: 0.3) { XCTFail("both at once") }) { XCTAssertTrue($0 is Turn.TooLong) }
    end.signal()
    wait(for: [isOver], timeout: 10)
    // Inside one's own turn there is no waiting.
    XCTAssertEqual(try mine.take { try mine.take { 7 } }, 7)
    XCTAssertEqual(try theirs.take { 8 }, 8)
  }

  /// The keys of the notices are not where the app's own are, nor the other way round.
  func testAKeyOfAGroupIsAskedForWithItsGroup() throws {
    let wrong = SealingKeys("muu.push.tests", group: "group.com.example.not.ours")
    // No program is given a group that it does not have.
    XCTAssertThrowsError(try wrong.create("one"))
    XCTAssertEqual(try keys.names(), [])
  }
}

private func mailJson(_ subjects: [String]) -> [String: Any] { mailJson("a1", seq: 1, subjects) }
