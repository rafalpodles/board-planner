import Foundation
import CPMenubarCore

@Observable
@MainActor
final class AppModel {
    private(set) var state = WorkerState()
    private(set) var config: ConfigResponse? {
        didSet { adoptConfig() }
    }
    // Outlives a config that could not be read once, so a waiting row never stops opening
    private var board: String?

    private var client: SocketClient
    private let fixedClient: Bool
    private var pump: Task<Void, Never>?
    private let configRefresh: Duration

    init(client: SocketClient? = nil, configRefresh: Duration = .seconds(30)) {
        self.client = client ?? AppModel.liveClient()
        self.fixedClient = client != nil
        self.configRefresh = configRefresh
    }

    #if DEBUG
    init(previewState: WorkerState, config: ConfigResponse? = nil) {
        self.client = AppModel.liveClient()
        self.fixedClient = true
        self.configRefresh = .seconds(30)
        self.state = previewState
        self.config = config
        adoptConfig()
    }
    #endif

    private func adoptConfig() {
        guard let config else { return }
        board = config.apiUrl
        state.adopt(waiting: config.waiting ?? [])
    }

    func taskURL(_ key: String) -> URL? {
        board.flatMap { BoardURL.task(apiURL: $0, key: key) }
    }

    private static func liveClient() -> SocketClient {
        SocketClient(socketPath: SocketClient.defaultSocketPath(), transport: POSIXTransport())
    }

    // Pointing the app at another state directory has to take effect without a relaunch, since the
    // operator has just been told that is where the socket lives.
    func reconnect() {
        guard !fixedClient else { return }
        client = AppModel.liveClient()
        state = WorkerState()
        // Beside the state reset, for the same reason: this may well be a different worker, and
        // the fault streak lives in a static that a reconnect would otherwise carry across.
        Notifier.shared.workerDisconnected()
        config = nil
        board = nil
        start()
    }

    func start() {
        pump?.cancel()
        pump = Task { await self.pumpForever() }
    }

    func stop() {
        pump?.cancel()
        pump = nil
    }

    // A worker restart drops the socket; reconnecting on our own is what makes "retrying" true
    // rather than decorative.
    private func pumpForever() async {
        var refusal: String?
        while !Task.isCancelled {
            do {
                let status = try await client.status()
                state.adopt(status, at: Date())
                config = try? await client.config()
                // The picking happens in a browser; this is where the machine catches up with it.
                // The runner is handed the question rather than an answer, because a clone takes
                // minutes and the answer would be stale by the time a deletion acts on it.
                //
                // A socket that will not answer counts as busy — SyncPass.busy(asking:) states why,
                // and is where that rule is tested.
                //
                // Detached from the pump on purpose. Since BP-378 a removal waits on a person
                // answering a modal, and awaiting that here held the pump short of
                // `client.stream()`: no telemetry, no `markDisconnected`, a menubar frozen on
                // whatever the last `/status` said — for as long as nobody was at the machine.
                // Workers are unattended by definition, so "as long as" is the whole night.
                //
                // Safe to let go of: `sync` claims `running` before its first await and clears it
                // in a `defer`, so a reconnect during a pass is refused rather than overlapping.
                if let catalogue = config?.catalogue {
                    Task {
                        await ProjectSyncRunner.shared.sync(
                            catalogue: catalogue,
                            isBusy: SyncPass.busy(asking: { [client] in try await client.status() }))
                    }
                }
                // A hold starts and lifts while the socket stays open, and the stream carries neither
                let refresh = Task { [client, configRefresh] in
                    while !Task.isCancelled {
                        try? await Task.sleep(for: configRefresh)
                        if Task.isCancelled { return }
                        guard let fresh = try? await client.config(), !Task.isCancelled else { continue }
                        self.config = fresh
                    }
                }
                defer { refresh.cancel() }
                for await event in client.stream() {
                    state.apply(event, at: Date())
                    Notifier.shared.handle(event, board: board)
                }
            } catch SocketError.unsafeDirectory(let reason) {
                refusal = reason
            } catch {}
            if Task.isCancelled { return }
            state.markDisconnected(reason: refusal)
            refusal = nil
            Notifier.shared.workerDisconnected()
            try? await Task.sleep(for: .seconds(5))
        }
    }

    func send(_ command: String) {
        Task { [client] in
            _ = try? await client.command(command)
        }
    }
}
