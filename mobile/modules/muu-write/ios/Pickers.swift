import MuuDevice
import PhotosUI
import UIKit
import UniformTypeIdentifiers

struct Picked {
  let uri: String
  let name: String
  let type: String
  let size: Int64
}

/// The system's own ways to choose a file, a picture or a moment. The two that choose run apart from
/// the app, and give it what the person chose and nothing else: neither needs a permission. The
/// camera does, on iOS, and is asked for the first time somebody opens it.
///
/// What was chosen is first in a folder of ours that goes, and JavaScript only has a name for it: it
/// cannot ask for any other file.
final class Pickers: NSObject, PHPickerViewControllerDelegate, UIDocumentPickerDelegate, UIImagePickerControllerDelegate,
  UINavigationControllerDelegate, UIAdaptivePresentationControllerDelegate
{
  private let files: WritingFiles
  private let queue = DispatchQueue(label: "muu.picked", qos: .userInitiated)
  static let folder = FileManager.default.temporaryDirectory.appendingPathComponent("picked", isDirectory: true)
  private let lock = NSLock()
  private var chosen: [String: URL] = [:]

  private var choosing: ((Result<[Picked], WritingFailure>) -> Void)?
  private var photographing: (path: String, done: (Result<Bool, WritingFailure>) -> Void)?

  init(_ files: WritingFiles) {
    self.files = files
    super.init()
  }

  /// What was chosen before and did not go into a message.
  private func forgetChosen() {
    lock.withLock { chosen = [:] }
    try? FileManager.default.removeItem(at: Self.folder)
  }

  // MARK: Photos and files

  func pickPhotos(_ done: @escaping (Result<[Picked], WritingFailure>) -> Void) {
    var settings = PHPickerConfiguration()
    settings.selectionLimit = 0
    settings.filter = .any(of: [.images, .videos])
    // As it is on the phone: another copy of it would lose quality, and time.
    settings.preferredAssetRepresentationMode = .current
    let picker = PHPickerViewController(configuration: settings)
    picker.delegate = self
    choose(picker, done)
  }

  func pickFiles(_ done: @escaping (Result<[Picked], WritingFailure>) -> Void) {
    let picker = UIDocumentPickerViewController(forOpeningContentTypes: [.data], asCopy: true)
    picker.allowsMultipleSelection = true
    picker.delegate = self
    choose(picker, done)
  }

  private func choose(_ picker: UIViewController, _ done: @escaping (Result<[Picked], WritingFailure>) -> Void) {
    // The answer to one that is no longer awaited never comes.
    choosing?(.failure(.busy))
    choosing = done
    queue.async { [weak self] in self?.forgetChosen() }
    picker.presentationController?.delegate = self
    TopScreen.present(picker) { [weak self] shown in if !shown { self?.answer(.failure(.noApp)) } }
  }

  private func answer(_ result: Result<[Picked], WritingFailure>) {
    let done = choosing
    choosing = nil
    done?(result)
  }

  func picker(_ picker: PHPickerViewController, didFinishPicking results: [PHPickerResult]) {
    picker.dismiss(animated: true)
    // Nobody waits for it any more, or it was dismissed and says so a second time.
    guard choosing != nil else { return }
    if results.isEmpty { return answer(.success([])) }
    var all = [Picked?](repeating: nil, count: results.count)
    let group = DispatchGroup()
    for (index, result) in results.enumerated() {
      let source = result.itemProvider
      guard let kind = source.registeredTypeIdentifiers.first(where: { UTType($0)?.conforms(to: .audiovisualContent) == true || UTType($0)?.conforms(to: .image) == true })
      else { continue }
      group.enter()
      // It is there only while this runs.
      source.loadFileRepresentation(forTypeIdentifier: kind) { [self] file, _ in
        let picked = file.flatMap { take($0, named: $0.lastPathComponent) }
        queue.async {
          all[index] = picked
          group.leave()
        }
      }
    }
    group.notify(queue: queue) { [weak self] in
      let there = all.compactMap { $0 }
      DispatchQueue.main.async { self?.answer(there.isEmpty ? .failure(WritingFailure("None could be read")) : .success(there)) }
    }
  }

  func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
    queue.async { [self] in
      let all = urls.compactMap { url -> Picked? in
        defer { try? FileManager.default.removeItem(at: url) }
        return take(url, named: url.lastPathComponent)
      }
      DispatchQueue.main.async { self.answer(all.isEmpty && !urls.isEmpty ? .failure(WritingFailure("None could be read")) : .success(all)) }
    }
  }

  func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) { answer(.success([])) }

  /// Pulled down instead of closed.
  func presentationControllerDidDismiss(_ presentation: UIPresentationController) { answer(.success([])) }

  private func take(_ file: URL, named name: String) -> Picked? {
    let id = UUID().uuidString
    let place = Self.folder.appendingPathComponent(id)
    do {
      try FileManager.default.createDirectory(at: Self.folder, withIntermediateDirectories: true)
      try FileManager.default.copyItem(at: file, to: place)
      let about = try place.resourceValues(forKeys: [.fileSizeKey, .isRegularFileKey])
      guard about.isRegularFile == true else { throw WritingFailure.noFile }
      lock.withLock { chosen[id] = place }
      let type = UTType(filenameExtension: (name as NSString).pathExtension)?.preferredMIMEType ?? "application/octet-stream"
      return Picked(uri: "picked:\(id)", name: name, type: type, size: Int64(about.fileSize ?? -1))
    } catch {
      try? FileManager.default.removeItem(at: place)
      return nil
    }
  }

  /// Once for each: the copy goes, whether it was taken or not.
  func copyIn(_ uri: String, _ path: String, _ most: Double) throws -> Int64 {
    guard uri.hasPrefix("picked:"), let file = lock.withLock({ chosen.removeValue(forKey: String(uri.dropFirst(7))) }) else {
      throw WritingFailure("Not a file that somebody chose")
    }
    defer { try? FileManager.default.removeItem(at: file) }
    return try files.copyIn(file, path, most: most)
  }

  // MARK: The camera

  func takePhoto(_ path: String, _ done: @escaping (Result<Bool, WritingFailure>) -> Void) {
    guard UIImagePickerController.isSourceTypeAvailable(.camera) else { return done(.failure(.noApp)) }
    photographing?.done(.failure(.busy))
    photographing = (path, done)
    let camera = UIImagePickerController()
    camera.sourceType = .camera
    camera.delegate = self
    TopScreen.present(camera) { [weak self] shown in if !shown { self?.photographed(.failure(.noApp)) } }
  }

  private func photographed(_ result: Result<Bool, WritingFailure>) {
    let done = photographing?.done
    photographing = nil
    done?(result)
  }

  func imagePickerControllerDidCancel(_ picker: UIImagePickerController) {
    picker.dismiss(animated: true)
    photographed(.success(false))
  }

  /// Only the picture: iOS gives apart what it knows of it, and that stays here.
  func imagePickerController(_ picker: UIImagePickerController, didFinishPickingMediaWithInfo info: [UIImagePickerController.InfoKey: Any]) {
    picker.dismiss(animated: true)
    guard let path = photographing?.path, let photo = info[.originalImage] as? UIImage else { return photographed(.success(false)) }
    queue.async { [self] in
      let result = Result { () -> Bool in
        guard let bytes = photo.jpegData(compressionQuality: 0.9) else { return false }
        try PrivateFolder.write(files.makeRoom(path), bytes)
        return true
      }.mapError { _ in WritingFailure("The photo could not be stored") }
      DispatchQueue.main.async { self.photographed(result) }
    }
  }
}

/// A day and an hour, in the system's own calendar.
final class MomentPicker: UIViewController, UIAdaptivePresentationControllerDelegate {
  private let clock = UIDatePicker()
  private var done: ((Date?) -> Void)?

  static func pick(_ start: Date, _ done: @escaping (Date?) -> Void) {
    let picker = MomentPicker()
    picker.done = done
    picker.clock.minimumDate = Date()
    picker.clock.date = start
    let screen = UINavigationController(rootViewController: picker)
    screen.modalPresentationStyle = .formSheet
    screen.presentationController?.delegate = picker
    TopScreen.present(screen) { if !$0 { picker.end(nil) } }
  }

  override func viewDidLoad() {
    super.viewDidLoad()
    view.backgroundColor = .systemBackground
    navigationItem.leftBarButtonItem = UIBarButtonItem(systemItem: .cancel, primaryAction: UIAction { [weak self] _ in self?.close(nil) })
    navigationItem.rightBarButtonItem = UIBarButtonItem(systemItem: .done, primaryAction: UIAction { [weak self] _ in self?.close(self?.clock.date) })
    clock.datePickerMode = .dateAndTime
    clock.preferredDatePickerStyle = .inline
    clock.translatesAutoresizingMaskIntoConstraints = false
    let page = UIScrollView()
    page.translatesAutoresizingMaskIntoConstraints = false
    page.addSubview(clock)
    view.addSubview(page)
    let safe = view.safeAreaLayoutGuide
    NSLayoutConstraint.activate([
      page.topAnchor.constraint(equalTo: safe.topAnchor), page.bottomAnchor.constraint(equalTo: safe.bottomAnchor),
      page.leadingAnchor.constraint(equalTo: safe.leadingAnchor), page.trailingAnchor.constraint(equalTo: safe.trailingAnchor),
      clock.topAnchor.constraint(equalTo: page.contentLayoutGuide.topAnchor, constant: 8),
      clock.bottomAnchor.constraint(equalTo: page.contentLayoutGuide.bottomAnchor, constant: -8),
      clock.centerXAnchor.constraint(equalTo: page.frameLayoutGuide.centerXAnchor),
      clock.widthAnchor.constraint(lessThanOrEqualTo: page.frameLayoutGuide.widthAnchor, constant: -24),
    ])
  }

  private func close(_ moment: Date?) { dismiss(animated: true) { self.end(moment) } }

  /// Once, and to the minute.
  private func end(_ moment: Date?) {
    let done = self.done
    self.done = nil
    done?(moment.map { Date(timeIntervalSince1970: ($0.timeIntervalSince1970 / 60).rounded(.down) * 60) })
  }

  func presentationControllerDidDismiss(_ presentation: UIPresentationController) { end(nil) }
}
