import XCTest

/// The rules of the notices, as modules/muu-push/jvm-test has them for Android. A change in one is a change in both.
final class PushTests: XCTestCase {
  private let day: Int64 = 86_400_000
  private var clock: Int64 = 100 * 86_400_000
  private var ids = 0
  private let shelf = MemoryShelf()
  private let seal = MemorySeal()
  private lazy var all = Subscriptions(shelf, seal, newId: { [unowned self] in
    defer { ids += 1 }
    return "s\(ids)"
  }, clock: { [unowned self] in clock })
  private let info = AccountInfo(id: "a1", server: "https://mail.example.com", address: "ana@example.com", canWrite: true)

  // ---------------------------------------------------------------------------
  // opening
  // ---------------------------------------------------------------------------

  private func bytes(_ text: String) throws -> Data { try XCTUnwrap(Base64Url.decode(text)) }

  /// RFC 8291 §5 and appendix A, byte for byte.
  func testTheExampleOfTheStandardOpens() throws {
    let keys = PushKeys(
      secret: try bytes("q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94"),
      open: try bytes("BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4"),
      auth: try bytes("BTBZMqHH6r4Tts7J_aSIgg"))
    let body = try bytes(
      "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN")
    XCTAssertEqual(WebPush.open(body, keys), Data("When I grow up, I want to be a watermelon".utf8))
  }

  /// Written once by muud's own code, for a pair of keys that is of nobody: the file of the other half.
  func testWhatMuudWritesIsRead() throws {
    let file = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
      .appendingPathComponent("../../muu-push/jvm-test/src/test/resources/muud.json").standardizedFileURL
    let json = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: file)) as? [String: Any])
    func key(_ name: String) throws -> Data { try bytes(XCTUnwrap(json[name] as? String)) }
    let keys = PushKeys(secret: try key("private"), open: try key("public"), auth: try key("auth"))
    let read = try XCTUnwrap(json["bodies"] as? [String]).map { Notice.read(try XCTUnwrap(WebPush.open(bytes($0), keys))) }
    guard read.count == 3, case .mail(let mail) = read[0] else { return XCTFail("\(read)") }
    XCTAssertEqual(mail.seq, 41)
    XCTAssertEqual(mail.omitted, 2)
    XCTAssertEqual(mail.emails.map { [$0.id, $0.threadId, $0.from, $0.subject] }, [["e4f2", "t9", "Ana Pérez <estudio>", "Presupuesto & planos"]])
    XCTAssertEqual(read[1], .sessionRevoked(seq: 42))
    XCTAssertEqual(read[2].seq, 43)
  }

  func testWhatWasSealedForAPhoneOpensThereAndNowhereElse() throws {
    let mine = WebPush.makeKeys()
    let sealed = try sealFor(mine, Data("hola".utf8))
    XCTAssertEqual(sealed.count, 2048)
    XCTAssertEqual(WebPush.open(sealed, mine), Data("hola".utf8))
    XCTAssertNil(WebPush.open(sealed, WebPush.makeKeys()))
    // The same pair with the secret of another subscription.
    XCTAssertNil(WebPush.open(sealed, PushKeys(secret: mine.secret, open: mine.open, auth: Data(count: 16))))
  }

  func testOneByteChangedAnywhereAndItDoesNotOpen() throws {
    let mine = WebPush.makeKeys()
    let sealed = try sealFor(mine, Data("hola".utf8), size: 200)
    // The size of a record is not signed, and only its being too small means something.
    for at in sealed.indices where !(16...19).contains(at) {
      var changed = sealed
      changed[at] ^= 1
      XCTAssertNil(WebPush.open(changed, mine), "byte \(at)")
    }
  }

  func testWhatIsNotOneWholeRecordDoesNotOpen() throws {
    let mine = WebPush.makeKeys()
    let plain = Data("hola".utf8)
    XCTAssertNil(WebPush.open(try sealFor(mine, plain, mark: 1), mine), "a record that is not the last")
    XCTAssertNil(WebPush.open(try sealFor(mine, Data(), mark: 0), mine), "no mark")
    XCTAssertNil(WebPush.open(try sealFor(mine, plain, recordSize: 100), mine), "several records")
    XCTAssertNil(WebPush.open(try sealFor(mine, plain, size: 4097), mine), "larger than any")
    for size in [0, 1, 20, 21, 85, 86, 102] { XCTAssertNil(WebPush.open(Data(count: size), mine), "\(size) bytes") }
    var outside = try sealFor(mine, plain)
    outside.replaceSubrange(22..<86, with: Data(count: 64))
    XCTAssertNil(WebPush.open(outside, mine), "a point that is not on the curve")
  }

  func testBase64UrlGoesAndComesBack() {
    for size in 0...70 {
      let some = Data((0..<size).map { _ in UInt8.random(in: 0...255) })
      XCTAssertEqual(Base64Url.decode(Base64Url.encode(some)), some)
    }
    for bad in ["a", "ab=", "a b", "+/", "ñ", "ab\n", "ab"] { XCTAssertNil(Base64Url.decode(bad), bad) }
  }

  // ---------------------------------------------------------------------------
  // what it says
  // ---------------------------------------------------------------------------

  private func notice(_ json: [String: Any]) throws -> Notice { Notice.read(try JSONSerialization.data(withJSONObject: json)) }

  func testWhatAStrangerCallsThemselvesIsLookedAt() throws {
    var json = mailJson(["a\nb"])
    json["emails"] = [["id": "M1", "subject": "a\nb", "from": [["name": "banco@example.com", "email": "mallory@example.net"]], "preview": "la clave es 1234"]]
    guard case .mail(let mail) = try notice(json) else { return XCTFail() }
    XCTAssertEqual(mail.emails, [MailItem(id: "M1", threadId: "M1", from: "mallory@example.net", subject: "a b")])
    // The text of a message is not taken, although somebody sends it.
    XCTAssertFalse("\(mail.emails[0].fields)".contains("1234"))
    json["emails"] = [["id": "M1", "muu:redacted": true]]
    guard case .mail(let hidden) = try notice(json) else { return XCTFail() }
    XCTAssertTrue(hidden.emails[0].isRedacted)
  }

  func testWhatIsNotKnownIsUnknownAndNeverFails() throws {
    for text in [
      "", "[]", "null", "{", "{}", #"{"@type":"Something","accountId":"a1"}"#, #"{"@type":"MuuNotice","accountId":"a1","kind":"new.kind"}"#,
      #"{"@type":"EmailPush"}"#, #"{"@type":"EmailCount","accountId":"a1"}"#, #"{"@type":"EmailPush","accountId":7}"#, #"{"@type":"PushVerification"}"#,
    ] { XCTAssertEqual(Notice.read(Data(text.utf8)), .unknown(seq: nil), text) }
    let odd = #"{"@type":"EmailPush","accountId":"a1","emails":[7,{},{"id":"M1","from":"x","mailboxIds":3}]}"#
    guard case .mail(let mail) = Notice.read(Data(odd.utf8)) else { return XCTFail() }
    XCTAssertEqual(mail.emails.map(\.id), ["M1"])
  }

  func testOfAListThatIsCutNobodyDeducesWhatLeft() throws {
    func live(_ json: [String: Any]) throws -> Set<String>? {
      guard case .count(let picture) = try notice(json) else { throw FakeFailure("not a picture") }
      return picture.live
    }
    XCTAssertEqual(try live(countJson("a1", "2026-12-23T14:09:40.120Z", live: ["M1"])), ["M1"])
    XCTAssertNil(try live(countJson("a1", "2026-12-23T14:09:40.120Z", isCut: true)))
    var silent = countJson("a1", "2026-12-23T14:09:40.120Z")
    silent["muu:liveTruncated"] = nil
    XCTAssertNil(try live(silent))
  }

  func testDatesAreComparedAsDates() throws {
    XCTAssertEqual(Instant.micros("1970-01-01T00:00:00Z"), 0)
    XCTAssertEqual(Instant.micros("2026-12-23T14:02:11Z"), 1_798_034_531_000_000)
    XCTAssertEqual(Instant.micros("2000-02-29T00:00:00Z"), 951_782_400_000_000)
    XCTAssertEqual(Instant.micros("1970-01-01T00:00:00.000001Z"), 1)
    XCTAssertEqual(Instant.micros("1970-01-01T00:00:00.9Z"), 900_000)
    XCTAssertEqual(Instant.micros("1970-01-01T00:00:00.123456789Z"), 123_456)
    for bad in ["", "2026-12-23", "2026-13-01T00:00:00Z", "2026-12-23T14:02:11+01:00", "2026-12-23T24:02:11Z", "2026-12-23T14:02:11.Z"] {
      XCTAssertNil(Instant.micros(bad), bad)
    }
  }

  func testWhatAStrangerWroteIsOneLineThatReadsForward() {
    XCTAssertEqual(Words.line("  a\r\n\t\u{2028} b \u{0} "), "a b")
    XCTAssertEqual(Words.line("factura \u{202E}exe.pdf\u{2066}\u{200F}"), "factura exe.pdf")
    XCTAssertEqual(Words.line("👩‍👧 ñ"), "👩‍👧 ñ")
    XCTAssertEqual(Words.line(String(repeating: "x", count: 9000)).count, 241)
    XCTAssertLessThanOrEqual(Words.line(String(repeating: "👍", count: 200)).utf16.count, 241)
    XCTAssertEqual(Words.line(nil), "")
    XCTAssertEqual(Words.sender("Ana", "ana@example.com"), "Ana")
    XCTAssertEqual(Words.sender("banco@example.com", "mallory@example.net"), "mallory@example.net")
    XCTAssertEqual(Words.sender("ana@example.com", "Ana@example.com"), "ana@example.com")
    XCTAssertEqual(Words.sender("\u{202E}\u{200B}", "ana@example.com"), "ana@example.com")
    XCTAssertEqual(Words.sender(nil, nil), "")
  }

  // ---------------------------------------------------------------------------
  // whose it is
  // ---------------------------------------------------------------------------

  private func read(_ of: Subscription, _ json: [String: Any], isVisible: Bool = true) throws -> Verdict {
    try Incoming(subscriptions: all).read(payload(of.keys, json), isVisible: isVisible)
  }

  func testTheKeyThatOpensItSaysWhoseItIs() throws {
    let ana = try all.create("ana", [info])
    let other = AccountInfo(id: "a1", server: "https://mail.example.com", address: "luis@example.net", canWrite: true)
    let luis = try all.create("luis", [other])
    // Two servers may call their accounts the same.
    guard case .mail(let one, let account, _) = try read(luis, mailJson()) else { return XCTFail() }
    XCTAssertEqual([one.signIn, account.address], ["luis", "luis@example.net"])
    // And none speaks for an account that is not of its subscription.
    XCTAssertEqual(try read(ana, mailJson("a2")), .neutral)
    XCTAssertEqual(try read(ana, countJson("a2", "2026-12-23T14:00:00Z"), isVisible: false), .nothing("no such account"))
  }

  func testWhatNobodyCanOpenSaysThatSomethingArrivedAndNoMore() throws {
    let other = try all.create("other", [info])
    XCTAssertTrue(try all.erase(other.id))
    XCTAssertEqual(try read(other, mailJson()), .neutral)
    XCTAssertEqual(try read(other, mailJson(), isVisible: false), .nothing("not for us"))
    let incoming = Incoming(subscriptions: all)
    for odd: Any? in [nil, 7, ["v": 1], ["v": 1, "m": "%%%"], ["m": "AAAA"]] as [Any?] { XCTAssertEqual(try incoming.read(odd, isVisible: true), .neutral) }
    let ana = try all.create("ana", [info])
    var later = try payload(ana.keys, mailJson())
    later["v"] = 2
    XCTAssertEqual(try incoming.read(later, isVisible: true), .neutral)
  }

  func testOneOlderThanAllThatAreRememberedIsNotNew() {
    var seen = Seen()
    for seq in Int64(1)...200 { seen = seen.with(seq) }
    XCTAssertEqual(seen.seqs.count, 64)
    XCTAssertTrue(seen.has(136) && seen.has(200))
    XCTAssertFalse(seen.has(201))
    // Of the first 64 there is nothing before.
    XCTAssertFalse(Seen(seqs: [9, 7]).has(8))
  }

  func testASubscriptionIsTheSameAfterTheAppIsClosed() throws {
    let made = try all.create("ana", [info, AccountInfo(id: "a2", server: "s", address: "soporte@example.com", canWrite: false)])
    let before = try all.change(made.id) {
      $0.seen = $0.seen.with(7).with(Picture(account: "a1", count: 1, at: 99, live: nil))
      ($0.code, $0.isRevoked, $0.repeats, $0.unread) = ("c", true, 2, ["a1": 4])
    }
    XCTAssertEqual(try Subscriptions(shelf, seal).all(), [try XCTUnwrap(before)])
  }

  func testErasingTakesTheKeysAndSaysTheTruth() throws {
    let ana = try all.create("ana", [info])
    _ = try all.create("luis", [info])
    XCTAssertTrue(all.eraseOf("ana"))
    XCTAssertEqual(try all.all().map(\.signIn), ["luis"])
    XCTAssertNil(seal.keys[ana.id])
    XCTAssertNil(try all.change(ana.id) { $0.repeats = 1 })
    XCTAssertEqual(shelf.files.count, 1)
    _ = try seal.close("orphan", Data())
    try all.tidy()
    XCTAssertEqual(seal.keys.count, 1)
    seal.isLying = true
    XCTAssertFalse(all.eraseOf("luis"))
    shelf.isBroken = true
    XCTAssertFalse(all.eraseOf("luis"))
    for name in ["", "../mail", "a/b", "ñ", String(repeating: "a", count: 65)] { XCTAssertThrowsError(try all.one(name), name) }
  }

  func testTheNumberIsOfAllTheAccountsAndCountsNoneTwice() throws {
    let ana = try all.create("ana", [info])
    let luis = try all.create("luis", [info])
    try all.change(ana.id) { $0.unread = ["a1": 3, "a2": 1] }
    try all.change(luis.id) { $0.unread = ["a1": 5] }
    XCTAssertEqual(try all.unread(), 9)
    // Another one of the same sign-in, that takes its place.
    clock += 1
    let next = try all.create("ana", [info])
    try all.change(next.id) { $0.unread = ["a1": 2] }
    XCTAssertEqual(try all.unread(), 8)
  }

  // ---------------------------------------------------------------------------
  // what is done with it
  // ---------------------------------------------------------------------------

  private final class Did: Host {
    var all: [String] = []
    var broken: Set<String> = []
    private func does(_ what: String, _ about: String = "") throws {
      if broken.contains(what) { throw FakeFailure("The system does not answer") }
      all.append(about.isEmpty ? what : "\(what) \(about)")
    }
    func show(_ verdict: Verdict) throws {
      if case .mail(_, _, let mail) = verdict { return try does("show", mail.emails.first?.subject ?? "") }
      try does("show")
    }
    func neutral() throws { try does("neutral") }
    func later() throws { try does("later") }
  }
  private let did = Did()

  private func take(_ of: Subscription, _ json: [String: Any], isVisible: Bool = true, renewAt: Int64 = .max, isLeft: Bool = false) throws -> [String] {
    did.all = []
    Taking(subscriptions: all, host: did, clock: { self.clock }, isLeft: { isLeft }).take(try payload(of.keys, json), isVisible: isVisible, renewAt: renewAt)
    return did.all
  }

  func testItIsShownOnceAndSeen() throws {
    let ana = try all.create("ana", [info])
    XCTAssertEqual(try take(ana, mailJson(["Hola"])), ["show Hola"])
    XCTAssertEqual(try take(ana, mailJson(["Hola"])), [])
    XCTAssertEqual(try take(ana, mailJson(seq: 2, ["Otro"])), ["show Otro"])
    XCTAssertEqual(try take(ana, mailJson(seq: 3, ["X"]), renewAt: clock - 1), ["show X", "later"])
    XCTAssertEqual(try take(ana, mailJson(seq: 4, ["X"]), isLeft: true), ["show X", "later"])
    // One without room to write that it was seen is shown all the same.
    shelf.isFull = true
    XCTAssertEqual(try take(ana, mailJson(seq: 5, ["Y"])), ["show Y"])
  }

  func testWhatCouldNotBeShownSaysThatSomethingArrivedAndIsNotSeen() throws {
    let ana = try all.create("ana", [info])
    did.broken = ["show"]
    XCTAssertEqual(try take(ana, mailJson(["Hola"])), ["neutral"])
    XCTAssertEqual(try take(ana, countJson("a1", "2026-12-23T14:00:00Z"), isVisible: false), [])
    did.broken = []
    XCTAssertEqual(try take(ana, mailJson(["Hola"])), ["show Hola"])
    // Before anybody unlocks the phone its keys do not open anything.
    seal.isClosed = true
    XCTAssertEqual(try take(ana, mailJson(seq: 2, ["Hola"])), ["neutral"])
    seal.isClosed = false
    XCTAssertEqual(try take(ana, mailJson(seq: 2, ["Hola"])), ["show Hola"])
  }

  func testASessionThatMayBeOverIsAskedAboutAndDecidesNothing() throws {
    let ana = try all.create("ana", [info])
    did.broken = ["show"]
    XCTAssertEqual(try take(ana, ["@type": "MuuNotice", "kind": "session.revoked", "muu:seq": 9]), ["neutral", "later"])
    XCTAssertEqual(try all.one(ana.id)?.isRevoked, true)
    XCTAssertEqual(try all.all().count, 1)
  }

  func testTheProofIsKeptAndNotShown() throws {
    let ana = try all.create("ana", [info])
    XCTAssertEqual(try take(ana, ["@type": "PushVerification", "verificationCode": "c0de"]), [])
    XCTAssertEqual(try all.one(ana.id)?.code, "c0de")
    // Once the server took it, one that somebody kept is nothing: nobody asks the server again for it.
    try all.prove(ana.id)
    XCTAssertEqual(try take(ana, ["@type": "PushVerification", "verificationCode": "old"]), [])
    XCTAssertEqual(try read(ana, ["@type": "PushVerification", "verificationCode": "old"]), .nothing("proved already"))
    XCTAssertEqual([try all.one(ana.id)?.code, try all.one(ana.id).map { "\($0.isProved)" }], [nil, "true"])
  }

  func testAPictureFromBeforeTheLastOneChangesNothing() throws {
    let ana = try all.create("ana", [info])
    XCTAssertEqual(try take(ana, countJson("a1", "2026-12-23T14:09:40.120Z", live: ["M1"]), isVisible: false), ["show"])
    XCTAssertEqual(try all.one(ana.id)?.unread, ["a1": 1])
    for old in ["2026-12-23T14:09:40.120Z", "2026-12-23T14:09:40Z"] { XCTAssertEqual(try take(ana, countJson("a1", old), isVisible: false), []) }
    XCTAssertEqual(try take(ana, countJson("a1", "2026-12-23T14:09:40.121Z"), isVisible: false), ["show"])
    XCTAssertEqual(try take(ana, mailJson(seq: 1, ["Hola"], count: 7)), ["show Hola"])
    XCTAssertEqual(try all.one(ana.id)?.unread, ["a1": 7])
  }

  func testAServerThatCountsFromBeforeGetsAnotherSubscriptionAndNothingOfItIsShownUntilThen() throws {
    let ana = try all.create("ana", [info])
    for seq in 100...170 { _ = try take(ana, mailJson(seq: seq, ["n"])) }
    clock += day
    XCTAssertEqual(try take(ana, mailJson(seq: 169, ["new"])), [])
    XCTAssertEqual(try take(ana, mailJson(seq: 3, ["new"])), [])
    XCTAssertEqual(try take(ana, mailJson(seq: 4, ["new"])), ["neutral", "later"])
    XCTAssertEqual(try take(ana, mailJson(seq: 5), isVisible: false), ["later"])
    // One that is new says that it goes on counting.
    XCTAssertEqual(try take(ana, mailJson(seq: 171, ["new"])), ["show new"])
    XCTAssertEqual(try take(ana, mailJson(seq: 171)), [])
  }

  func testWhoeverRepeatsWhatWasSentGetsOneMoreSubscriptionADayAtMost() throws {
    let ana = try all.create("ana", [info])
    _ = try take(ana, mailJson())
    for _ in 0..<50 { XCTAssertEqual(try take(ana, mailJson()), []) }
    clock += day - 1
    XCTAssertEqual(try take(ana, mailJson()), [])
    clock += 1
    XCTAssertEqual(try take(ana, mailJson()), ["neutral", "later"])
  }

  // ---------------------------------------------------------------------------
  // the box of what was done
  // ---------------------------------------------------------------------------

  func testAnActWaitsUntilSomebodySaysThatItIsDone() throws {
    let box = MemoryShelf()
    let acts = Acts(box, seal)
    func act(_ id: String, _ signIn: String = "ana", at: Int64 = 1, text: String? = nil) -> Act {
      Act(id: id, verb: text == nil ? "archive" : "reply", signIn: signIn, account: "a1", emails: [MailItem(id: "M1", threadId: "T1", mailboxIds: ["b1"])], text: text, at: at)
    }
    XCTAssertTrue(try acts.add(act("x", at: 3, text: "Voy\n¡ya!")))
    XCTAssertFalse(try acts.add(act("x", at: 4)), "a second tap is not a second act")
    XCTAssertTrue(try acts.add(act("b", "luis")))
    let (first, second) = (NSObject(), NSObject())
    // Also in another process.
    let again = Acts(box, seal)
    XCTAssertEqual(try again.take(first).map(\.id), ["b", "x"])
    XCTAssertEqual(try again.take(first).last, act("x", at: 3, text: "Voy\n¡ya!"))
    XCTAssertEqual(try again.take(second), [])
    again.leave(first)
    XCTAssertEqual(try again.take(second).count, 2)
    XCTAssertTrue(again.eraseOf("ana"))
    XCTAssertEqual(try again.take(second).map(\.id), ["b"])
    try again.done("b")
    XCTAssertTrue(again.isEmpty)
    XCTAssertThrowsError(try again.done("../subscriptions/s0"))
    box.isBroken = true
    XCTAssertFalse(again.isEmpty)
    XCTAssertFalse(again.eraseOf("luis"))
  }
}

private func mailJson(_ subjects: [String]) -> [String: Any] { mailJson("a1", seq: 1, subjects) }
