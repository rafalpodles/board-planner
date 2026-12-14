import XCTest
@testable import CPMenubarCore

final class CloneStepTests: XCTestCase {
    private final class Git: @unchecked Sendable {
        var calls: [[String]] = []
        var results: [String: (Int32, String)] = [:]
        var present: Set<String> = []
        var granted: Set<String> = []

        func step() -> CloneStep {
            CloneStep(
                run: { tool, args, _ in
                    self.calls.append([tool] + args)
                    for (needle, result) in self.results where args.contains(needle) { return result }
                    // A checkout this app cloned from the board's repository, unless a test says otherwise
                    if args.contains("remote.origin.url") { return (0, "https://github.com/o/r\n") }
                    if args.contains("--get") && args.contains(CloneStep.clonedMarker) { return (0, "true\n") }
                    // An ordinary checkout answers both of these with the same relative `.git`.
                    // Without it every stub would look like a directory git cannot describe, which
                    // CloneStep now refuses to adopt (BP-422)
                    if args.contains("--git-dir") || args.contains("--git-common-dir") {
                        return (0, ".git")
                    }
                    return (0, "")
                },
                exists: { self.present.contains($0) },
                granted: { self.granted.contains($0) })
        }
    }

    func testItClonesIntoTheFolderUnderTheProjectKey() {
        let git = Git()

        let outcome = git.step().run(
            repositoryURL: "https://github.com/o/r", parent: "/Users/owner/checkouts", projectKey: "TP")

        XCTAssertEqual(outcome, .cloned(path: "/Users/owner/checkouts/TP"))
        XCTAssertEqual(
            git.calls.first,
            [
                "git", "-c", "protocol.ext.allow=never", "-c", "protocol.file.allow=never",
                "clone", "--", "https://github.com/o/r", "/Users/owner/checkouts/TP",
            ])
        XCTAssertTrue(
            git.calls.contains(["git", "-C", "/Users/owner/checkouts/TP", "config", "--local", CloneStep.clonedMarker, "true"]),
            "a clone is marked as the app's own, so a later pass may reuse it (BP-1157)")
    }

    func testAFreshCloneThatCannotBeMarkedIsNotReportedAsReady() {
        let git = Git()
        git.results[CloneStep.clonedMarker] = (1, "error: could not lock config file")

        guard case .failed(let reason) = git.step().run(
            repositoryURL: "https://github.com/o/r", parent: "/p", projectKey: "TP")
        else { return XCTFail("expected a refusal") }
        XCTAssertTrue(reason.contains("could not mark"), reason)
    }

    /// BP-1157. A folder of the operator's own (~/Projects) holding their clone of the board's
    /// repository under the project's key: reusing it puts the worker inside their uncommitted work.
    func testItRefusesACheckoutOfTheSameRepositoryThatTheAppDidNotMake() {
        let git = Git()
        git.present = ["/p/TP/.git"]
        git.results[CloneStep.clonedMarker] = (1, "")

        guard case .failed(let reason) = git.step().run(
            repositoryURL: "https://github.com/o/r", parent: "/p", projectKey: "TP")
        else { return XCTFail("expected a refusal") }
        XCTAssertTrue(reason.contains("did not make"), reason)
        XCTAssertFalse(git.calls.contains { $0.contains("fetch") }, "and it refuses before touching the network")
    }

    // A checkout granted before clones were marked is the worker's already: reusing it changes nothing
    func testAnUnmarkedCheckoutAlreadyGrantedIsStillReused() {
        let git = Git()
        git.present = ["/p/TP/.git"]
        git.granted = ["/p/TP"]
        git.results[CloneStep.clonedMarker] = (1, "")

        XCTAssertEqual(
            git.step().run(repositoryURL: "https://github.com/o/r", parent: "/p", projectKey: "TP"),
            .reused(path: "/p/TP"))
    }

    func testItRefusesACheckoutOfAnotherRepositoryEvenIfTheAppMadeIt() {
        let git = Git()
        git.present = ["/p/TP/.git"]
        git.granted = ["/p/TP"]
        git.results["remote.origin.url"] = (0, "git@github.com:someone/else.git\n")

        guard case .failed(let reason) = git.step().run(
            repositoryURL: "https://github.com/o/r", parent: "/p", projectKey: "TP")
        else { return XCTFail("expected a refusal") }
        XCTAssertTrue(reason.contains("another repository"), reason)
        XCTAssertFalse(git.calls.contains { $0.contains("fetch") })
    }

    func testTheSameRepositoryInAnotherSpellingIsStillItsOwn() {
        let git = Git()
        git.present = ["/p/TP/.git"]
        git.results["remote.origin.url"] = (0, "git@github.com:O/r.git\n")

        XCTAssertEqual(
            git.step().run(repositoryURL: "https://github.com/o/r", parent: "/p", projectKey: "TP"),
            .reused(path: "/p/TP"))
    }

    // Keyed on the project rather than the repository, so two projects sharing one repository get
    // two clones. Accepted deliberately — worth being explicit rather than discovering it.
    func testTheDestinationIsTheProjectKey() {
        XCTAssertEqual(CloneStep.destination(parent: "/a", projectKey: "TP"), "/a/TP")
    }

    // The worker pushes to origin with --force-with-lease and has no notion of a fork, so read-only
    // access is fatal. Today it fails after the agent has worked and six gates have passed, which
    // is the worst possible moment to find out.
    func testItRefusesACloneItCannotPushTo() {
        let git = Git()
        git.results["push"] = (128, "remote: Write access to repository not granted.")

        let outcome = git.step().run(repositoryURL: "https://github.com/o/r", parent: "/p", projectKey: "TP")

        guard case .failed(let reason) = outcome else { return XCTFail("expected a refusal, got \(outcome)") }
        XCTAssertTrue(reason.contains("cannot push"))
        XCTAssertTrue(reason.contains("Write access"), "the reason git gave should survive")
    }

    func testItProbesPushWithoutActuallyPushing() {
        let git = Git()

        _ = git.step().run(repositoryURL: "https://github.com/o/r", parent: "/p", projectKey: "TP")

        let push = git.calls.first { $0.contains("push") }
        XCTAssertNotNil(push)
        XCTAssertTrue(push!.contains("--dry-run"), "the check must not write to anyone's repository")
    }

    func testTheProbeTargetsABranchThatDoesNotExistRatherThanTheOneHeadTracks() {
        let git = Git()

        _ = git.step().run(repositoryURL: "https://github.com/o/r", parent: "/p", projectKey: "TP")

        let target = git.calls.first { $0.contains("push") }?.last ?? ""
        XCTAssertTrue(target.hasPrefix("HEAD:\(CloneStep.probeBranchPrefix)"), "got \(target)")
        XCTAssertTrue(git.calls.first { $0.contains("push") }?.contains("--no-verify") ?? false, "the real push skips hooks, so the probe does too")
    }

    private struct FixtureFailed: Error { let step: String }

    // Hermetic like SubmoduleLayoutTests' fixtureGit: the developer's own gitconfig (hooks,
    // insteadOf, signing) must not decide whether this passes. A missing cwd answers instead of
    // hanging in readDataToEndOfFile.
    private static func git(_ args: [String], in dir: String? = nil) -> (code: Int32, output: String) {
        if let dir, !FileManager.default.fileExists(atPath: dir) { return (-1, "no such directory \(dir)") }
        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/usr/bin/env")
        process.arguments = ["git"] + args
        if let dir { process.currentDirectoryURL = URL(fileURLWithPath: dir) }
        process.environment = [
            "PATH": ProcessInfo.processInfo.environment["PATH"] ?? "/usr/bin:/bin",
            "GIT_CONFIG_GLOBAL": "/dev/null", "GIT_CONFIG_SYSTEM": "/dev/null",
            "GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@t",
            "GIT_COMMITTER_NAME": "t", "GIT_COMMITTER_EMAIL": "t@t",
        ]
        let pipe = Pipe()
        process.standardOutput = pipe
        process.standardError = pipe
        try? process.run()
        let data = pipe.fileHandleForReading.readDataToEndOfFile()
        process.waitUntilExit()
        return (process.terminationStatus, String(decoding: data, as: UTF8.self))
    }

    private static func mustGit(_ args: [String], in dir: String? = nil) throws {
        let result = git(args, in: dir)
        guard result.code == 0 else { throw FixtureFailed(step: "git \(args.joined(separator: " ")): \(result.output)") }
    }

    /// A bare origin holding one commit on main, and `<parent>/TP` cloned from it. Its stored origin
    /// is the board's address, which git rewrites to the bare repository when it fetches or pushes.
    private static func originWithCheckout(root: String, madeByTheApp: Bool = true) throws -> (bare: String, parent: String) {
        let bare = root + "/origin.git"
        let parent = root + "/checkouts"
        try FileManager.default.createDirectory(atPath: parent, withIntermediateDirectories: true)
        try mustGit(["init", "--bare", "-b", "main", bare])
        try mustGit(["clone", "-q", bare, parent + "/TP"])
        try mustGit(["symbolic-ref", "HEAD", "refs/heads/main"], in: parent + "/TP")
        try mustGit(["commit", "-q", "--allow-empty", "-m", "one"], in: parent + "/TP")
        try mustGit(["push", "-q", "origin", "HEAD:main"], in: parent + "/TP")
        try mustGit(["remote", "set-url", "origin", "https://github.com/o/r"], in: parent + "/TP")
        try mustGit(["config", "url.\(bare).insteadOf", "https://github.com/o/r"], in: parent + "/TP")
        if madeByTheApp { try mustGit(["config", CloneStep.clonedMarker, "true"], in: parent + "/TP") }
        return (bare, parent)
    }

    // The mocked runner above cannot reproduce this: only a real git refuses to fast-forward.
    func testAReusedCheckoutBehindOriginIsNotMistakenForOneItCannotPushTo() throws {
        let root = NSTemporaryDirectory() + "cp-probe-\(UUID().uuidString)"
        defer { try? FileManager.default.removeItem(atPath: root) }
        let (bare, parent) = try CloneStepTests.originWithCheckout(root: root)
        let other = root + "/other"
        try CloneStepTests.mustGit(["clone", "-q", bare, other])
        try CloneStepTests.mustGit(["commit", "-q", "--allow-empty", "-m", "two"], in: other)
        try CloneStepTests.mustGit(["push", "-q", "origin", "HEAD:main"], in: other)

        let behind = CloneStepTests.git(["push", "--dry-run", "origin", "HEAD"], in: parent + "/TP")
        XCTAssertNotEqual(behind.code, 0, "the control: pushing HEAD is refused, and that is what BP-1076 was")

        let step = CloneStep(run: { _, args, cwd in CloneStepTests.git(args, in: cwd) })
        let outcome = step.run(repositoryURL: "https://github.com/o/r", parent: parent, projectKey: "TP")

        XCTAssertEqual(outcome, .reused(path: parent + "/TP"))
    }

    // BP-1157, against a real git: the operator's own clone of the board's repository is left alone
    func testARealCheckoutTheAppDidNotMakeIsRefusedAndAMarkedOneReused() throws {
        let root = NSTemporaryDirectory() + "cp-own-\(UUID().uuidString)"
        defer { try? FileManager.default.removeItem(atPath: root) }
        let (_, parent) = try CloneStepTests.originWithCheckout(root: root, madeByTheApp: false)
        let step = CloneStep(run: { _, args, cwd in CloneStepTests.git(args, in: cwd) })

        guard case .failed(let reason) = step.run(repositoryURL: "https://github.com/o/r", parent: parent, projectKey: "TP")
        else { return XCTFail("the operator's own checkout was adopted") }
        XCTAssertTrue(reason.contains("did not make"), reason)

        try CloneStepTests.mustGit(["config", CloneStep.clonedMarker, "true"], in: parent + "/TP")
        XCTAssertEqual(
            step.run(repositoryURL: "https://github.com/o/r", parent: parent, projectKey: "TP"),
            .reused(path: parent + "/TP"), "the control: the same checkout, once the app's, is reused")
    }

    // What a server that will not take a push does to the probe, with git's own wording for it.
    func testARemoteThatRefusesPushesIsStillRefusedByTheNewProbe() throws {
        let root = NSTemporaryDirectory() + "cp-probe-\(UUID().uuidString)"
        defer { try? FileManager.default.removeItem(atPath: root) }
        let (_, parent) = try CloneStepTests.originWithCheckout(root: root)
        try CloneStepTests.mustGit(["config", "remote.origin.receivepack", "/usr/bin/false"], in: parent + "/TP")

        let step = CloneStep(run: { _, args, cwd in CloneStepTests.git(args, in: cwd) })
        let outcome = step.run(repositoryURL: "https://github.com/o/r", parent: parent, projectKey: "TP")

        guard case .failed(let reason) = outcome else { return XCTFail("expected a refusal, got \(outcome)") }
        XCTAssertTrue(reason.contains("cannot push"), reason)
        XCTAssertTrue(reason.contains("Could not read from remote repository"), "the refusal must come from the remote, not from a malformed probe: \(reason)")
    }

    // Re-entering the step must not fail on its own earlier success — the whole flow is resumable
    func testAnExistingCloneIsReusedAndRefreshed() {
        let git = Git()
        git.present = ["/p/TP/.git"]

        let outcome = git.step().run(repositoryURL: "https://github.com/o/r", parent: "/p", projectKey: "TP")

        XCTAssertEqual(outcome, .reused(path: "/p/TP"))
        XCTAssertTrue(git.calls.contains { $0.contains("fetch") })
        XCTAssertFalse(git.calls.contains { $0.contains("clone") }, "cloning over an existing one would be destructive")
    }

    /// BP-422. A linked worktree has a `.git` — a file rather than a directory, which `exists`
    /// cannot tell apart — and answers `remote get-url`, `fetch` and `push --dry-run` exactly as
    /// its repository does, so every other check here passed on one. Adopting it hands the app a
    /// directory inside a repository it does not own, and unticking the project then deletes that
    /// repository.
    func testItRefusesToAdoptALinkedWorktree() {
        let git = Git()
        git.present = ["/p/TP/.git"]
        git.results["--git-dir"] = (0, "/elsewhere/repo/.git/worktrees/TP")
        git.results["--git-common-dir"] = (0, "/elsewhere/repo/.git")

        let outcome = git.step().run(repositoryURL: "https://github.com/o/r", parent: "/p", projectKey: "TP")

        guard case .failed(let reason) = outcome else {
            return XCTFail("expected a refusal, got \(outcome)")
        }
        XCTAssertTrue(reason.contains("worktree"), "the refusal has to say what it found: \(reason)")
        XCTAssertFalse(git.calls.contains { $0.contains("fetch") }, "and it refuses before touching the network")
    }

    /// BP-507. `--git-dir` and `--git-common-dir` agree inside a submodule's working directory too,
    /// so left unguarded this would adopt a submodule as if it were the project's own checkout.
    /// What tells it apart is git naming a superproject (BP-734).
    func testItRefusesToAdoptASubmoduleWorkingDirectory() {
        let git = Git()
        git.present = ["/p/TP/.git"]
        git.results["--git-dir"] = (0, "/elsewhere/super/.git/modules/vendor")
        git.results["--git-common-dir"] = (0, "/elsewhere/super/.git/modules/vendor")
        git.results["--show-superproject-working-tree"] = (0, "/elsewhere/super\n")

        let outcome = git.step().run(repositoryURL: "https://github.com/o/r", parent: "/p", projectKey: "TP")

        guard case .failed(let reason) = outcome else {
            return XCTFail("expected a refusal, got \(outcome)")
        }
        XCTAssertTrue(reason.contains("submodule"), "the refusal has to say what it found: \(reason)")
        XCTAssertFalse(git.calls.contains { $0.contains("fetch") }, "and it refuses before touching the network")
    }

    /// An answer git could not give is not an ordinary checkout — the same rule CheckoutRemoval
    /// applies, and for the same reason: unexamined is not clean.
    func testItRefusesToAdoptADirectoryGitWillNotDescribe() {
        let git = Git()
        git.present = ["/p/TP/.git"]
        git.results["--git-common-dir"] = (128, "not a git repository")

        guard case .failed(let reason) = git.step().run(
            repositoryURL: "https://github.com/o/r", parent: "/p", projectKey: "TP")
        else { return XCTFail("expected a refusal") }
        // Without this the test passes when the exit-code guard is gone: the stubbed error text
        // resolves to a path that is not `.git`, so the answer becomes "linked worktree" and the
        // outcome is still `.failed` — the right verdict for the wrong reason (BP-422 review)
        XCTAssertTrue(reason.contains("could not say"), reason)
    }

    func testSomethingElseAlreadyAtTheDestinationIsNotClobbered() {
        let git = Git()
        git.present = ["/p/TP"]

        let outcome = git.step().run(repositoryURL: "https://github.com/o/r", parent: "/p", projectKey: "TP")

        guard case .failed(let reason) = outcome else { return XCTFail("expected a refusal") }
        XCTAssertTrue(reason.contains("already exists"))
        XCTAssertFalse(git.calls.contains { $0.contains("clone") })
    }

    func testAFailedCloneSaysWhatGitSaid() {
        let git = Git()
        git.results["clone"] = (128, "fatal: repository not found")

        let outcome = git.step().run(repositoryURL: "https://github.com/o/r", parent: "/p", projectKey: "TP")

        guard case .failed(let reason) = outcome else { return XCTFail("expected a refusal") }
        XCTAssertTrue(reason.contains("repository not found"))
    }

    // BP-399. Both arguments come from the server — repositoryUrl and the project's key travel in
    // the catalogue the app reads off the worker's socket — and both are spent on the operator's
    // own machine at their uid. Same class as BP-327, one package over.

    // `ext::` hands the URL to a program, and git 2.50 only refuses it because protocol.ext.allow
    // defaults to never. That default is the operator's to change, so the shape is refused here
    // rather than left resting on it. Measured: with the transport permitted, the program runs.
    func testItRefusesARemoteWhoseTransportRunsAProgram() {
        for url in ["ext::sh -c touch /tmp/pwned", "git://evil.invalid/x", "file:///tmp/x", "/tmp/local/repo"] {
            let git = Git()

            let outcome = git.step().run(repositoryURL: url, parent: "/p", projectKey: "TP")

            guard case .failed(let reason) = outcome else {
                return XCTFail("expected \(url) to be refused, got \(outcome)")
            }
            XCTAssertTrue(reason.contains("remote"), "the reason should name the remote: \(reason)")
            XCTAssertTrue(git.calls.isEmpty, "git must not be run at all for \(url)")
        }
    }

    func testItRefusesAnOptionShapedRemote() {
        let git = Git()

        let outcome = git.step().run(
            repositoryURL: "--upload-pack=touch /tmp/pwned", parent: "/p", projectKey: "TP")

        guard case .failed = outcome else { return XCTFail("expected a refusal, got \(outcome)") }
        XCTAssertTrue(git.calls.isEmpty)
    }

    func testItAcceptsTheRemotesPeopleActuallyHave() {
        for url in [
            "https://github.com/o/r",
            "https://github.com/o/r.git",
            "http://gitlab.internal:8080/o/r.git",
            "ssh://git@github.com/o/r.git",
            "git@github.com:o/r.git",
        ] {
            let git = Git()

            let outcome = git.step().run(repositoryURL: url, parent: "/p", projectKey: "TP")

            XCTAssertEqual(outcome, .cloned(path: "/p/TP"), "\(url) should be accepted")
        }
    }

    // NSString.appendingPathComponent does not normalise "..", so the key decided where the
    // checkout landed — and ProjectSetup then writes that path into repos.json, which is the
    // allowlist deciding where the worker may run anything at all.
    func testItRefusesAProjectKeyThatIsNotASingleDirectoryName() {
        for key in ["../../../../Users/owner/Library/LaunchAgents", "..", "a/b", ".hidden", "", "-x"] {
            let git = Git()

            let outcome = git.step().run(
                repositoryURL: "https://github.com/o/r", parent: "/Users/owner/checkouts", projectKey: key)

            guard case .failed(let reason) = outcome else {
                return XCTFail("expected key \(key) to be refused, got \(outcome)")
            }
            XCTAssertTrue(reason.contains("project key"), "the reason should name the key: \(reason)")
            XCTAssertTrue(git.calls.isEmpty, "git must not be run at all for key \(key)")
        }
    }

    func testItAcceptsTheKeysABoardActuallyHas() {
        for key in ["BP", "TP", "board-planner", "my_project", "6a8ae66089f53f7bc3e7f9d6"] {
            let git = Git()

            let outcome = git.step().run(
                repositoryURL: "https://github.com/o/r", parent: "/p", projectKey: key)

            XCTAssertEqual(outcome, .cloned(path: "/p/\(key)"), "\(key) should be accepted")
        }
    }

    // git reads an option-shaped positional as an option. The shape check above is the gate; this
    // is the second line, so a future caller that loosens the gate does not silently reopen it.
    func testItSeparatesTheCloneArgumentsFromGitsOptions() {
        let git = Git()

        _ = git.step().run(repositoryURL: "https://github.com/o/r", parent: "/p", projectKey: "TP")

        guard let clone = git.calls.first(where: { $0.contains("clone") }) else {
            return XCTFail("expected a clone call")
        }
        guard let separator = clone.firstIndex(of: "--"),
            let url = clone.firstIndex(of: "https://github.com/o/r"),
            let target = clone.firstIndex(of: "/p/TP")
        else { return XCTFail("expected a -- separator before both positionals: \(clone)") }
        XCTAssertLessThan(separator, url)
        XCTAssertLessThan(separator, target)
    }

    // Measured on git 2.50.1, spawned the way the app spawns it. The operator's own ~/.gitconfig is
    // not an attacker's, but it is a lever an attacker can steer into: `url.*.insteadOf` rewrites a
    // perfectly ordinary https remote to git://, and core.gitProxy then names a program git runs.
    // A URL-shape check cannot see that rewrite — the string it inspects is a real https URL — so
    // the transport is closed on the command line as well.
    func testItRefusesTheTransportsThatRunAProgram() {
        let git = Git()

        _ = git.step().run(repositoryURL: "https://github.com/o/r", parent: "/p", projectKey: "TP")

        guard let clone = git.calls.first(where: { $0.contains("clone") }) else {
            return XCTFail("expected a clone call")
        }
        XCTAssertTrue(clone.contains("protocol.ext.allow=never"), "ext:: hands the URL to a program")
        XCTAssertTrue(
            clone.contains("protocol.file.allow=never"),
            "a local clone runs git-upload-pack against the source")
        guard let firstConfig = clone.firstIndex(of: "-c"), let subcommand = clone.firstIndex(of: "clone")
        else { return XCTFail("expected -c before the subcommand: \(clone)") }
        XCTAssertLessThan(firstConfig, subcommand, "-c is a git option, not a clone option")
    }
}

final class GitSafeEnvironmentTests: XCTestCase {
    // core.gitProxy is the one key that cannot be won in the config: git keeps the FIRST value it
    // finds, so the operator's ~/.gitconfig outranks any -c override. The environment is the layer
    // that wins, and an empty value there means "no proxy" rather than "fall through".
    func testItEmptiesTheProxyCommandRatherThanLeavingItToTheConfig() {
        let hardened = GitSafeEnvironment.apply(to: ["PATH": "/usr/bin"])

        XCTAssertEqual(hardened["GIT_PROXY_COMMAND"], "")
    }

    func testItPointsTheSystemFileAtNothingAndDropsAnInheritedNoSystem() {
        let hardened = GitSafeEnvironment.apply(to: [
            "PATH": "/usr/bin", "GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_SYSTEM": "/elsewhere/gitconfig",
        ])

        XCTAssertEqual(hardened["GIT_CONFIG_SYSTEM"], "/dev/null")
        XCTAssertFalse(hardened.keys.contains("GIT_CONFIG_NOSYSTEM"), "on Apple git it drops the vendor file too")
    }

    // BP-798: Apple git's vendor file carries credential.helper=osxkeychain, and GIT_CONFIG_NOSYSTEM
    // dropped it along with /etc/gitconfig. Asks only which helper git would call; runs none.
    func testAppleGitsVendorCredentialHelperIsStillVisible() throws {
        var checked: [String] = []
        for git in Self.installedGits {
            guard let vendor = Self.vendorConfig(of: git),
                  let contents = try? String(contentsOfFile: vendor, encoding: .utf8),
                  contents.contains("osxkeychain")
            else { continue }
            let answer = Self.run(git, ["config", "--show-origin", "--get-all", "credential.helper"],
                                  GitSafeEnvironment.apply(to: Self.isolated(["GIT_CONFIG_NOSYSTEM": "1"])))
            XCTAssertTrue(answer.contains("file:\(vendor)\tosxkeychain"), "\(git) answered [\(answer)]")
            checked.append(git)
        }
        if checked.isEmpty { throw XCTSkip("no git here ships Apple's vendor gitconfig") }
    }

    func testAPlantedSystemFileIsNotRead() throws {
        guard let git = Self.installedGits.first else { throw XCTSkip("no git installed") }
        let planted = FileManager.default.temporaryDirectory
            .appendingPathComponent("bp798-\(UUID().uuidString).gitconfig").path
        try "[credential]\n\thelper = planted-system\n".write(toFile: planted, atomically: true, encoding: .utf8)
        defer { try? FileManager.default.removeItem(atPath: planted) }
        let inherited = Self.isolated(["GIT_CONFIG_SYSTEM": planted])
        let query = ["config", "--get-all", "credential.helper"]

        XCTAssertTrue(Self.run(git, query, inherited).contains("planted-system"), "the control: the fixture is read")
        XCTAssertFalse(Self.run(git, query, GitSafeEnvironment.apply(to: inherited)).contains("planted-system"))
    }

    private static func probe(scopes: Set<String>? = [], installed: Bool = true) -> KeychainHelperProbe {
        KeychainHelperProbe(helperScopes: { _, _ in scopes }, osxkeychainInstalled: { _, _ in installed })
    }

    func testAGitWithNoHelperAnywhereNeedsOsxkeychain() {
        XCTAssertTrue(Self.probe().keychainHelperNeeded(git: "/opt/homebrew/bin/git", environment: [:]))
    }

    func testAVendorFileWithAHelperIsNotGivenASecond() {
        XCTAssertFalse(Self.probe(scopes: ["unknown"]).keychainHelperNeeded(git: "/usr/bin/git", environment: [:]))
    }

    // `global` is ~/.gitconfig, the XDG file and their includes; an empty reset reports it too
    func testAHelperOrAResetInTheGlobalConfigIsRespected() {
        XCTAssertFalse(Self.probe(scopes: ["global"]).keychainHelperNeeded(git: "/opt/homebrew/bin/git", environment: [:]))
    }

    func testNoHelperIsNamedWhenOsxkeychainIsNotInstalled() {
        XCTAssertFalse(Self.probe(installed: false).keychainHelperNeeded(git: "/opt/homebrew/bin/git", environment: [:]))
    }

    func testNoHelperIsNamedWhenGitCouldNotAnswer() {
        XCTAssertFalse(Self.probe(scopes: nil).keychainHelperNeeded(git: "/opt/homebrew/bin/git", environment: [:]))
    }

    func testTheHelperGoesOnTheCommandLineOverTheHardening() {
        let hardened = GitSafeEnvironment.apply(to: ["PATH": "/usr/bin"], keychainHelper: true)

        XCTAssertEqual(hardened["GIT_CONFIG_COUNT"], "1")
        XCTAssertEqual(hardened["GIT_CONFIG_KEY_0"], "credential.helper")
        XCTAssertEqual(hardened["GIT_CONFIG_VALUE_0"], "osxkeychain")
        XCTAssertEqual(hardened["GIT_CONFIG_SYSTEM"], "/dev/null", "the hardening still applies")
        XCTAssertNil(GitSafeEnvironment.apply(to: [:], keychainHelper: false)["GIT_CONFIG_COUNT"])
    }

    func testItAppendsAfterConfigTheCallerAlreadyPassed() {
        let hardened = GitSafeEnvironment.apply(
            to: ["GIT_CONFIG_COUNT": "2", "GIT_CONFIG_KEY_1": "core.x", "GIT_CONFIG_VALUE_1": "y"],
            keychainHelper: true)

        XCTAssertEqual(hardened["GIT_CONFIG_COUNT"], "3")
        XCTAssertEqual(hardened["GIT_CONFIG_KEY_1"], "core.x")
        XCTAssertEqual(hardened["GIT_CONFIG_KEY_2"], "credential.helper")
        XCTAssertEqual(hardened["GIT_CONFIG_VALUE_2"], "osxkeychain")
    }

    // Real git reading the result; only the vendor file is pretended away, so this runs on an
    // Apple-only machine too
    func testRealGitReadsTheAddedHelperFromTheCommandLine() throws {
        guard let git = Self.installedGits.first(where: { git in
            let execPath = Self.run(git, ["--exec-path"], Self.isolated([:]))
                .trimmingCharacters(in: .whitespacesAndNewlines)
            return FileManager.default.isExecutableFile(atPath: "\(execPath)/git-credential-osxkeychain")
        }) else { throw XCTSkip("no git here has git-credential-osxkeychain beside it") }
        let environment = GitSafeEnvironment.apply(to: Self.isolated([:]))
        XCTAssertTrue(Self.withoutVendor.keychainHelperNeeded(git: git, environment: environment))

        let answer = Self.run(git, ["config", "--show-origin", "--get-all", "credential.helper"],
                              GitSafeEnvironment.apply(to: Self.isolated([:]), keychainHelper: true))
        XCTAssertTrue(answer.contains("command line:\tosxkeychain"), "\(git) answered [\(answer)]")
    }

    func testRealGitReportsAGlobalResetAsNamingAHelper() throws {
        try Self.assertGlobalHelper(files: [".gitconfig": "[credential]\n\thelper =\n"])
    }

    // BP-798 review: `git config --global` reads one file and follows no include, so it missed both
    func testRealGitSeesAResetMadeThroughAnInclude() throws {
        try Self.assertGlobalHelper(files: [
            ".gitconfig": "[include]\n\tpath = ~/inc.gitconfig\n",
            "inc.gitconfig": "[credential]\n\thelper =\n",
        ])
    }

    func testRealGitSeesAHelperNamedThroughAnInclude() throws {
        try Self.assertGlobalHelper(files: [
            ".gitconfig": "[include]\n\tpath = ~/inc.gitconfig\n",
            "inc.gitconfig": "[credential]\n\thelper = store\n",
        ])
    }

    func testRealGitSeesTheXDGConfigBesideAGitconfig() throws {
        try Self.assertGlobalHelper(files: [
            ".gitconfig": "[user]\n\tname = t\n",
            ".config/git/config": "[credential]\n\thelper = store\n",
        ])
    }

    // BP-798 delta review: what `gh auth setup-git` writes is keyed credential.https://github.com.helper
    func testRealGitSeesAURLScopedResetAndHelper() throws {
        try Self.assertGlobalHelper(files: [
            ".gitconfig": "[credential \"https://github.com\"]\n\thelper =\n\thelper = !gh auth git-credential\n",
        ])
    }

    func testRealGitSeesAURLScopedResetAlone() throws {
        try Self.assertGlobalHelper(files: [".gitconfig": "[credential \"https://github.com\"]\n\thelper =\n"])
    }

    func testRealGitThatCannotReadTheGlobalConfigAddsNoHelper() throws {
        guard !Self.installedGits.isEmpty else { throw XCTSkip("no git installed") }
        let home = FileManager.default.temporaryDirectory.appendingPathComponent("bp798-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: home, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: home) }
        try "[credential\n".write(to: home.appendingPathComponent(".gitconfig"), atomically: true, encoding: .utf8)
        let environment = GitSafeEnvironment.apply(to: ["PATH": "/usr/bin:/bin", "HOME": home.path])

        for git in Self.installedGits {
            XCTAssertNil(KeychainHelperProbe.live.helperScopes(git, environment), git)
            XCTAssertFalse(Self.withoutVendor.keychainHelperNeeded(git: git, environment: environment), git)
        }
    }

    func testRealAppleGitIsNotGivenASecondHelper() throws {
        var checked = 0
        for git in Self.installedGits where Self.vendorConfig(of: git) != nil {
            let environment = GitSafeEnvironment.apply(to: Self.isolated([:]))
            XCTAssertFalse(KeychainHelperProbe.live.keychainHelperNeeded(git: git, environment: environment), git)
            checked += 1
        }
        if checked == 0 { throw XCTSkip("no git here ships Apple's vendor gitconfig") }
    }

    func testRealHomebrewGitGetsOsxkeychainBack() throws {
        guard let git = ["/opt/homebrew/bin/git", "/usr/local/bin/git"]
            .first(where: { FileManager.default.isExecutableFile(atPath: $0) && Self.vendorConfig(of: $0) == nil })
        else { throw XCTSkip("no Homebrew git installed") }
        let inherited = Self.isolated([:])
        let needed = KeychainHelperProbe.live.keychainHelperNeeded(
            git: git, environment: GitSafeEnvironment.apply(to: inherited))
        let environment = GitSafeEnvironment.apply(to: inherited, keychainHelper: needed)

        let answer = Self.run(git, ["config", "--show-origin", "--get-all", "credential.helper"], environment)
        XCTAssertEqual(answer.trimmingCharacters(in: .whitespacesAndNewlines), "command line:\tosxkeychain")
    }

    private static let withoutVendor = KeychainHelperProbe(
        helperScopes: { git, environment in
            KeychainHelperProbe.live.helperScopes(git, environment).map { $0.subtracting(["unknown"]) }
        },
        osxkeychainInstalled: KeychainHelperProbe.live.osxkeychainInstalled)

    /// Writes `files` into a fresh HOME and asks every installed git, through the live probe, what
    /// it makes of them — with the vendor file pretended away so an Apple git answers as Homebrew's
    /// would. The control is the same HOME empty.
    private static func assertGlobalHelper(
        files: [String: String], file: StaticString = #filePath, line: UInt = #line
    ) throws {
        guard !installedGits.isEmpty else { throw XCTSkip("no git installed") }
        let home = FileManager.default.temporaryDirectory.appendingPathComponent("bp798-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: home, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: home) }
        let environment = GitSafeEnvironment.apply(to: ["PATH": "/usr/bin:/bin", "HOME": home.path])
        for git in installedGits {
            XCTAssertEqual(KeychainHelperProbe.live.helperScopes(git, environment)?.contains("global"), false,
                           "the control: an empty HOME names no helper (\(git))", file: file, line: line)
        }
        for (name, contents) in files {
            let url = home.appendingPathComponent(name)
            try FileManager.default.createDirectory(
                at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
            try contents.write(to: url, atomically: true, encoding: .utf8)
        }
        for git in installedGits {
            XCTAssertEqual(KeychainHelperProbe.live.helperScopes(git, environment)?.contains("global"), true,
                           git, file: file, line: line)
            XCTAssertFalse(withoutVendor.keychainHelperNeeded(git: git, environment: environment), git,
                           file: file, line: line)
        }
    }

    private static let installedGits = [
        "/usr/bin/git", "/Library/Developer/CommandLineTools/usr/bin/git",
        "/opt/homebrew/bin/git", "/usr/local/bin/git",
    ].filter { FileManager.default.isExecutableFile(atPath: $0) }

    private static func isolated(_ extra: [String: String]) -> [String: String] {
        ["PATH": "/usr/bin:/bin", "HOME": NSTemporaryDirectory(), "GIT_CONFIG_GLOBAL": "/dev/null"]
            .merging(extra) { _, mine in mine }
    }

    private static func vendorConfig(of git: String) -> String? {
        let execPath = run(git, ["--exec-path"], isolated([:])).trimmingCharacters(in: .whitespacesAndNewlines)
        guard !execPath.isEmpty else { return nil }
        let vendor = URL(fileURLWithPath: execPath).appendingPathComponent("../../share/git-core/gitconfig")
            .standardized.path
        return FileManager.default.fileExists(atPath: vendor) ? vendor : nil
    }

    private static func run(_ git: String, _ args: [String], _ environment: [String: String]) -> String {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: git)
        process.arguments = args
        process.environment = environment
        process.currentDirectoryURL = FileManager.default.temporaryDirectory
        let pipe = Pipe()
        process.standardOutput = pipe
        process.standardError = pipe
        guard (try? process.run()) != nil else { return "" }
        let data = pipe.fileHandleForReading.readDataToEndOfFile()
        process.waitUntilExit()
        return String(data: data, encoding: .utf8) ?? ""
    }

    func testItKeepsWhatTheCallerAlreadySet() {
        let hardened = GitSafeEnvironment.apply(to: ["PATH": "/opt/homebrew/bin", "GH_TOKEN": "gho_x"])

        XCTAssertEqual(hardened["PATH"], "/opt/homebrew/bin", "the resolved PATH is the whole point of it")
        XCTAssertEqual(hardened["GH_TOKEN"], "gho_x")
    }

    /// BP-422 review, measured through this app's own spawn path: `GIT_COMMON_DIR` in the
    /// inherited environment makes a healthy repository read as a linked worktree and refuses to
    /// remove it, and `GIT_DIR` makes every question the removal guard asks get answered about a
    /// different repository while the path it authorises for deletion is still the one it was
    /// given — the only measured way to defeat that guard.
    func testItDoesNotInheritTheVariablesThatPointGitAtAnotherRepository() {
        let hardened = GitSafeEnvironment.apply(to: [
            "PATH": "/usr/bin",
            "GIT_DIR": "/elsewhere/.git",
            "GIT_COMMON_DIR": "/elsewhere/.git",
            "GIT_WORK_TREE": "/elsewhere",
            "GIT_INDEX_FILE": "/elsewhere/.git/index",
            "GIT_CEILING_DIRECTORIES": "/elsewhere",
        ])

        XCTAssertNil(hardened["GIT_DIR"])
        XCTAssertNil(hardened["GIT_COMMON_DIR"])
        XCTAssertNil(hardened["GIT_WORK_TREE"])
        XCTAssertNil(hardened["GIT_INDEX_FILE"])
        // BP-734 review: a ceiling at the superproject stops `--show-superproject-working-tree`
        // looking for it, and a submodule answers as an ordinary repository
        XCTAssertNil(hardened["GIT_CEILING_DIRECTORIES"])
        // Removed, not emptied: an empty GIT_DIR is a git dir named "", not an absent one
        XCTAssertFalse(hardened.keys.contains("GIT_DIR"))
        XCTAssertEqual(hardened["PATH"], "/usr/bin", "the control — hardening is not a wipe")
    }

    // ~/.gitconfig is deliberately NOT taken out of the picture, unlike the worker's delivery path:
    // this runs during onboarding, and dropping it would take the operator's credential helper and
    // any core.sshCommand deploy key with it, at the one moment a failure is hardest to diagnose.
    func testItLeavesTheOperatorsOwnConfigReadable() {
        XCTAssertNil(GitSafeEnvironment.apply(to: [:])["GIT_CONFIG_GLOBAL"])
    }
}
