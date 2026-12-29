import AVFoundation
import Capacitor

class RemoteViewController: CAPBridgeViewController {
    override func capacitorDidLoad() {
        bridge?.registerPluginInstance(ListeningPlugin())
    }
}

/// The microphone for the visuals. The web view could open it too, but its audio session does not mix
/// with others and would stop music this device is playing to the receiver over AirPlay.
@objc(ListeningPlugin)
class ListeningPlugin: CAPInstancePlugin, CAPBridgedPlugin {
    let identifier = "ListeningPlugin"
    let jsName = "Listening"
    let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "allowed", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setScreen", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "start", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "read", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "stop", returnType: CAPPluginReturnPromise)
    ]

    private struct NoMicrophone: Error {}

    // The engine and `wanted` are only touched on this queue.
    private let queue = DispatchQueue(label: "listening")
    private let recent = RecentSamples()
    private var engine: AVAudioEngine?
    private var wanted = false
    private var observers: [NSObjectProtocol] = []

    override func load() {
        // iOS stops the engine for a call or Siri, and when the audio route changes.
        let center = NotificationCenter.default
        observers = [
            center.addObserver(forName: .AVAudioEngineConfigurationChange, object: nil, queue: nil) { [weak self] note in
                let changed = note.object as? AVAudioEngine
                self?.queue.async {
                    if let self = self, changed === self.engine { self.resume() }
                }
            },
            center.addObserver(forName: AVAudioSession.interruptionNotification, object: nil, queue: nil) { [weak self] note in
                guard let type = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
                      type == AVAudioSession.InterruptionType.ended.rawValue else { return }
                self?.queue.async { self?.resume() }
            }
        ]
    }

    deinit {
        observers.forEach(NotificationCenter.default.removeObserver)
    }

    @objc func allowed(_ call: CAPPluginCall) {
        call.resolve(["allowed": AVAudioSession.sharedInstance().recordPermission == .granted])
    }

    @objc func setScreen(_ call: CAPPluginCall) {
        let visuals = call.getString("visuals")
        bridge?.statusBarVisible = visuals != "full"
        bridge?.statusBarStyle = visuals == "off" ? .default : .lightContent
        DispatchQueue.main.async { UIApplication.shared.isIdleTimerDisabled = visuals == "full" }
        call.resolve()
    }

    @objc func start(_ call: CAPPluginCall) {
        AVAudioSession.sharedInstance().requestRecordPermission { [weak self] allowed in
            self?.queue.async {
                guard let self = self else { return }
                guard allowed else { return call.reject("Microphone not allowed", "DENIED") }
                do {
                    try self.listen()
                    self.wanted = true
                    call.resolve()
                } catch {
                    self.close()
                    call.reject("Microphone did not start: \(error)", "FAILED")
                }
            }
        }
    }

    /// The newest `count` samples, oldest first, as base64 of 32-bit floats.
    @objc func read(_ call: CAPPluginCall) {
        let count = min(max(call.getInt("count") ?? 1024, 1), RecentSamples.capacity)
        call.resolve(["samples": recent.latest(count).base64EncodedString()])
    }

    @objc func stop(_ call: CAPPluginCall) {
        queue.async {
            self.wanted = false
            self.close()
            call.resolve()
        }
    }

    private func resume() {
        guard wanted else { return }
        do { try listen() } catch { CAPLog.print("Listening: \(error)") }
    }

    private func listen() throws {
        engine?.stop()
        let session = AVAudioSession.sharedInstance()
        // measurement: no voice processing, which would treat the music as noise.
        try session.setCategory(.playAndRecord, mode: .measurement,
                                options: [.mixWithOthers, .defaultToSpeaker, .allowBluetoothA2DP, .allowAirPlay])
        try session.setPreferredIOBufferDuration(0.01)
        try session.setActive(true)

        let engine = AVAudioEngine()
        let format = engine.inputNode.outputFormat(forBus: 0)
        guard format.sampleRate > 0, format.channelCount > 0 else { throw NoMicrophone() }
        let recent = self.recent
        recent.clear()
        let sink = AVAudioSinkNode { _, frames, buffers in
            if let samples = buffers.pointee.mBuffers.mData {
                recent.add(samples.assumingMemoryBound(to: Float.self), count: Int(frames))
            }
            return noErr
        }
        engine.attach(sink)
        engine.connect(engine.inputNode, to: sink, format: format)
        try engine.start()
        self.engine = engine
    }

    private func close() {
        engine?.stop()
        engine = nil
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    }
}

/// A ring of samples, written on the audio thread: nothing here allocates or waits for long.
private final class RecentSamples {
    static let capacity = 4096
    private let ring = UnsafeMutablePointer<Float>.allocate(capacity: capacity)
    private let lock = UnsafeMutablePointer<os_unfair_lock>.allocate(capacity: 1)
    private var next = 0

    init() {
        ring.initialize(repeating: 0, count: Self.capacity)
        lock.initialize(to: os_unfair_lock())
    }

    deinit {
        ring.deallocate()
        lock.deallocate()
    }

    func add(_ samples: UnsafePointer<Float>, count: Int) {
        os_unfair_lock_lock(lock)
        for i in 0..<count {
            ring[next] = samples[i]
            next = (next + 1) % Self.capacity
        }
        os_unfair_lock_unlock(lock)
    }

    func latest(_ count: Int) -> Data {
        var out = [Float](repeating: 0, count: count)
        os_unfair_lock_lock(lock)
        for i in 0..<count {
            out[i] = ring[(next - count + i + Self.capacity) % Self.capacity]
        }
        os_unfair_lock_unlock(lock)
        return out.withUnsafeBytes { Data($0) }
    }

    func clear() {
        os_unfair_lock_lock(lock)
        ring.update(repeating: 0, count: Self.capacity)
        os_unfair_lock_unlock(lock)
    }
}
