// helix-tap-capture: captures macOS system audio output and the default microphone on demand and
// writes both as 16 kHz mono S16LE chunks to stdout. Driven by the Node server in ../src.
//
// stdin  (one command per line):  start | stop | quit      (end of input = quit)
// stdout (binary frames):
//   bytes 0-1   "HT"
//   byte  2     type: 1 = system audio, 2 = microphone audio, 3 = event (UTF-8 JSON)
//   byte  3     0
//   bytes 4-7   payload length, u32 little-endian
//   bytes 8-15  wall-clock time of the first sample, milliseconds since 1970, f64 little-endian
//   payload     audio: PCM signed 16-bit little-endian, 16 kHz, mono (20 ms per frame); event: JSON
//
// Nothing is captured until "start" and everything is released on "stop": the Mac is not recording
// while no authenticated phone is listening. Nothing is written anywhere but stdout; no network.
//
// System audio: ScreenCaptureKit (audio only; needs "Screen & System Audio Recording" permission).
// It taps the system mix, so it is independent of the output device: headphones connecting or
// disconnecting mid-call do not interrupt it. Microphone: an AVCaptureSession on the default input
// (needs "Microphone" permission); the session is rebuilt when the default input changes or disconnects.

import AVFoundation
import CoreAudio
import CoreGraphics
import Foundation
import ScreenCaptureKit

let targetSampleRate = 16_000.0
let chunkSamples = 320 // 20 ms

/// Carries a non-Sendable framework object across a queue hop. Each use hands the value to exactly one closure.
struct Carried<Value>: @unchecked Sendable {
  let value: Value
}

final class Flag: @unchecked Sendable {
  var raised = false
}

// MARK: - Output

final class Output: @unchecked Sendable {
  private let lock = NSLock()

  private func write(type: UInt8, timeMs: Double, payload: UnsafeRawBufferPointer) {
    var header = [UInt8](repeating: 0, count: 16)
    header[0] = 0x48 // H
    header[1] = 0x54 // T
    header[2] = type
    withUnsafeBytes(of: UInt32(payload.count).littleEndian) { header.replaceSubrange(4..<8, with: $0) }
    withUnsafeBytes(of: timeMs.bitPattern.littleEndian) { header.replaceSubrange(8..<16, with: $0) }
    lock.lock()
    defer { lock.unlock() }
    header.withUnsafeBytes { writeAll($0) }
    writeAll(payload)
  }

  private func writeAll(_ bytes: UnsafeRawBufferPointer) {
    var offset = 0
    while offset < bytes.count {
      let written = Darwin.write(STDOUT_FILENO, bytes.baseAddress! + offset, bytes.count - offset)
      if written > 0 {
        offset += written
      } else if written < 0 && errno == EINTR {
        continue
      } else {
        exit(0) // the reader is gone: stop capturing immediately
      }
    }
  }

  func audio(type: UInt8, timeMs: Double, samples: UnsafeBufferPointer<Int16>) {
    write(type: type, timeMs: timeMs, payload: UnsafeRawBufferPointer(samples))
  }

  func event(_ fields: [String: String]) {
    guard let data = try? JSONSerialization.data(withJSONObject: fields, options: [.sortedKeys]) else { return }
    data.withUnsafeBytes { write(type: 3, timeMs: Date().timeIntervalSince1970 * 1000, payload: $0) }
  }
}

// MARK: - Resampling to 16 kHz mono S16LE, cut into 20 ms frames

final class SourcePipe: @unchecked Sendable {
  private let lock = NSLock()
  private let type: UInt8
  private let output: Output
  private let target = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: targetSampleRate, channels: 1, interleaved: true)!
  private var converter: AVAudioConverter?
  private var converterFormat: AVAudioFormat?
  private var pending: [Int16] = []
  private var pendingStartMs = 0.0

  init(type: UInt8, output: Output) {
    self.type = type
    self.output = output
  }

  /// Converts one captured buffer (whose first sample was captured at `startMs`, wall clock) and writes
  /// every complete 20 ms frame. Safe to call from any thread.
  func process(_ buffer: AVAudioPCMBuffer, startMs: Double) {
    guard buffer.frameLength > 0 else { return }
    lock.lock()
    defer { lock.unlock() }
    if converter == nil || converterFormat != buffer.format {
      converter = AVAudioConverter(from: buffer.format, to: target)
      converterFormat = buffer.format
      pending.removeAll(keepingCapacity: true)
    }
    guard let converter else { return }
    let ratio = targetSampleRate / buffer.format.sampleRate
    let capacity = AVAudioFrameCount(Double(buffer.frameLength) * ratio) + 64
    guard let converted = AVAudioPCMBuffer(pcmFormat: target, frameCapacity: capacity) else { return }
    let consumed = Flag()
    let input = Carried(value: buffer)
    var conversionError: NSError?
    let status = converter.convert(to: converted, error: &conversionError) { _, inputStatus in
      if consumed.raised {
        inputStatus.pointee = .noDataNow
        return nil
      }
      consumed.raised = true
      inputStatus.pointee = .haveData
      return input.value
    }
    guard status != .error, conversionError == nil, converted.frameLength > 0, let channel = converted.int16ChannelData else { return }
    // Frames are stamped by sample count from the capture time of the first pending sample, so buffers
    // delivered in bursts still carry evenly spaced times. A jump in the source clock re-anchors.
    let pendingMs = Double(pending.count) * 1000 / targetSampleRate
    if pending.isEmpty || abs(startMs - (pendingStartMs + pendingMs)) > 60 { pendingStartMs = startMs - pendingMs }
    pending.append(contentsOf: UnsafeBufferPointer(start: channel[0], count: Int(converted.frameLength)))
    var offset = 0
    let total = pending.count
    while total - offset >= chunkSamples {
      let timeMs = pendingStartMs + Double(offset) * 1000 / targetSampleRate
      pending.withUnsafeBufferPointer { samples in
        output.audio(type: type, timeMs: timeMs, samples: UnsafeBufferPointer(rebasing: samples[offset..<(offset + chunkSamples)]))
      }
      offset += chunkSamples
    }
    if offset > 0 {
      pending.removeFirst(offset)
      pendingStartMs += Double(offset) * 1000 / targetSampleRate
    }
  }

  func reset() {
    lock.lock()
    defer { lock.unlock() }
    converter = nil
    converterFormat = nil
    pending.removeAll(keepingCapacity: true)
  }
}

// MARK: - Capture

let screenPane = "System Settings > Privacy & Security > Screen & System Audio Recording"
let microphonePane = "System Settings > Privacy & Security > Microphone"

func hostAppHint() -> String {
  "Enable the app that launched this helper (your terminal, for example Terminal or iTerm) there, then quit and reopen that app and start the helper again."
}

final class Capture: NSObject, SCStreamOutput, SCStreamDelegate, AVCaptureAudioDataOutputSampleBufferDelegate, @unchecked Sendable {
  // All mutable state below is touched only on `queue`.
  private let queue = DispatchQueue(label: "helix.tap.capture")
  private let sampleQueue = DispatchQueue(label: "helix.tap.samples")
  private let microphoneQueue = DispatchQueue(label: "helix.tap.microphone")
  private let output: Output
  private let appBundleID: String?
  private let useSystem: Bool
  private let useMicrophone: Bool
  private let systemPipe: SourcePipe
  private let microphonePipe: SourcePipe

  private var wanted = false
  private var generation = 0
  private var stream: SCStream?
  private var systemStarting = false
  private var systemRetries = 0
  private var session: AVCaptureSession?
  private var sessionObservers: [NSObjectProtocol] = []
  private var microphoneRetries = 0
  private var askedForScreenAccess = false

  init(output: Output, appBundleID: String?, useSystem: Bool, useMicrophone: Bool) {
    self.output = output
    self.appBundleID = appBundleID
    self.useSystem = useSystem
    self.useMicrophone = useMicrophone
    self.systemPipe = SourcePipe(type: 1, output: output)
    self.microphonePipe = SourcePipe(type: 2, output: output)
    super.init()
    listenForDeviceChanges()
  }

  func setWanted(_ on: Bool) {
    queue.async {
      guard on != self.wanted else { return }
      self.wanted = on
      self.generation += 1
      if on {
        self.systemRetries = 0
        self.microphoneRetries = 0
        if !self.useSystem { self.systemUnavailable(reason: "disabled", message: "System audio capture is switched off (--no-system).") }
        if !self.useMicrophone { self.microphoneUnavailable(reason: "disabled", message: "Microphone capture is switched off (--no-microphone).") }
        self.startSystem()
        self.startMicrophone()
      } else {
        self.stopSystem(report: true)
        self.stopMicrophone(report: true)
      }
    }
  }

  // MARK: system audio (ScreenCaptureKit)

  private func startSystem() {
    guard useSystem, wanted, stream == nil, !systemStarting else { return }
    systemStarting = true
    let generation = self.generation
    if !CGPreflightScreenCaptureAccess() && !askedForScreenAccess {
      askedForScreenAccess = true
      _ = CGRequestScreenCaptureAccess() // shows the system prompt once; the attempt below gives the real answer
    }
    SCShareableContent.getExcludingDesktopWindows(false, onScreenWindowsOnly: false) { content, error in
      let carried = Carried(value: content)
      let description = error.map { Self.describe($0) }
      self.queue.async {
        self.systemStarting = false
        guard self.wanted, generation == self.generation else { return }
        guard let content = carried.value, description == nil else {
          self.systemUnavailable(reason: "permission", message: "System audio cannot be captured (\(description ?? "no shareable content")). Open \(screenPane). \(hostAppHint())")
          return
        }
        self.openStream(content: content, generation: generation)
      }
    }
  }

  private func openStream(content: SCShareableContent, generation: Int) {
    guard let display = content.displays.first else {
      systemUnavailable(reason: "no-display", message: "No display is available to anchor system audio capture.")
      return
    }
    let filter: SCContentFilter
    if let appBundleID {
      let apps = content.applications.filter { $0.bundleIdentifier == appBundleID }
      guard !apps.isEmpty else {
        systemUnavailable(reason: "app-not-running", message: "No running application has the bundle id \(appBundleID). Retrying.")
        retrySystem()
        return
      }
      filter = SCContentFilter(display: display, including: apps, exceptingWindows: [])
    } else {
      filter = SCContentFilter(display: display, excludingApplications: [], exceptingWindows: [])
    }
    let configuration = SCStreamConfiguration()
    configuration.capturesAudio = true
    configuration.sampleRate = Int(targetSampleRate)
    configuration.channelCount = 1
    configuration.excludesCurrentProcessAudio = true
    // Video cannot be switched off; keep it as close to nothing as the API allows. Frames are discarded unread.
    configuration.width = 2
    configuration.height = 2
    configuration.minimumFrameInterval = CMTime(value: 10, timescale: 1)
    configuration.showsCursor = false
    configuration.queueDepth = 3

    let stream = SCStream(filter: filter, configuration: configuration, delegate: self)
    do {
      try stream.addStreamOutput(self, type: .audio, sampleHandlerQueue: sampleQueue)
      try stream.addStreamOutput(self, type: .screen, sampleHandlerQueue: sampleQueue)
    } catch {
      systemUnavailable(reason: "error", message: "System audio capture could not be configured: \(Self.describe(error))")
      return
    }
    self.stream = stream
    systemPipe.reset()
    let identity = ObjectIdentifier(stream)
    stream.startCapture { error in
      let description = error.map { Self.describe($0) }
      self.queue.async {
        guard self.stream.map(ObjectIdentifier.init) == identity else { return }
        if let description {
          self.stream = nil
          let denied = description.contains("-3801") || description.lowercased().contains("declined")
          self.systemUnavailable(
            reason: denied ? "permission" : "error",
            message: denied
              ? "macOS refused system audio capture. Open \(screenPane). \(hostAppHint())"
              : "System audio capture did not start: \(description)")
          if !denied { self.retrySystem() }
          return
        }
        guard self.wanted, generation == self.generation else {
          self.stopSystem(report: false)
          return
        }
        self.systemRetries = 0
        self.output.event(["event": "source", "source": "system", "state": "capturing"])
      }
    }
  }

  private func stopSystem(report: Bool) {
    if let stream {
      self.stream = nil
      stream.stopCapture { _ in }
    }
    systemPipe.reset()
    if report { output.event(["event": "source", "source": "system", "state": "stopped"]) }
  }

  private func systemUnavailable(reason: String, message: String) {
    output.event(["event": "source", "source": "system", "state": "unavailable", "reason": reason, "message": message])
  }

  private func retrySystem() {
    guard wanted, systemRetries < 6 else { return }
    systemRetries += 1
    let generation = self.generation
    queue.asyncAfter(deadline: .now() + Double(min(8, 1 << (systemRetries - 1)))) {
      guard self.wanted, generation == self.generation else { return }
      self.startSystem()
    }
  }

  func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer, of type: SCStreamOutputType) {
    guard type == .audio, sampleBuffer.isValid, let buffer = Self.pcmBuffer(from: sampleBuffer) else { return }
    systemPipe.process(buffer, startMs: Self.captureTimeMs(of: sampleBuffer))
  }

  func stream(_ stream: SCStream, didStopWithError error: any Error) {
    let description = Self.describe(error)
    let identity = ObjectIdentifier(stream)
    queue.async {
      guard self.stream.map(ObjectIdentifier.init) == identity else { return }
      self.stream = nil
      self.systemUnavailable(reason: "error", message: "System audio capture stopped: \(description). Restarting.")
      self.retrySystem()
    }
  }

  /// Wall-clock time of the buffer's first sample: its host-clock presentation time, moved onto the wall clock.
  private static func captureTimeMs(of sampleBuffer: CMSampleBuffer) -> Double {
    let wallMs = Date().timeIntervalSince1970 * 1000
    let presentation = CMSampleBufferGetPresentationTimeStamp(sampleBuffer)
    if presentation.isValid && presentation.isNumeric {
      let ageMs = (CMTimeGetSeconds(CMClockGetTime(CMClockGetHostTimeClock())) - CMTimeGetSeconds(presentation)) * 1000
      if ageMs > -50 && ageMs < 5000 { return wallMs - max(0, ageMs) }
    }
    // No usable timestamp: the last sample arrived now.
    let duration = CMSampleBufferGetDuration(sampleBuffer)
    return wallMs - (duration.isValid && duration.isNumeric ? CMTimeGetSeconds(duration) * 1000 : 0)
  }

  private static func pcmBuffer(from sampleBuffer: CMSampleBuffer) -> AVAudioPCMBuffer? {
    guard let description = CMSampleBufferGetFormatDescription(sampleBuffer),
      let streamDescription = CMAudioFormatDescriptionGetStreamBasicDescription(description),
      let format = AVAudioFormat(streamDescription: streamDescription)
    else { return nil }
    let frames = AVAudioFrameCount(CMSampleBufferGetNumSamples(sampleBuffer))
    guard frames > 0, let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: frames) else { return nil }
    buffer.frameLength = frames
    let status = CMSampleBufferCopyPCMDataIntoAudioBufferList(sampleBuffer, at: 0, frameCount: Int32(frames), into: buffer.mutableAudioBufferList)
    return status == noErr ? buffer : nil
  }

  // MARK: microphone (AVCaptureSession on the default input)

  private func startMicrophone() {
    guard useMicrophone, wanted, session == nil else { return }
    let generation = self.generation
    switch AVCaptureDevice.authorizationStatus(for: .audio) {
    case .authorized:
      break
    case .notDetermined:
      AVCaptureDevice.requestAccess(for: .audio) { _ in
        self.queue.async {
          guard self.wanted, generation == self.generation else { return }
          if AVCaptureDevice.authorizationStatus(for: .audio) == .authorized {
            self.startMicrophone()
          } else {
            self.microphoneDenied()
          }
        }
      }
      return
    default:
      microphoneDenied()
      return
    }

    guard let device = AVCaptureDevice.default(for: .audio) else {
      microphoneUnavailable(reason: "no-device", message: "No microphone input device is available.")
      retryMicrophone()
      return
    }
    let session = AVCaptureSession()
    let dataOutput = AVCaptureAudioDataOutput()
    dataOutput.audioSettings = [
      AVFormatIDKey: kAudioFormatLinearPCM, AVSampleRateKey: targetSampleRate, AVNumberOfChannelsKey: 1,
      AVLinearPCMBitDepthKey: 16, AVLinearPCMIsFloatKey: false, AVLinearPCMIsBigEndianKey: false, AVLinearPCMIsNonInterleaved: false,
    ]
    do {
      let input = try AVCaptureDeviceInput(device: device)
      guard session.canAddInput(input), session.canAddOutput(dataOutput) else {
        microphoneUnavailable(reason: "error", message: "The microphone could not be attached to a capture session.")
        retryMicrophone()
        return
      }
      session.addInput(input)
      session.addOutput(dataOutput)
    } catch {
      microphoneUnavailable(reason: "error", message: "The microphone could not be opened: \(Self.describe(error))")
      retryMicrophone()
      return
    }
    microphonePipe.reset()
    dataOutput.setSampleBufferDelegate(self, queue: microphoneQueue)
    let center = NotificationCenter.default
    sessionObservers = [
      center.addObserver(forName: AVCaptureSession.runtimeErrorNotification, object: session, queue: nil) { [weak self] _ in self?.microphoneChanged() },
      center.addObserver(forName: AVCaptureDevice.wasDisconnectedNotification, object: device, queue: nil) { [weak self] _ in self?.microphoneChanged() },
    ]
    self.session = session
    session.startRunning()
    guard session.isRunning else {
      stopMicrophone(report: false)
      microphoneUnavailable(reason: "error", message: "The microphone capture session did not start.")
      retryMicrophone()
      return
    }
    microphoneRetries = 0
    output.event(["event": "source", "source": "microphone", "state": "capturing"])
  }

  func captureOutput(_ output: AVCaptureOutput, didOutput sampleBuffer: CMSampleBuffer, from connection: AVCaptureConnection) {
    guard sampleBuffer.isValid, let buffer = Self.pcmBuffer(from: sampleBuffer) else { return }
    microphonePipe.process(buffer, startMs: Self.captureTimeMs(of: sampleBuffer))
  }

  private func microphoneUnavailable(reason: String, message: String) {
    output.event(["event": "source", "source": "microphone", "state": "unavailable", "reason": reason, "message": message])
  }

  private func microphoneDenied() {
    microphoneUnavailable(reason: "permission", message: "Microphone access is not allowed. Open \(microphonePane). \(hostAppHint())")
  }

  private func stopMicrophone(report: Bool) {
    for observer in sessionObservers { NotificationCenter.default.removeObserver(observer) }
    sessionObservers = []
    if let session {
      self.session = nil
      session.stopRunning()
      for sessionOutput in session.outputs { (sessionOutput as? AVCaptureAudioDataOutput)?.setSampleBufferDelegate(nil, queue: nil) }
    }
    microphonePipe.reset()
    if report { output.event(["event": "source", "source": "microphone", "state": "stopped"]) }
  }

  private func retryMicrophone() {
    guard wanted, microphoneRetries < 6 else { return }
    microphoneRetries += 1
    let generation = self.generation
    queue.asyncAfter(deadline: .now() + Double(min(8, 1 << (microphoneRetries - 1)))) {
      guard self.wanted, generation == self.generation else { return }
      self.startMicrophone()
    }
  }

  /// The default input changed or went away (headset connected, device unplugged): rebuild the session on the new default.
  private func microphoneChanged() {
    queue.async {
      guard self.wanted else { return }
      self.stopMicrophone(report: false)
      let generation = self.generation
      self.queue.asyncAfter(deadline: .now() + 0.3) { // let the route settle
        guard self.wanted, generation == self.generation else { return }
        self.startMicrophone()
      }
    }
  }

  // MARK: device changes

  private func listenForDeviceChanges() {
    for (selector, kind) in [(kAudioHardwarePropertyDefaultInputDevice, "input"), (kAudioHardwarePropertyDefaultOutputDevice, "output")] {
      var address = AudioObjectPropertyAddress(mSelector: selector, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
      AudioObjectAddPropertyListenerBlock(AudioObjectID(kAudioObjectSystemObject), &address, queue) { [weak self] _, _ in
        guard let self else { return }
        self.output.event(["event": "device-change", "kind": kind])
        // System audio is tapped before the output device, so an output change needs nothing. An input change does.
        if kind == "input" { self.microphoneChanged() }
      }
    }
  }

  private static func describe(_ error: any Error) -> String {
    let nsError = error as NSError
    return "\(nsError.domain) \(nsError.code): \(nsError.localizedDescription)"
  }
}

// MARK: - Entry

func permissionName(_ status: AVAuthorizationStatus) -> String {
  switch status {
  case .authorized: return "granted"
  case .notDetermined: return "undetermined"
  default: return "denied"
  }
}

func run() -> Never {
  signal(SIGPIPE, SIG_IGN)
  let arguments = Array(CommandLine.arguments.dropFirst())
  if arguments.contains("--help") {
    FileHandle.standardError.write(Data("usage: helix-tap-capture [--app <bundle id>] [--no-system] [--no-microphone] [--check]\n".utf8))
    exit(0)
  }
  var appBundleID: String?
  if let index = arguments.firstIndex(of: "--app"), index + 1 < arguments.count { appBundleID = arguments[index + 1] }

  let output = Output()
  // Preflight only: reports what macOS has already decided and never shows a prompt.
  output.event([
    "event": "ready",
    "version": "1",
    "screenRecording": CGPreflightScreenCaptureAccess() ? "granted" : "not-granted",
    "microphone": permissionName(AVCaptureDevice.authorizationStatus(for: .audio)),
    "screenRecordingPane": screenPane,
    "microphonePane": microphonePane,
  ])
  if arguments.contains("--check") { exit(0) }

  let capture = Capture(output: output, appBundleID: appBundleID, useSystem: !arguments.contains("--no-system"), useMicrophone: !arguments.contains("--no-microphone"))
  let reader = Thread {
    while let line = readLine(strippingNewline: true) {
      switch line.trimmingCharacters(in: .whitespaces) {
      case "start": capture.setWanted(true)
      case "stop": capture.setWanted(false)
      case "quit": exit(0)
      default: break
      }
    }
    exit(0) // the parent closed stdin or died: never keep capturing unattended
  }
  reader.start()
  dispatchMain()
}

run()
