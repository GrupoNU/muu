import XCTest

private let server = "https://mail.example.com"
private let ana = "ana@example.com"

/// modules/muu-store/jvm-test/StoreFoldersTest.kt, for the Swift half: what erases the mail of a phone,
/// and what sets aside what somebody was writing, on a disk that stops at every step.
final class StoreFoldersTests: XCTestCase {
  /// A store with an account that has a copy, and something somebody was writing.
  private func phoneWithWriting(_ seed: Int = 1) throws -> FakePhone {
    let phone = FakePhone(seed)
    try phone.folders.create("one", server, ana)
    _ = try phone.folders.account("one", "a1", ana)
    for (path, text) in [
      ("own.db", "Dear Luis"), ("own.db-wal", "and more"), ("outgoing/d1/photo.jpg", "a photo"), ("mail.db", "the copy"),
      ("mail.db-wal", "of the copy"), ("files/x", "an attachment"),
    ] { phone.disk.plant("one/a1/\(path)", text) }
    return phone
  }

  private func isOpen(_ found: OpenedFolder) -> Bool { found.keys != nil }

  func testAStoreOpensWithTheKeysItWasMadeWithAlsoAfterStartingAgain() throws {
    let phone = try phoneWithWriting()
    let before = try phone.keysOf("one").account("a1")
    phone.restart(.power)
    let keys = try phone.keysOf("one")
    XCTAssertEqual([keys.server, keys.address], [server, ana])
    XCTAssertEqual(keys.account("a1"), before)
    XCTAssertNotEqual(before?.own, before?.mail)
    XCTAssertEqual(try phone.folders.account("one", "a1", ana), before)
  }

  func testOneDamagedCopyOfTheKeysCostsNothingAndIsMadeAgain() throws {
    for (file, other) in [("keys", "keys.2"), ("keys.2", "keys")] {
      let phone = try phoneWithWriting()
      _ = try phone.folders.account("one", "a2", "help@example.com")
      for file in [file, other] {
        phone.disk.plant("one/\(file)", "????")
        XCTAssertEqual(try phone.keysOf("one").accounts.map(\.id), ["a1", "a2"])
      }
    }
  }

  func testTheSecondCopyNeverStaysBehindTheFirst() throws {
    let phone = try phoneWithWriting()
    let old = try XCTUnwrap(phone.disk.read("one/keys.2"))
    _ = try phone.folders.account("one", "a2", ana)
    try phone.disk.write("one/keys.2", old)
    _ = try phone.keysOf("one")
    phone.disk.plant("one/keys", "????")
    XCTAssertEqual(try phone.keysOf("one").accounts.map(\.id), ["a1", "a2"])
  }

  // MARK: A Keychain that has a bad day

  func testAFailureNobodyUnderstandsMovesNothing() throws {
    let phone = try phoneWithWriting()
    let before = phone.disk.files()
    phone.hardware.trouble = { _ in FakeFailure("busy") }
    XCTAssertThrowsError(try phone.folders.open("one"))
    XCTAssertEqual(phone.disk.files(), before)
    phone.hardware.trouble = { _ in nil }
    XCTAssertTrue(isOpen(try phone.folders.open("one")))
  }

  func testAKeyIsLostOnlyAtTheSecondLook() throws {
    let phone = try phoneWithWriting()
    phone.hardware.trouble = { $0 == 0 ? KeyFailure.missing : nil }
    XCTAssertTrue(isOpen(try phone.folders.open("one")))
    phone.hardware.trouble = { _ in KeyFailure.missing }
    XCTAssertEqual(try phone.folders.open("one"), .lost)
  }

  func testAKeyThatComesBackFindsTheWritingWhereItWasPut() throws {
    let phone = try phoneWithWriting()
    let own = try phone.keysOf("one").account("a1")
    let key = phone.hardware.keys.removeValue(forKey: "one")
    XCTAssertEqual(try phone.folders.open("one"), .lost)
    let aside = try XCTUnwrap(phone.folders.setAside("one", "keyLost"))
    XCTAssertEqual(try phone.folders.openAside(aside), .lost)
    phone.restart(.power)
    phone.hardware.keys["one"] = key
    XCTAssertEqual(try phone.folders.openAside(aside).keys?.account("a1"), own)
    XCTAssertEqual(phone.writing("Dear Luis"), ".aside/\(aside)/a1/own.db")
  }

  func testNoNewKeyIsMadeForAnAccountThatHasWritingAndLostItsOwn() throws {
    let phone = try phoneWithWriting()
    phone.disk.plant("one/a9/own.db", "of an account the keys do not know")
    XCTAssertThrowsError(try phone.folders.account("one", "a9", ana))
  }

  func testKeysOfANewerAppAreNotLostKeys() throws {
    let phone = try phoneWithWriting()
    for file in ["keys", "keys.2"] { try phone.disk.write("one/\(file)", phone.hardware.seal("one", Data([9, 9]), "one")) }
    XCTAssertThrowsError(try phone.folders.open("one"))
  }

  // MARK: Setting aside

  func testSettingAStoreAsideKeepsTheWritingAndItsFilesAndNotTheCopy() throws {
    let phone = try phoneWithWriting()
    phone.now = 77
    let aside = try XCTUnwrap(phone.folders.setAside("one", "noRecord"))
    let left = Set(phone.disk.files().keys.filter { $0.contains("/a1/") })
    XCTAssertEqual(left, Set(["own.db", "own.db-wal", "outgoing/d1/photo.jpg"].map { ".aside/\(aside)/a1/\($0)" }))
    XCTAssertEqual(try phone.folders.stores(), [])
    let about = try phone.folders.asides()
    XCTAssertEqual(about.map(\.name), [aside])
    XCTAssertEqual(about.map(\.store), ["one"])
    XCTAssertEqual(about.map(\.reason), ["noRecord"])
    XCTAssertEqual(about.map(\.since), [77])
    XCTAssertNotNil(phone.hardware.keys["one"])
    try phone.folders.note(aside, shown: 80, days: 2, lastDay: 3, overdue: 4)
    let noted = try XCTUnwrap(phone.folders.asides().first)
    XCTAssertEqual([noted.since, noted.shown, noted.days, noted.lastDay, noted.overdue], [77, 80, 2, 3, 4])
    XCTAssertEqual(noted.store, "one")
  }

  func testSettingAnAccountAsideLeavesTheOthersAsTheyWere() throws {
    let phone = try phoneWithWriting()
    _ = try phone.folders.account("one", "A2", "help@example.com")
    let other = "one/\(StoreFolders.folderOf("A2"))"
    XCTAssertNotEqual(StoreFolders.folderOf("A2").lowercased(), StoreFolders.folderOf("a2"))
    phone.disk.plant("\(other)/own.db", "of the other")
    phone.disk.plant("\(other)/mail.db", "copy of the other")
    let before = phone.disk.files().filter { $0.key.hasPrefix(other) }
    let aside = try XCTUnwrap(phone.folders.setAsideAccount("one", "a1", "notListed"))
    XCTAssertEqual(phone.disk.files().filter { $0.key.hasPrefix(other) }, before)
    XCTAssertEqual(phone.writing("Dear Luis"), ".aside/\(aside)/a1/own.db")
    XCTAssertNil(phone.writing("the copy"))
    XCTAssertEqual(try phone.folders.openAside(aside).keys?.accounts.map(\.id), ["a1"])
    XCTAssertEqual(try phone.keysOf("one").accounts.map(\.id), ["A2"])
  }

  func testAnAccountThatComesBackHasOtherKeysAndWhatWasSetAsideHasItsOwn() throws {
    let phone = try phoneWithWriting()
    let before = try phone.keysOf("one").account("a1")?.own
    let aside = try XCTUnwrap(phone.folders.setAsideAccount("one", "a1", "notListed"))
    XCTAssertNil(try phone.keysOf("one").account("a1"))
    XCTAssertNotEqual(try phone.folders.account("one", "a1", "other@example.com").own, before)
    XCTAssertEqual(try phone.folders.openAside(aside).keys?.account("a1")?.own, before)
  }

  func testTheKeysOfAnAccountAreNotGivenForAnotherAddress() throws {
    let phone = try phoneWithWriting()
    _ = try phone.folders.account("one", "a1", ana.uppercased())
    XCTAssertThrowsError(try phone.folders.account("one", "a1", "help@example.com"))
    _ = try phone.folders.setAsideAccount("one", "a1", "otherAddress")
    XCTAssertNoThrow(try phone.folders.account("one", "a1", "help@example.com"))
  }

  func testWhatCannotBeReadIsNotTakenForEmpty() throws {
    for path in ["one", "one/a1", "one/a1/outgoing"] {
      let phone = try phoneWithWriting()
      try phone.disk.delete("one/a1/own.db")
      try phone.disk.delete("one/a1/own.db-wal")
      phone.disk.unreadable = [path]
      XCTAssertThrowsError(try phone.folders.setAside("one", "noRecord"))
      phone.disk.unreadable = []
      XCTAssertNotNil(phone.writing("a photo"), path)
      XCTAssertNotNil(phone.hardware.keys["one"])
    }
  }

  func testAFileNobodyKnowsCountsAsWriting() throws {
    let phone = FakePhone()
    try phone.folders.create("one", server, ana)
    _ = try phone.folders.account("one", "a1", ana)
    phone.disk.plant("one/a1/own.db.damaged", "perhaps a letter")
    XCTAssertNotNil(try phone.folders.setAside("one", "noRecord"))
    XCTAssertNotNil(phone.writing("perhaps a letter"))
  }

  func testAnAccountIsWrittenWhenItHasMoreThanItsCopy() throws {
    let phone = try phoneWithWriting()
    XCTAssertTrue(try phone.folders.isWritten("one", "a1"))
    try phone.folders.create("two", server, "eva@example.com")
    _ = try phone.folders.account("two", "a1", "eva@example.com")
    try phone.disk.write("two/a1/mail.db", Data([1]))
    XCTAssertFalse(try phone.folders.isWritten("two", "a1"))
    XCTAssertFalse(try phone.folders.isWritten("two", "nobody"))
  }

  func testAStoreWithNothingOfAnybodyLeavesNothingBehind() throws {
    let phone = FakePhone()
    try phone.folders.create("one", server, ana)
    _ = try phone.folders.account("one", "a1", ana)
    phone.disk.plant("one/a1/mail.db", "the copy")
    XCTAssertNil(try phone.folders.setAside("one", "noRecord"))
    XCTAssertEqual(phone.disk.files(), [:])
    XCTAssertEqual(phone.hardware.keys, [:])
  }

  // MARK: Orders

  func testAnOrderReachesEverythingOfThatServerAndAddressWhateverItsName() throws {
    let phone = try phoneWithWriting()
    let lost = try XCTUnwrap(phone.folders.setAside("one", "keyLost"))
    try phone.folders.create("two", server, ana)
    try phone.folders.create("three", server, "luis@example.com")
    try phone.folders.create("four", "https://mail.other.example", ana)
    try phone.folders.create("five", server, ana)
    try phone.folders.create("six", server.uppercased(), ana.uppercased())
    for name in ["three", "four"] {
      _ = try phone.folders.account(name, "a1", ana)
      phone.disk.plant("\(name)/a1/own.db", "of \(name)")
      _ = try phone.folders.setAside(name, "noRecord")
    }
    let targets = try phone.folders.targets("two", server, ana, ["five"])
    XCTAssertEqual(Set(targets.stores), ["two", "six"])
    XCTAssertEqual(targets.asides, [lost])
    XCTAssertTrue(try phone.folders.carryOut(targets))
    XCTAssertNil(phone.writing("Dear Luis"))
    XCTAssertNotNil(phone.writing("of three"))
    XCTAssertNotNil(phone.writing("of four"))
    XCTAssertEqual(Set(phone.hardware.keys.keys), ["three", "four", "five"])
  }

  func testErasingOneThingSetAsideDoesNotTakeTheKeyOfTheStoreThatGoesOn() throws {
    let phone = try phoneWithWriting()
    let aside = try XCTUnwrap(phone.folders.setAsideAccount("one", "a1", "notListed"))
    XCTAssertTrue(try phone.folders.carryOut(EraseTargets(asides: [aside])))
    XCTAssertNil(phone.writing("Dear Luis"))
    XCTAssertTrue(isOpen(try phone.folders.open("one")))
  }

  func testNorTheKeyOfSomethingElseThatCannotBeReadRightNow() throws {
    let phone = try phoneWithWriting()
    _ = try phone.folders.account("one", "a2", ana)
    phone.disk.plant("one/a2/own.db", "another letter")
    let first = try XCTUnwrap(phone.folders.setAsideAccount("one", "a1", "notListed"))
    let second = try XCTUnwrap(phone.folders.setAside("one", "noRecord"))
    phone.disk.unreadable = [".aside/\(second)/about"]
    _ = try phone.folders.carryOut(EraseTargets(asides: [first]))
    phone.disk.unreadable = []
    XCTAssertTrue(isOpen(try phone.folders.openAside(second)))
  }

  func testWhatAnOrderErasesIsNotOpenedNorSetAsideMeanwhile() throws {
    let phone = try phoneWithWriting()
    _ = try phone.folders.order("wipe", phone.folders.targets("one", server, ana, []))
    XCTAssertEqual(try phone.folders.open("one"), .erasing)
    XCTAssertNil(try phone.folders.setAside("one", "noRecord"))
    XCTAssertNil(try phone.folders.setAsideAccount("one", "a1", "notListed"))
  }

  func testAnOrderStaysUntilNothingIsLeft() throws {
    let phone = try phoneWithWriting()
    let targets = try phone.folders.targets("one", server, ana, [])
    let id = try phone.folders.order("removed", targets)
    XCTAssertEqual(try phone.folders.orders().map(\.reason), ["removed"])
    phone.disk.stuck = ["one/a1/own.db"]
    XCTAssertFalse(try phone.folders.carryOut(targets))
    XCTAssertFalse(try phone.folders.finish(id))
    XCTAssertEqual(try phone.folders.orders().count, 1)
    XCTAssertEqual(phone.hardware.keys, [:], "nothing opens what is left")
    phone.disk.stuck = []
    XCTAssertTrue(try phone.folders.finish(id))
    XCTAssertEqual(phone.disk.files(), [:])
    XCTAssertEqual(try phone.folders.orders().count, 0)
  }

  func testAnOrderThatCouldNotLookForTheRestFindsItLaterAndNotWhatCameAfter() throws {
    let phone = try phoneWithWriting()
    _ = try phone.folders.setAside("one", "keyLost")
    phone.now += 1
    phone.disk.unreadable = [".aside"]
    let id = try phone.folders.order("wipe", EraseTargets(), server: server, address: ana)
    XCTAssertFalse(phone.disk.files().values.contains { $0.contains("address=\(ana)") })
    XCTAssertFalse(try phone.folders.carryOutAll())
    XCTAssertFalse(try phone.folders.finish(id))
    phone.restart(.power)
    XCTAssertEqual(try phone.folders.orders().count, 1)

    // Somebody signed in to the same address meanwhile, and wrote.
    phone.now += 1
    phone.disk.unreadable = []
    try phone.folders.create("two", server, ana)
    _ = try phone.folders.account("two", "a1", ana)
    phone.disk.plant("two/a1/own.db", "Dear Eva")
    _ = try phone.folders.setAside("two", "noRecord")
    XCTAssertTrue(try phone.folders.carryOutAll())
    XCTAssertNil(phone.writing("Dear Luis"))
    XCTAssertNotNil(phone.writing("Dear Eva"))
    XCTAssertTrue(try phone.folders.finish(id))
    XCTAssertEqual(try phone.folders.orders().count, 0)
  }

  func testAnOrderWithSomethingThatIsNotANameErasesNothingAtAll() throws {
    for bad in ["", ".", "..", "../one", "one/a1", "/", ".aside", ".erase", "one\nstore=two", "one\u{0}", "ñ", String(repeating: "x", count: 65)] {
      for targets in [EraseTargets(stores: ["one", bad]), EraseTargets(asides: [bad])] {
        let phone = try phoneWithWriting()
        try phone.folders.create("two", server, "luis@example.com")
        let (before, keys) = (phone.disk.files(), phone.hardware.keys)
        XCTAssertThrowsError(try phone.folders.carryOut(targets), bad)
        XCTAssertThrowsError(try phone.folders.order("wipe", targets), bad)
        XCTAssertEqual(phone.disk.files(), before, bad)
        XCTAssertEqual(phone.hardware.keys, keys, bad)
      }
    }
  }

  func testTidyingKeysTakesNoneWhenItCannotKnowWhichOnesAreNeeded() throws {
    let gone = try phoneWithWriting()
    try gone.disk.delete("one")
    gone.disk.bare = true
    try gone.folders.forgetUnusedKeys()
    XCTAssertNotNil(gone.hardware.keys["one"])

    let phone = try phoneWithWriting()
    let aside = try XCTUnwrap(phone.folders.setAside("one", "noRecord"))
    phone.disk.plant(".aside/\(aside)/about", "")
    try phone.folders.forgetUnusedKeys()
    XCTAssertNotNil(phone.hardware.keys["one"])
  }

  func testAStoreIsNotMadeOverAKeyThatIsThere() throws {
    let phone = try phoneWithWriting()
    let key = phone.hardware.keys["one"]
    _ = try phone.folders.setAside("one", "noRecord")
    XCTAssertThrowsError(try phone.folders.create("one", server, "luis@example.com"))
    XCTAssertEqual(phone.hardware.keys["one"], key)
    XCTAssertEqual(try phone.folders.stores(), [])
  }

  func testItIsNotSaidToBeErasedWhileTheKeychainDoesNotSayWhatItHas() throws {
    let phone = try phoneWithWriting()
    let targets = try phone.folders.targets("one", server, ana, [])
    phone.hardware.silent = true
    XCTAssertFalse(try phone.folders.carryOut(targets))
    phone.hardware.silent = false
    XCTAssertTrue(try phone.folders.carryOut(targets))
  }

  func testAnAccountIsNotSetAsideWhileNobodyKnowsIfItsKeysOpen() throws {
    let phone = try phoneWithWriting()
    let before = phone.disk.files()
    // Nor when they do not.
    for error in [FakeFailure("busy"), KeyFailure.missing] as [Error] {
      phone.hardware.trouble = { _ in error }
      XCTAssertThrowsError(try phone.folders.setAsideAccount("one", "a1", "notListed"))
      XCTAssertEqual(phone.disk.files(), before)
    }
  }

  // MARK: The phone stops after each step

  /// Runs `work` once for each step it has and each way of stopping, and looks after starting again.
  private func everyCut(
    _ prepare: (Int) throws -> FakePhone, _ work: (FakePhone) throws -> Void, _ look: (FakePhone, String) throws -> Void
  ) throws {
    let whole = try prepare(1)
    let from = whole.disk.steps
    try work(whole)
    let steps = whole.disk.steps - from
    XCTAssertGreaterThan(steps, 0, "nothing was done")
    for cut in Cut.allCases {
      for step in 1...steps {
        for seed in 1...(cut == .powerSome ? 40 : 1) {
          let phone = try prepare(seed)
          phone.disk.stopAfter = phone.disk.steps + step
          do { try work(phone) } catch is Stopped {}
          phone.restart(cut)
          try look(phone, "\(cut) after step \(step) of \(steps), seed \(seed): \(phone.disk.files().keys.sorted())")
        }
      }
    }
  }

  private func isWhole(_ phone: FakePhone, _ place: String) {
    for text in ["Dear Luis", "and more", "a photo"] { XCTAssertNotNil(phone.writing(text), "\(text), \(place)") }
  }

  func testWhereverItStopsWhileSettingAStoreAsideTheWritingIsThereAndOpens() throws {
    try everyCut(phoneWithWriting, { _ = try $0.folders.setAside("one", "noRecord") }) { phone, place in
      // What the next start does: again, if it is still in its place.
      if try phone.folders.stores().contains("one") { _ = try phone.folders.setAside("one", "noRecord") }
      try phone.folders.forgetUnusedKeys()
      let asides = try phone.folders.asides()
      XCTAssertEqual(asides.count, 1, place)
      isWhole(phone, place)
      XCTAssertTrue(try asides.allSatisfy { isOpen(try phone.folders.openAside($0.name)) }, place)
    }
  }

  func testWhereverItStopsWhileSettingAnAccountAsideTheWritingIsThereAndOpens() throws {
    try everyCut(phoneWithWriting, { _ = try $0.folders.setAsideAccount("one", "a1", "notListed") }) { phone, place in
      _ = try phone.folders.asides()
      _ = try phone.folders.setAsideAccount("one", "a1", "notListed")
      try phone.folders.forgetUnusedKeys()
      isWhole(phone, place)
      let asides = try phone.folders.asides()
      XCTAssertFalse(asides.isEmpty, place)
      XCTAssertTrue(try asides.allSatisfy { isOpen(try phone.folders.openAside($0.name)) }, place)
      XCTAssertNil(try phone.keysOf("one").account("a1"), place)
    }
  }

  func testOnceAnOrderIsWrittenItEndsWhereverItStops() throws {
    let ordered = { (seed: Int) throws -> FakePhone in
      let phone = try self.phoneWithWriting(seed)
      _ = try phone.folders.order("removed", phone.folders.targets("one", server, ana, []))
      return phone
    }
    try everyCut(ordered, { try $0.folders.carryOutAll() }) { phone, place in
      // The next process, before anything else.
      XCTAssertTrue(try phone.folders.carryOutAll(), place)
      XCTAssertEqual(try phone.folders.open("one"), .erasing, place)
      XCTAssertEqual(phone.hardware.keys, [:], place)
      XCTAssertEqual(phone.disk.files().count, 1, place)
      XCTAssertTrue(try phone.folders.finish(XCTUnwrap(phone.folders.orders().first).id), place)
      XCTAssertEqual(phone.disk.files(), [:], place)
    }
  }

  func testFromTheFirstThingThatGoesNothingOpensAnyMore() throws {
    try everyCut(phoneWithWriting, { _ = try $0.folders.carryOut($0.folders.targets("one", server, ana, [])) }) { phone, place in
      XCTAssertEqual(phone.hardware.keys, [:], place)
    }
  }

  func testAnOrderThatDidNotGetToBeWrittenErasedNothing() throws {
    let work = { (phone: FakePhone) throws in
      let targets = try phone.folders.targets("one", server, ana, [])
      _ = try phone.folders.order("removed", targets)
      _ = try phone.folders.carryOut(targets)
    }
    try everyCut(phoneWithWriting, work) { phone, place in
      if try phone.folders.orders().isEmpty {
        XCTAssertTrue(isOpen(try phone.folders.open("one")), place)
        XCTAssertNotNil(phone.writing("Dear Luis"), place)
      } else {
        // A key that is gone is always explained by an order.
        XCTAssertEqual(try phone.folders.open("one"), .erasing, place)
      }
    }
  }

  func testWhereverItStopsWhileAddingAnAccountNoKeyThatWasHandedOutIsLost() throws {
    try everyCut(phoneWithWriting, { _ = try $0.folders.account("one", "a2", ana) }) { phone, place in
      XCTAssertNotNil(try phone.keysOf("one").account("a1"), place)
      _ = try phone.folders.account("one", "a2", ana)
      for file in ["keys", "keys.2"] {
        phone.disk.plant("one/\(file)", "????")
        XCTAssertEqual(try phone.keysOf("one").accounts.map(\.id), ["a1", "a2"], place)
      }
    }
  }

  func testWhereverItStopsWhileMakingAStoreTheNextStartMakesAnother() throws {
    try everyCut({ FakePhone($0) }, { try $0.folders.create("one", server, ana) }) { phone, place in
      if try !isOpen(phone.folders.open("one")) { XCTAssertNil(try phone.folders.setAside("one", "keyLost"), place) }
      try phone.folders.forgetUnusedKeys()
      try phone.folders.create("two", server, ana)
      XCTAssertTrue(isOpen(try phone.folders.open("two")), place)
      XCTAssertEqual(Set(phone.hardware.keys.keys), Set(try phone.folders.stores()), place)
    }
  }

  // MARK: A full disk

  func testTheReserveIsOfAnAccountThatIsThereAndIsNobodysWriting() throws {
    let phone = FakePhone()
    try phone.folders.create("one", server, ana)
    try phone.folders.keepReserve("one", "a1")
    XCTAssertFalse(phone.disk.exists("one/a1"), "it brings no account back")
    _ = try phone.folders.account("one", "a1", ana)
    try phone.folders.keepReserve("one", "a1")
    XCTAssertEqual(try phone.disk.read("one/a1/reserve")?.count, StoreFolders.reserveSize)
    XCTAssertFalse(try phone.folders.isWritten("one", "a1"))
    let steps = phone.disk.steps
    try phone.folders.keepReserve("one", "a1")
    XCTAssertEqual(phone.disk.steps, steps, "once")
    XCTAssertNil(try phone.folders.setAside("one", "noRecord"))
    XCTAssertFalse(phone.disk.exists("one"))
  }

  func testMakingRoomTakesWhatCanBeDownloadedAgainAndTheReserveOfWhoNeedsIt() throws {
    let phone = try phoneWithWriting()
    _ = try phone.folders.account("one", "a2", "help@example.com")
    phone.disk.plant("one/a2/files/y", "another attachment")
    try phone.folders.keepReserve("one", "a1")
    try phone.folders.keepReserve("one", "a2")
    let before = phone.disk.files().filter { !$0.key.contains("/files/") && $0.key != "one/a1/reserve" }
    XCTAssertTrue(try phone.folders.makeRoom("one", "a1"))
    XCTAssertEqual(phone.disk.files(), before)
    XCTAssertFalse(try phone.folders.makeRoom("one", "a1"), "there is nothing more to give")
    // For the copy alone: a reserve is for what somebody writes.
    _ = try phone.folders.makeRoom(nil, nil)
    XCTAssertTrue(phone.disk.exists("one/a2/reserve"))
  }

  func testMakingRoomGoesOnPastWhatCannotBeDeletedNorListed() throws {
    let phone = try phoneWithWriting()
    try phone.folders.keepReserve("one", "a1")
    phone.disk.stuck = ["one/a1/files"]
    XCTAssertTrue(try phone.folders.makeRoom("one", "a1"))
    XCTAssertFalse(phone.disk.exists("one/a1/reserve"))
    try phone.folders.keepReserve("one", "a1")
    phone.disk.unreadable = [""]
    XCTAssertTrue(try phone.folders.makeRoom("one", "a1"))
    XCTAssertNotNil(phone.writing("Dear Luis"))
  }
}
