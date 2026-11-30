import AppKit
import SwiftUI
import CPMenubarCore

struct PreferencesView: View {
    enum Tab: Hashable { case connection, projects, advanced }

    let model: AppModel
    var onboarding: OnboardingModel
    @State private var tab: Tab

    init(model: AppModel, onboarding: OnboardingModel, initialTab: Tab = .connection) {
        self.model = model
        self.onboarding = onboarding
        _tab = State(initialValue: initialTab)
    }

    var body: some View {
        TabView(selection: $tab) {
            ConnectionTab(model: model, onboarding: onboarding)
                .tabItem { Label("Connection", systemImage: "network") }
                .tag(Tab.connection)
            ProjectsTab(model: model)
                .tabItem { Label("Projects", systemImage: "folder") }
                .tag(Tab.projects)
            AdvancedTab(model: model)
                .tabItem { Label("Advanced", systemImage: "gearshape") }
                .tag(Tab.advanced)
        }
        .frame(width: 540, height: 480)
    }
}

private struct ConnectionTab: View {
    let model: AppModel
    // Owned by the app, not this pane: changing boards stops the worker and drops its credential,
    // and the panel behind this window has to come back as the first-run screen.
    var onboarding: OnboardingModel
    @State private var confirming = false

    var body: some View {
        Form {
            Section("Board") {
                LabeledContent("Server") {
                    HStack {
                        // The stored address, not the one the socket reports: after the switch there is
                        // no worker to report anything, and a dash there would read as a broken machine.
                        Text(model.config?.apiUrl ?? onboarding.state.apiURL).lineLimit(1).truncationMode(.head)
                        let offline = model.config == nil || model.state.health == .disconnected
                        StatePill(text: offline ? "Offline" : "Connected", color: offline ? .secondary : .green)
                        Button("Change…") { confirming = true }
                    }
                }
                LabeledContent("This machine", value: model.config?.workerName ?? "—")
                LabeledContent("Projects", value: model.config.map { "\($0.projectCount)" } ?? "—")
            }
            Section("GitHub identity") {
                GithubAccountRow(accounts: model.config?.githubAccounts ?? [], onboarding: onboarding)
            }
            Text("This app reads the worker over a local socket and holds no credential of its own. "
                 + "Registration is done on the worker.")
                .font(.caption)
                .foregroundStyle(.secondary)
        }
        .formStyle(.grouped)
        .confirmationDialog(
            "Connect this machine to a different board?",
            isPresented: $confirming,
            titleVisibility: .visible
        ) {
            Button("Change board", role: .destructive) { onboarding.changeBoard() }
            Button("Cancel", role: .cancel) {}
        } message: {
            // Said before it happens, because it ends whatever the worker is running — and a
            // credential is minted by one board and refused by every other, so it cannot be carried
            // across. The checkouts stay: a checkout is still a checkout, whichever board is asking.
            Text(
                "The worker stops and forgets the credential this board gave it, so anything running now ends. Your checkouts and their allowlist are left alone. You will be asked to approve this machine on the new board."
            )
        }
    }
}

// The identity every push and pull request acts as. Editable here and not only during onboarding,
// because `gh auth switch` is global machine state — the day this matters is the day somebody adds
// a second account to a machine that has been running fine for months.
private struct GithubAccountRow: View {
    let accounts: [GithubAccountChoice]
    let onboarding: OnboardingModel
    // Read into `@State`, which SwiftUI evaluates once for the life of the row and never again —
    // so pointing the app at another state directory used to leave the previous machine's account
    // on screen, and a save then wrote that stale reading into the new directory's file (BP-600).
    // Re-read when the directory moves rather than lifting it into this row's parents, which are a
    // different section of the window entirely.
    @State private var pinned = GithubAccountRow.stored()
    @State private var error = ""

    private static func stored() -> String {
        (try? GithubAccountFile(path: GithubAccountFile.defaultPath()).read()) ?? ""
    }

    var body: some View {
        Group {
            if accounts.isEmpty {
                LabeledContent("GitHub", value: "—")
            } else {
                Picker("GitHub", selection: binding) {
                    Text("Whichever gh has active").tag("")
                    ForEach(accounts) { account in
                        Text(account.login).tag(account.login)
                    }
                }
            }
            if !error.isEmpty {
                Text(error).font(.caption).foregroundStyle(.red)
            } else if !pinned.isEmpty {
                // Said plainly, because the point of pinning is that this machine stops following
                // `gh auth switch` — and that is invisible from the account name alone.
                Text("Pushes act as \(pinned) whatever gh is switched to. It takes effect on the next task; a run already in flight keeps the identity it started with.")
                    .font(.caption2).foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .onChange(of: StateDirectory.resolve()) { _, _ in
            pinned = GithubAccountRow.stored()
            error = ""
        }
    }

    private var binding: Binding<String> {
        Binding(
            get: { pinned },
            set: { login in
                do {
                    try GithubAccountFile(path: GithubAccountFile.defaultPath()).write(login)
                    pinned = login
                    error = ""
                    // A pin expects gh, so one the last check did not find is looked for now
                    Task { await onboarding.resolveToolsIfUnrecorded() }
                } catch {
                    self.error = "Could not write the GitHub account: \(error.localizedDescription)"
                }
            })
    }
}

private struct CheckoutsSection: View {
    let model: AppModel

    @State private var paths: [String] = []
    @State private var selection: String?
    @State private var error: String?
    @State private var note = ""
    @State private var busy = false

    private let file = ReposFile()
    private var sync: ProjectSyncRunner { ProjectSyncRunner.shared }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("Checkouts").font(.headline)
            List(paths, id: \.self, selection: $selection) { path in
                Text(path)
                    .font(.system(size: 12, design: .monospaced))
                    .lineLimit(1).truncationMode(.head)
            }
            .frame(height: 110)
            .scrollContentBackground(.hidden)
            .background(.quaternary.opacity(0.4), in: RoundedRectangle(cornerRadius: 10))

            if let error {
                Text(error).font(.caption).foregroundStyle(.red)
            }

            HStack {
                // Named by project, because that is what the operator is adding. The folder picker
                // beside it stays for a checkout they already have — and for a repository no
                // project names yet.
                // The list of projects lives in the browser, where the person is signed in: ticking
                // one there may mean switching workers on for it, and that is an instance admin in
                // an interactive session — which this app, holding only the machine's credential,
                // is not and must not become.
                Button("Choose projects…") { openPicker() }
                    .disabled(model.config == nil)

                Menu("Add from board…") {
                    ForEach(offers) { offer in
                        Button(offer.label) { addFromBoard(offer) }
                    }
                }
                .disabled(offers.isEmpty || busy)
                .frame(width: 150)

                Button("Add…") { add() }
                Button("Remove") { remove() }.disabled(selection == nil)
                Spacer()
            }

            if !note.isEmpty {
                Text(note).font(.caption).foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }

            // What the machine did about the picking, one line each. A clone takes minutes and a
            // deletion cannot be undone, so neither gets to happen behind a spinner.
            ForEach(Array(sync.steps.enumerated()), id: \.offset) { _, step in
                switch step {
                case .added(let project, let path):
                    Text("Set up \(project) in \(path)").font(.caption2).foregroundStyle(.secondary)
                case .removed(let project, let path):
                    Text("Removed \(project) — deleted \(path)").font(.caption2).foregroundStyle(.secondary)
                case .forgotten(let project, let path):
                    Text("Dropped \(project) — \(path) was already gone")
                        .font(.caption2).foregroundStyle(.secondary)
                case .linkedWorktreeDropped(let project, let path):
                    Text("Dropped \(project) — \(path) is not a repository of its own, so nothing on disk was touched")
                        .font(.caption2).foregroundStyle(.secondary)
                case .refused(let project, let reason):
                    Text("Left \(project) alone: \(reason)").font(.caption2).foregroundStyle(.orange)
                case .declined(let project, let paths):
                    // Not orange: nothing went wrong and there is nothing to fix. The unticking
                    // still stands, so say it will ask again rather than leave it reading as a
                    // wish that was quietly dropped.
                    Text("Kept \(project) — you chose not to delete \(paths.joined(separator: ", ")). It will ask again.")
                        .font(.caption2).foregroundStyle(.secondary)
                case .partiallyRemoved(let project, let removed, let reason):
                    // Named in full: this is the one message that reports destruction the operator
                    // did not ask about and cannot undo.
                    Text("\(project): stopped after deleting \(removed.joined(separator: ", ")) — \(reason)")
                        .font(.caption2).foregroundStyle(.red)
                case .failed(let project, let reason):
                    Text("\(project): \(reason)").font(.caption2).foregroundStyle(.red)
                case .nowhereToPut(let projects, let location):
                    // Orange rather than red: nothing is broken and nothing was lost — there is a
                    // setting to fill in, and the message says where.
                    Text(
                        "Nothing was set up for \(projects.joined(separator: ", ")): this machine "
                            + "has no checkouts folder. Choose one on \(location)."
                    )
                    .font(.caption2).foregroundStyle(.orange)
                }
            }
            if sync.running {
                Text("Setting up what you picked…").font(.caption2).foregroundStyle(.secondary)
            }

            Text(
                offers.isEmpty
                    // The empty menu is the question "where is my project" waiting to happen, so it
                    // answers it in the place where the answer would be
                    ? "The worker only ever binds a repository listed here. A project joins this list once workers are enabled on it and it names a repository — and drops off it again once this machine has its checkout."
                    : "The worker only ever binds a repository listed here."
            )
            .font(.caption)
            .foregroundStyle(.secondary)
            .fixedSize(horizontal: false, vertical: true)
        }
        .onAppear(perform: load)
    }

    // Opened rather than embedded, and with the worker's own id so the screen is about THIS
    // machine. The app knows the board's address from the worker it is already reading.
    private func openPicker() {
        guard let config = model.config else { return }
        let board = BoardURL.normalise(config.apiUrl)
        let workerId = (try? IdentityFile(path: IdentityFile.defaultPath()).read())?.workerId ?? ""
        guard !workerId.isEmpty, let url = URL(string: "\(board)/settings/workers/\(workerId)/projects")
        else {
            error = "This machine has no identity yet, so there is no list to show."
            return
        }
        NSWorkspace.shared.open(url)
    }

    // What the worker says this machine could serve and has no checkout of. The app asks nobody
    // else: it holds no board credential, and the worker is already answering this question.
    private var offers: [ProjectOffer] { model.config?.offers ?? [] }

    private func load() {
        do {
            paths = try file.read()
            error = nil
        } catch {
            self.error = "Could not read repos.json: \(error.localizedDescription)"
        }
    }

    // The same two steps onboarding takes for the first project — clone it, then grant it — with
    // the same refusal when the checkout cannot be pushed to.
    private func addFromBoard(_ offer: ProjectOffer) {
        let state = Onboarding.load()
        guard !state.checkoutsFolder.isEmpty else {
            error = "This machine has no checkouts folder yet. Finish connecting it first."
            return
        }

        busy = true
        note = "Cloning \(offer.repositoryUrl)…"
        error = nil

        let setup = ProjectSetup(
            clone: WorkerProcess.cloneStep(
                tools: state,
                githubToken: WorkerProcess.githubToken(
                    account: (try? GithubAccountFile(path: GithubAccountFile.defaultPath()).read()) ?? "",
                    tools: state)),
            repos: file)

        // Off the main actor: a clone of a large repository would otherwise freeze the window, and
        // the operator would be looking at a hung app rather than a running git.
        Task.detached {
            let result = setup.add(offer, parent: state.checkoutsFolder)
            await MainActor.run {
                busy = false
                switch result {
                case .success(let path):
                    note = "\(offer.label) is set up in \(path). The worker picks it up on its next poll."
                    load()
                case .failure(.clone(let reason)), .failure(.grant(let reason)):
                    note = ""
                    error = reason
                }
            }
        }
    }

    // A folder picker is the only way in, matching repos.ts: a path the operator did not choose
    // from disk is exactly what the allowlist exists to refuse. A linked worktree is refused too
    // (BP-505): it sits right beside its checkout, in the same folder this picker opens on, and
    // granting one here is the likeliest way it ends up stuck in the allowlist later.
    private func add() {
        let panel = NSOpenPanel()
        panel.canChooseDirectories = true
        panel.canChooseFiles = false
        panel.allowsMultipleSelection = false
        guard panel.runModal() == .OK, let path = panel.url?.path else { return }

        let tools = Onboarding.load()
        Task.detached {
            let verdict = CheckoutGrant.check(path: path) { args, cwd in
                WorkerProcess.git(args, cwd: cwd, tools: tools)
            }
            await MainActor.run {
                switch verdict {
                case .allowed:
                    save(paths.contains(path) ? paths : paths + [path])
                case .refused(let reason):
                    error = reason
                }
            }
        }
    }

    private func remove() {
        guard let selection else { return }
        save(paths.filter { $0 != selection })
    }

    private func save(_ next: [String]) {
        do {
            try file.write(next)
            paths = next
            selection = nil
            error = nil
        } catch {
            self.error = "Could not write repos.json: \(error.localizedDescription)"
        }
    }
}

private struct ProjectsTab: View {
    let model: AppModel

    private var projects: [ProjectConfig] { model.config?.projects ?? [] }
    private var ready: Int { projects.filter { $0.claimState == .ready }.count }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 20) {
                VStack(alignment: .leading, spacing: 8) {
                    HStack {
                        Text("Projects").font(.headline)
                        Spacer()
                        if !projects.isEmpty {
                            Text("\(ready) of \(projects.count) ready").font(.caption).foregroundStyle(.secondary)
                        }
                    }
                    if projects.isEmpty {
                        Text("No project bound yet.").foregroundStyle(.secondary)
                    } else {
                        VStack(spacing: 0) {
                            ForEach(Array(projects.enumerated()), id: \.element.project) { index, project in
                                if index > 0 { Divider() }
                                ProjectRow(project: project)
                            }
                        }
                        .background(.quaternary.opacity(0.4), in: RoundedRectangle(cornerRadius: 10))
                    }
                    // One row per bound project: these settings describe a repository, so a machine
                    // serving two projects genuinely has two answers.
                    Text("Policy comes from each project's own settings — Settings → Workers on that project.")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
                CheckoutsSection(model: model)
            }
            .padding(20)
        }
    }
}

private struct ProjectRow: View {
    let project: ProjectConfig
    @State private var expanded = false

    private var blocked: String { project.blocked ?? "" }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Button { expanded.toggle() } label: {
                HStack(spacing: 10) {
                    Text(project.key ?? "—")
                        .font(.caption.weight(.medium))
                        .frame(minWidth: 34)
                        .padding(.horizontal, 6).padding(.vertical, 2)
                        .background(Brand.blue.opacity(0.15), in: RoundedRectangle(cornerRadius: 6))
                        .foregroundStyle(Brand.actionBlue)
                    Text(project.name ?? project.label).lineLimit(1)
                    Spacer()
                    // The answer to "why is this machine sitting on a project and doing nothing",
                    // which the worker has served since BP-379 and nothing here showed (BP-512).
                    // Coloured dot, neutral text: the status colours alone do not reach contrast on
                    // their own tint in light mode.
                    switch project.claimState {
                    case .ready: StatePill(text: "Ready", color: .green)
                    case .holding: StatePill(text: project.heldAgents.count == 1 ? "Holding an agent" : "Holding \(project.heldAgents.count) agents", color: .yellow)
                    case .notClaiming: StatePill(text: "Not claiming", color: .orange)
                    }
                    Image(systemName: "chevron.right")
                        .font(.caption2).foregroundStyle(.secondary)
                        .rotationEffect(.degrees(expanded ? 90 : 0))
                        .accessibilityHidden(true)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityValue(expanded ? "expanded" : "collapsed")
            .accessibilityHint("Shows this project's base branch, models and diff limit")

            if !blocked.isEmpty {
                HStack(alignment: .firstTextBaseline, spacing: 5) {
                    Image(systemName: "exclamationmark.triangle.fill").font(.caption2).foregroundStyle(.orange)
                        .accessibilityHidden(true)
                    Text(blocked).font(.caption).foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
                .padding(.top, 4)
            }
            if !project.heldAgents.isEmpty {
                VStack(alignment: .leading, spacing: 4) {
                    ForEach(Array(project.heldAgents.enumerated()), id: \.offset) { _, held in
                        HStack(alignment: .firstTextBaseline, spacing: 5) {
                            Image(systemName: "pause.circle.fill").font(.caption2).foregroundStyle(.yellow)
                                .accessibilityHidden(true)
                            Text("\(held.agent) is held: \(held.reason).\(held.lifts.map { " \($0)" } ?? "")").font(.caption).foregroundStyle(.secondary)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                    }
                    if project.heldAgents.contains(where: { $0.lifts == nil }) {
                        Text("A held agent's tasks wait in their column until the project's commands, repositories or base branch change, or the agent's gates do; a day at most, or until the worker restarts.")
                            .font(.caption2).foregroundStyle(.secondary)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
                .padding(.top, 4)
            }
            if expanded {
                VStack(spacing: 4) {
                    LabeledContent("Base branch", value: project.baseBranch)
                    LabeledContent("Model", value: project.model)
                    LabeledContent("Review model", value: project.reviewModel)
                    LabeledContent("Max diff lines", value: "\(project.maxDiffLines)")
                }
                .font(.callout)
                .padding(.top, 8)
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 10)
    }
}

private struct AdvancedTab: View {
    let model: AppModel

    @State private var stateDirectory = StateDirectory.resolve()
    @State private var startsAtLogin = LoginItem.isRegistered
    @State private var loginItemNote = ""

    var body: some View {
        Form {
            // Here rather than in the panel footer, where it cost attention every time somebody
            // opened the panel to buy nothing after the first day. Preferences works as a home only
            // because it is reachable at any time — this control began life in the first-run view,
            // which is shown until setup finishes and never again, so it was offered exactly once,
            // before anything worked. Any transient location reintroduces that.
            //
            // On this pane specifically because the state directory below explains what a login-item
            // launch does to the environment, which is the same fact from the other side.
            // Swift 6.3.3 quirk: passing `setLoginItem` here as a method reference crashes IRGen
            // emitting the actor-hopping thunk. The closure is not style.
            Section("Startup") {
                Toggle("Start at login", isOn: Binding(get: { startsAtLogin }, set: { setLoginItem($0) }))
                    .help("Opens this app when you log in, which starts the worker with it.")
                if !loginItemNote.isEmpty {
                    Text(loginItemNote).font(.caption).foregroundStyle(.secondary)
                }
                LabeledContent("Task timeout",
                               value: model.config?.projects.first.map { "\($0.taskTimeoutMs / 1000)s" } ?? "—")
            }

            Section("Files") {
                LabeledContent("State folder") {
                    HStack {
                        Text(stateDirectory).lineLimit(1).truncationMode(.head)
                        Button("Choose…") { choose() }
                    }
                }
                PathRow(label: "Socket", path: SocketClient.socketPath(in: stateDirectory))
                PathRow(label: "Allowlist", path: ReposFile.path(in: stateDirectory))
            }

            Text("Where the worker keeps its socket. Launched from Finder or a login item this app "
                 + "inherits no environment, so CP_STATE_DIR is not visible to it — set it here.")
                .font(.caption)
                .foregroundStyle(.secondary)
        }
        .formStyle(.grouped)
        // Re-read rather than trust the last value: this can also be changed in System Settings
        .onAppear { startsAtLogin = LoginItem.isRegistered }
    }

    private func setLoginItem(_ wanted: Bool) {
        do {
            if wanted {
                try LoginItem.register()
            } else {
                try LoginItem.unregister()
            }
            loginItemNote = LoginItem.statusDescription
        } catch {
            loginItemNote = error.localizedDescription
        }
        // From the system, not from what was asked for — registering can land on "requires approval",
        // and the toggle then has to go back rather than claim something that did not happen
        startsAtLogin = LoginItem.isRegistered
    }

    private func choose() {
        let panel = NSOpenPanel()
        panel.canChooseDirectories = true
        panel.canChooseFiles = false
        panel.allowsMultipleSelection = false
        panel.directoryURL = URL(fileURLWithPath: stateDirectory)
        guard panel.runModal() == .OK, let path = panel.url?.path else { return }
        StateDirectory.set(path)
        stateDirectory = path
        model.reconnect()
    }
}

private struct PathRow: View {
    let label: String
    let path: String

    var body: some View {
        LabeledContent(label) {
            HStack(spacing: 6) {
                Text(path)
                    .font(.system(size: 12, design: .monospaced))
                    .lineLimit(1).truncationMode(.head)
                    .textSelection(.enabled)
                Button {
                    NSPasteboard.general.clearContents()
                    NSPasteboard.general.setString(path, forType: .string)
                } label: {
                    Image(systemName: "doc.on.doc")
                }
                .buttonStyle(.borderless)
                .accessibilityLabel("Copy \(label.lowercased()) path")
                .help("Copy")
            }
        }
    }
}
