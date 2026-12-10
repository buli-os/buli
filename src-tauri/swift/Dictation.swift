// Native push-to-talk dictation for the Tauri shell (WKWebView has no Web Speech API).
// Linked in-process so macOS attributes the microphone and speech-recognition
// permission prompts to the app. Events go back to Rust as JSON strings.

import AVFoundation
import Foundation
import Speech

public typealias BuliDictationCallback = @convention(c) (UnsafePointer<CChar>) -> Void

/// All state is confined to the main queue; only the audio tap runs elsewhere.
private final class Dictation {
    static let shared = Dictation()

    private var callback: BuliDictationCallback?
    private var mic: MicCapture?
    private var request: SFSpeechAudioBufferRecognitionRequest?
    private var task: SFSpeechRecognitionTask?
    private var recognizer: SFSpeechRecognizer?
    /// The on-device `SpeechAnalyzer` session (macOS 26+), type-erased for older targets.
    private var modern: AnyObject?
    /// Text the modern engine has finalized; `latest` adds the volatile tail.
    private var settled = ""
    /// Bumped on every start/stop so late callbacks from an old session are ignored.
    private var session = 0
    private var active = false
    private var finishing = false
    private var latest = ""
    private var lastLevelAt: TimeInterval = 0

    private func emit(_ payload: [String: Any]) {
        guard let cb = callback,
              let data = try? JSONSerialization.data(withJSONObject: payload),
              let json = String(data: data, encoding: .utf8) else { return }
        json.withCString { cb($0) }
    }

    func start(locale: String?, callback: @escaping BuliDictationCallback) {
        self.callback = callback
        if active { return }
        session += 1
        let id = session
        active = true
        finishing = false
        latest = ""
        settled = ""

        let info = Bundle.main.infoDictionary ?? [:]
        guard info["NSSpeechRecognitionUsageDescription"] != nil, info["NSMicrophoneUsageDescription"] != nil else {
            // Asking without the usage strings makes macOS kill the process.
            fail(id, "Dictation is unavailable: the app is missing its microphone and speech usage descriptions")
            return
        }

        SFSpeechRecognizer.requestAuthorization { status in
            DispatchQueue.main.async {
                guard self.session == id, self.active else { return }
                guard status == .authorized else {
                    self.fail(id, status == .denied || status == .restricted
                        ? "Speech recognition access was denied. Allow it in System Settings > Privacy & Security > Speech Recognition."
                        : "Speech recognition is not available")
                    return
                }
                AVCaptureDevice.requestAccess(for: .audio) { granted in
                    DispatchQueue.main.async {
                        guard self.session == id, self.active else { return }
                        guard granted else {
                            self.fail(id, "Microphone access was denied. Allow it in System Settings > Privacy & Security > Microphone.")
                            return
                        }
                        self.begin(id, locale: locale)
                    }
                }
            }
        }
    }

    private func begin(_ id: Int, locale: String?) {
        let wanted = locale.flatMap { $0.isEmpty ? nil : Locale(identifier: $0) } ?? Locale.current
        // SFSpeechRecognizer refuses to run when Siri & Dictation are turned off in System
        // Settings. SpeechAnalyzer runs fully on-device and does not depend on that switch.
        if #available(macOS 26.0, *) {
            Task { @MainActor in
                if await self.beginModern(id, locale: wanted) { return }
                guard self.session == id, self.active else { return }
                self.beginLegacy(id, locale: wanted)
            }
            return
        }
        beginLegacy(id, locale: wanted)
    }

    /// Starts the SpeechAnalyzer engine. Returns false when it cannot serve this
    /// language, so the caller can fall back to SFSpeechRecognizer.
    @available(macOS 26.0, *)
    @MainActor
    private func beginModern(_ id: Int, locale wanted: Locale) async -> Bool {
        let module: any SpeechModule
        let consume: () async throws -> Void
        if SpeechTranscriber.isAvailable, let loc = await SpeechTranscriber.supportedLocale(equivalentTo: wanted) {
            let t = SpeechTranscriber(locale: loc, transcriptionOptions: [], reportingOptions: [.volatileResults], attributeOptions: [])
            module = t
            consume = { for try await r in t.results { self.heard(id, String(r.text.characters), final: r.isFinal) } }
        } else if let loc = await DictationTranscriber.supportedLocale(equivalentTo: wanted) {
            let t = DictationTranscriber(locale: loc, preset: .progressiveShortDictation)
            module = t
            consume = { for try await r in t.results { self.heard(id, String(r.text.characters), final: r.isFinal) } }
        } else {
            return false
        }

        do {
            if let install = try await AssetInventory.assetInstallationRequest(supporting: [module]) {
                guard session == id, active else { return true }
                emit(["type": "status", "text": "Downloading the speech model…"])
                try await install.downloadAndInstall()
                guard session == id, active else { return true }
                emit(["type": "status", "text": ""])
            }
        } catch {
            fail(id, "Could not download the speech model: \(error.localizedDescription)")
            return true
        }
        guard session == id, active else { return true }

        guard let format = await SpeechAnalyzer.bestAvailableAudioFormat(compatibleWith: [module]) else {
            fail(id, "Speech recognition does not support this audio format")
            return true
        }
        guard session == id, active else { return true }

        let (stream, feed) = AsyncStream<AnalyzerInput>.makeStream()
        let analyzer = SpeechAnalyzer(modules: [module])
        let holder = ModernSession(analyzer: analyzer, feed: feed)
        modern = holder

        Task { @MainActor in
            do {
                try await consume()
                self.finish(id)
            } catch {
                guard self.session == id, self.active else { return }
                if self.finishing || !self.latest.isEmpty {
                    self.finish(id)
                } else {
                    self.fail(id, Self.describe(error))
                }
            }
        }

        do {
            try await analyzer.prepareToAnalyze(in: format)
            try await analyzer.start(inputSequence: stream)
        } catch {
            fail(id, Self.describe(error))
            return true
        }
        guard session == id, active, !finishing else { return true }

        let mic = MicCapture(sampleRate: format.sampleRate)
        var converter: AVAudioConverter?
        mic.onBuffer = { [weak self] buffer in
            self?.meter(buffer, session: id)
            if buffer.format == format {
                feed.yield(AnalyzerInput(buffer: buffer))
                return
            }
            if converter?.inputFormat != buffer.format {
                converter = AVAudioConverter(from: buffer.format, to: format)
                converter?.primeMethod = .none
            }
            if let converter, let out = Self.convert(buffer, to: format, with: converter) {
                feed.yield(AnalyzerInput(buffer: out))
            }
        }
        self.mic = mic
        if let problem = await mic.start() {
            fail(id, problem)
        }
        return true
    }

    @MainActor
    private func heard(_ id: Int, _ text: String, final: Bool) {
        guard session == id, active else { return }
        if final {
            settled += text
            latest = settled
        } else {
            latest = settled + text
        }
        if !finishing {
            emit(["type": "partial", "text": latest.trimmingCharacters(in: .whitespaces)])
        }
    }

    /// Runs on the capture queue: resamples one microphone buffer to the analyzer's format.
    private static func convert(_ buffer: AVAudioPCMBuffer, to format: AVAudioFormat, with converter: AVAudioConverter) -> AVAudioPCMBuffer? {
        let ratio = format.sampleRate / buffer.format.sampleRate
        let capacity = AVAudioFrameCount((Double(buffer.frameLength) * ratio).rounded(.up)) + 16
        guard let out = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: capacity) else { return nil }
        var consumed = false
        var error: NSError?
        let status = converter.convert(to: out, error: &error) { _, inputStatus in
            if consumed {
                inputStatus.pointee = .noDataNow
                return nil
            }
            consumed = true
            inputStatus.pointee = .haveData
            return buffer
        }
        return status == .error || out.frameLength == 0 ? nil : out
    }

    private func beginLegacy(_ id: Int, locale wanted: Locale) {
        guard let recognizer = SFSpeechRecognizer(locale: wanted) ?? SFSpeechRecognizer(locale: Locale(identifier: "en-US")) else {
            fail(id, "Speech recognition does not support this language")
            return
        }
        guard recognizer.isAvailable else {
            fail(id, "Speech recognition is not available right now")
            return
        }

        let request = SFSpeechAudioBufferRecognitionRequest()
        request.shouldReportPartialResults = true
        if recognizer.supportsOnDeviceRecognition {
            request.requiresOnDeviceRecognition = true
        }
        if #available(macOS 13.0, *) {
            request.addsPunctuation = true
        }

        let mic = MicCapture(sampleRate: 16_000)
        mic.onBuffer = { [weak self] buffer in
            request.append(buffer)
            self?.meter(buffer, session: id)
        }
        self.mic = mic
        mic.start { problem in
            DispatchQueue.main.async {
                if let problem { self.fail(id, problem) }
            }
        }

        self.recognizer = recognizer
        self.request = request
        self.task = recognizer.recognitionTask(with: request) { [weak self] result, error in
            DispatchQueue.main.async {
                guard let self, self.session == id else { return }
                if let result {
                    self.latest = result.bestTranscription.formattedString
                    if result.isFinal {
                        self.finish(id)
                        return
                    }
                    if !self.finishing {
                        self.emit(["type": "partial", "text": self.latest])
                    }
                }
                if let error {
                    if self.finishing || !self.latest.isEmpty {
                        // Ending the audio often surfaces as an error; keep what was heard.
                        self.finish(id)
                    } else {
                        self.fail(id, Self.describe(error))
                    }
                }
            }
        }
    }

    /// Runs on the capture queue: throttled RMS level in 0...1.
    private func meter(_ buffer: AVAudioPCMBuffer, session id: Int) {
        guard let channel = buffer.floatChannelData?[0] else { return }
        let n = Int(buffer.frameLength)
        guard n > 0 else { return }
        var sum: Float = 0
        for i in 0..<n { sum += channel[i] * channel[i] }
        let rms = (sum / Float(n)).squareRoot()
        let db = 20 * log10(max(rms, 0.000_001))
        let level = Double(min(1, max(0, (db + 55) / 45)))
        DispatchQueue.main.async {
            guard self.session == id, self.active, !self.finishing else { return }
            let now = ProcessInfo.processInfo.systemUptime
            guard now - self.lastLevelAt >= 0.06 else { return }
            self.lastLevelAt = now
            self.emit(["type": "level", "value": (level * 100).rounded() / 100])
        }
    }

    func stop(commit: Bool) {
        guard active else { return }
        let id = session
        if !commit {
            cancelEngines()
            teardown()
            emit(["type": "final", "text": ""])
            return
        }
        guard task != nil || modern != nil else {
            // Released before permissions/recognizer were ready: nothing was heard.
            teardown()
            emit(["type": "final", "text": ""])
            return
        }
        finishing = true
        stopAudio()
        request?.endAudio()
        if #available(macOS 26.0, *), let m = modern as? ModernSession {
            m.feed.finish()
            let analyzer = m.analyzer
            Task {
                // Ends the results stream, which calls finish(id).
                try? await analyzer.finalizeAndFinishThroughEndOfInput()
            }
        }
        // The recognizer normally answers with a final result; do not wait forever.
        DispatchQueue.main.asyncAfter(deadline: .now() + 2.0) {
            if self.session == id, self.active { self.finish(id) }
        }
    }

    private func finish(_ id: Int) {
        guard session == id, active else { return }
        let text = latest.trimmingCharacters(in: .whitespacesAndNewlines)
        cancelEngines()
        teardown()
        emit(["type": "final", "text": text])
    }

    private func fail(_ id: Int, _ message: String) {
        guard session == id, active else { return }
        cancelEngines()
        teardown()
        emit(["type": "error", "message": message])
    }

    private func cancelEngines() {
        task?.cancel()
        if #available(macOS 26.0, *), let m = modern as? ModernSession {
            m.feed.finish()
            let analyzer = m.analyzer
            Task { await analyzer.cancelAndFinishNow() }
        }
    }

    private func stopAudio() {
        mic?.stop()
        mic = nil
    }

    private func teardown() {
        stopAudio()
        request = nil
        task = nil
        recognizer = nil
        modern = nil
        settled = ""
        active = false
        finishing = false
        latest = ""
        session += 1
    }

    private static func describe(_ error: Error) -> String {
        let e = error as NSError
        // 1110 / 203: nothing was said. 216 / 301: request cancelled.
        if e.domain == "kAFAssistantErrorDomain", [203, 216, 301, 1110].contains(e.code) {
            return "No speech was detected"
        }
        return "Voice input failed: \(e.localizedDescription)"
    }
}

/// Microphone capture with AVCaptureSession. Unlike AVAudioEngine it opens only the
/// input device: AVAudioEngine also binds the default output, and with a Bluetooth
/// headset or mic that blocks for seconds renegotiating its format, then fails (-10877).
/// Everything runs on a private queue so the main thread never waits on Core Audio.
private final class MicCapture: NSObject, AVCaptureAudioDataOutputSampleBufferDelegate {
    private let queue = DispatchQueue(label: "dev.buli.app.dictation.mic")
    private let session = AVCaptureSession()
    private let sampleRate: Double
    private var stopped = false
    /// Called on the capture queue with mono Float32 buffers.
    var onBuffer: ((AVAudioPCMBuffer) -> Void)?

    init(sampleRate: Double) {
        self.sampleRate = sampleRate
    }

    /// Calls back with nil once audio flows, or with a message when it cannot.
    func start(_ done: @escaping (String?) -> Void) {
        queue.async {
            guard !self.stopped else { return done(nil) }
            guard let device = AVCaptureDevice.default(for: .audio) else { return done("No microphone is available") }
            let input: AVCaptureDeviceInput
            do {
                input = try AVCaptureDeviceInput(device: device)
            } catch {
                return done("Could not open the microphone: \(error.localizedDescription)")
            }
            let output = AVCaptureAudioDataOutput()
            output.audioSettings = [
                AVFormatIDKey: kAudioFormatLinearPCM,
                AVLinearPCMIsFloatKey: true,
                AVLinearPCMBitDepthKey: 32,
                AVLinearPCMIsNonInterleaved: true,
                AVLinearPCMIsBigEndianKey: false,
                AVNumberOfChannelsKey: 1,
                AVSampleRateKey: self.sampleRate,
            ]
            output.setSampleBufferDelegate(self, queue: self.queue)
            self.session.beginConfiguration()
            guard self.session.canAddInput(input), self.session.canAddOutput(output) else {
                self.session.commitConfiguration()
                return done("Could not open the microphone")
            }
            self.session.addInput(input)
            self.session.addOutput(output)
            self.session.commitConfiguration()
            self.session.startRunning()
            done(self.session.isRunning ? nil : "Could not start the microphone")
        }
    }

    func start() async -> String? {
        await withCheckedContinuation { cont in start { cont.resume(returning: $0) } }
    }

    func stop() {
        queue.async {
            self.stopped = true
            self.onBuffer = nil
            if self.session.isRunning { self.session.stopRunning() }
        }
    }

    func captureOutput(_ output: AVCaptureOutput, didOutput sampleBuffer: CMSampleBuffer, from connection: AVCaptureConnection) {
        guard let onBuffer, let desc = CMSampleBufferGetFormatDescription(sampleBuffer) else { return }
        let format = AVAudioFormat(cmAudioFormatDescription: desc)
        let frames = AVAudioFrameCount(CMSampleBufferGetNumSamples(sampleBuffer))
        guard frames > 0, let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: frames) else { return }
        buffer.frameLength = frames
        guard CMSampleBufferCopyPCMDataIntoAudioBufferList(sampleBuffer, at: 0, frameCount: Int32(frames), into: buffer.mutableAudioBufferList) == noErr else { return }
        onBuffer(buffer)
    }
}

@available(macOS 26.0, *)
private final class ModernSession {
    let analyzer: SpeechAnalyzer
    let feed: AsyncStream<AnalyzerInput>.Continuation
    init(analyzer: SpeechAnalyzer, feed: AsyncStream<AnalyzerInput>.Continuation) {
        self.analyzer = analyzer
        self.feed = feed
    }
}

@_cdecl("buli_dictation_start")
public func buli_dictation_start(_ locale: UnsafePointer<CChar>?, _ callback: @escaping BuliDictationCallback) {
    let wanted = locale.map { String(cString: $0) }
    DispatchQueue.main.async { Dictation.shared.start(locale: wanted, callback: callback) }
}

@_cdecl("buli_dictation_stop")
public func buli_dictation_stop(_ commit: Bool) {
    DispatchQueue.main.async { Dictation.shared.stop(commit: commit) }
}
