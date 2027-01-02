import Foundation
import UserNotifications

public struct NotificationRequest: Equatable, Sendable {
    public let title: String
    public let body: String
    public var taskKey: String? = nil

    /// What a click needs to open the task, kept with the notification: it can outlive this process.
    public func userInfo(board: String?) -> [String: String] {
        guard let taskKey, let board else { return [:] }
        return ["task": taskKey, "board": board]
    }

    public static func taskURL(from userInfo: [AnyHashable: Any]) -> URL? {
        guard let key = userInfo["task"] as? String, let board = userInfo["board"] as? String else { return nil }
        return BoardURL.task(apiURL: board, key: key)
    }
}

public func notification(for event: TelemetryEvent) -> NotificationRequest? {
    guard var request = wording(for: event) else { return nil }
    if case .outcome(let outcome) = event { request.taskKey = outcome.taskKey }
    return request
}

// Split from delivery so the decision is testable: UNUserNotificationCenter needs a signed bundle
// and a running app, and none of that is what could be wrong here.
private func wording(for event: TelemetryEvent) -> NotificationRequest? {
    switch event {
    case .progress:
        return nil

    case .quota(let quota):
        guard quota.status == "rejected" else { return nil }
        return NotificationRequest(
            title: "Usage limit reached",
            body: "The worker released its task and will pick it up again later.")

    case .outcome(let outcome):
        switch outcome.outcome {
        case "merged":
            return NotificationRequest(
                title: "\(outcome.taskKey) merged",
                body: "The worker is free again.")
        // With autoMerge off this replaces "merged" as the end of a successful run, so without it
        // the operator would get no notification at all for work that went well.
        case "delivered":
            return NotificationRequest(
                title: "\(outcome.taskKey) is ready for review",
                body: outcome.detail ?? "A pull request is open; the worker did not merge it.")
        case "unchanged":
            return NotificationRequest(
                title: "\(outcome.taskKey): the agent changed nothing",
                body: outcome.detail ?? "The pull request is as it was.")
        case "gateRejected":
            return NotificationRequest(
                title: "\(outcome.taskKey) rejected by the \(outcome.detail ?? "unknown") gate",
                body: "The branch is still there; the task went back to the board.")
        case "blocked":
            return NotificationRequest(
                title: "\(outcome.taskKey) needs a human",
                body: outcome.detail ?? "The worker stopped and is waiting.")
        // About the machine or the base branch rather than the task, with the attempt refunded (BP-609).
        // The task may be back in the queue or in review (BP-1295), and the event does not say which,
        // so neither does this.
        case "machineFault":
            return NotificationRequest(
                title: machineFaultHeadline,
                // What happened first, the reason last: a banner is cut after a couple of lines, and
                // the reason can be 200 characters of git's own stderr.
                body: "\(outcome.taskKey) did not finish. "
                    // A label with nothing after it reads as a truncation, so the branch with no
                    // detail gets a sentence rather than the same label and a shrug.
                    + (outcome.detail.map { "Reason: \($0)" }
                        ?? "No reason was recorded; the run history has what there was."))
        default:
            return nil
        }
    }
}

/**
 * Whether the last run already reported a machine fault.
 *
 * A machine fault recurs on every poll: the task is released with its attempt refunded, so the
 * loop claims it again a poll interval later — thirty seconds by default — and meets the same
 * broken machine. The worker keeps `ReleaseMemory` for exactly this on the board side
 * (worker/src/reporter.ts), and without the same thing here an overnight fault stacks one banner
 * every thirty seconds until morning. Six notifications only works if none of them repeats.
 *
 * A streak, not a key on the reason. Keying on the detail was the first attempt and it does not
 * survive the details this worker actually sends: the base-branch fault names the project's remote,
 * so a machine serving two projects alternates two reasons and every poll is "new" again, and
 * confine()'s refusal names the worktree path, which carries the task key. Both are per-run text
 * inside a 200-character cap.
 *
 * So the question is not "is this a new reason" but "have I already said this is failing". A
 * second, different fault while it is still failing is not re-announced — the operator has already
 * been told to go and look, and the run history keeps every reason. Not cleared by a run merely
 * starting, because a fault emits after a progress event on every recurrence.
 *
 * Cleared by ANY outcome that is not a fault, which is wider than "the machine proved it works":
 * `merged` and `delivered` prove it, `failed` and `blocked` prove only that the run reached the
 * task's own merits, and `requeued` covers a generic worktree failure that proves nothing. The
 * width is deliberate and bounded rather than principled — a project flapping between a fault and
 * a requeue re-announces per flap, but `requeued` charges the attempt, so three of them park the
 * task for a person. Narrowing it to the two proving outcomes would be defensible; what is not
 * defensible is a sentence claiming the narrow rule while the code keeps the wide one.
 *
 * Per project, and that is not a refinement — a single flag is the same storm one step along. Two
 * of the four faults are a project's own (a remote nothing can reach, a checkout git will not
 * read), and `loop.ts`'s passOrder moves a faulting project to the END of the next pass precisely
 * so it cannot starve its siblings. So the healthy project's `merged` lands immediately before the
 * faulting one's fault, on every pass, by construction: a fleet-wide flag is cleared and re-armed
 * for ever, and the storm comes back at the cadence of the healthy project's runs.
 *
 * What scoping costs is that one machine-wide fault announces itself once per project. That is a
 * count, not a rate, which is the whole of the win — the alternative was never "one", it was one
 * per pass for ever. And a fault ends the pass, so N projects arrive as N notifications over N
 * polls rather than a burst. N stays small in practice: the genuinely machine-wide faults are the
 * confinement refusals and a claude with no login, and `claimBlocked` stops such a machine claiming
 * anything at all, so what reaches here machine-wide is a sandbox that broke after boot or a session
 * that ended under a run.
 *
 * Also cleared when the socket drops. Restarting the worker is what an operator does to fix a
 * machine, and it emits no outcome — so without this the first fault after the restart, which is
 * the moment they are most likely to be watching, would be the one they are not told about.
 */
public struct FaultStreak: Sendable {
    private var faulting: Set<String> = []
    /// Whether the usage limit has already been announced. See `admit`.
    private var quotaAnnounced = false

    public init() {}

    /// The worker went away. Whatever it does next is news again.
    public mutating func disconnected() {
        faulting.removeAll()
        quotaAnnounced = false
    }

    /// The project half of `WEB-API-12`, which is `WEB-API` and not `WEB`.
    ///
    /// From the LAST hyphen, because the half that cannot contain one is the number
    /// (`src/lib/task-key.ts`), while a project key may hold hyphens anywhere after its first
    /// character (`PROJECT_KEY_PATTERN`, `src/lib/urls.ts`). Splitting on the first collapsed
    /// `WEB-API` and `WEB-APP` into one bucket, which silenced one project's fault and let the
    /// other's healthy run re-arm it — the same storm this scoping exists to stop, one family
    /// narrower (found in review). A key with no hyphen at all cannot arrive: `api.ts` refuses any
    /// key that is not `<project>-<number>` and releases the task without running it, so the board's
    /// `#42` shape never reaches this wire. The guard is for totality, and buckets it as itself.
    private static func project(of taskKey: String) -> String {
        guard let cut = taskKey.lastIndex(of: "-") else { return taskKey }
        return String(taskKey[..<cut])
    }

    /**
     * The notification this event deserves, or nil — including nil for a condition already
     * reported.
     *
     * The quota is the second such condition (BP-618). A rate-limited run ends with the task
     * released and its attempt refunded, so the loop claims it again a poll interval later, the
     * CLI rejects it again, and another banner arrives — all night, until the limit resets. The
     * property it shares with a machine fault is not "no work happened": on the gate path the
     * agent has a commit and only the gate could not run. It is **the task comes back and the
     * condition still holds**.
     *
     * Machine-wide rather than per project, unlike a fault: a usage limit is the account's, the
     * event carries no task key to scope by, and every project on the machine meets the same wall.
     *
     * Re-armed by a reading that is not rejected — the ordinary "usage at 40%" event — and by a run
     * that actually finished. Not by `released`, which is the outcome the usage limit itself
     * produces, and not by the gate rejections and faults that prove nothing about quota.
     */
    public mutating func admit(_ event: TelemetryEvent) -> NotificationRequest? {
        if case .quota(let quota) = event {
            guard quota.status == "rejected" else {
                quotaAnnounced = false
                return notification(for: event)
            }
            guard !quotaAnnounced else { return nil }
            quotaAnnounced = true
            return notification(for: event)
        }
        guard case .outcome(let outcome) = event else { return notification(for: event) }
        // A run that reached the end proves the limit is not in the way any more, and is the one
        // signal for that when no further quota reading arrives.
        if outcome.outcome == "merged" || outcome.outcome == "delivered" { quotaAnnounced = false }
        let project = Self.project(of: outcome.taskKey)
        guard outcome.outcome == "machineFault" else {
            faulting.remove(project)
            return notification(for: event)
        }
        return faulting.insert(project).inserted ? notification(for: event) : nil
    }
}

public final class Notifier: Sendable {
    public static let shared = Notifier()

    // MainActor-isolated because AppModel's pump is, and this is the only caller.
    @MainActor private static var faults = FaultStreak()

    private init() {}

    public func requestAuthorization() {
        UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound]) { _, _ in }
    }

    /// Named for the event rather than its effect, and to match `state.markDisconnected()` beside
    /// it at the call site: it clears the fault streak and nothing else.
    @MainActor
    public func workerDisconnected() {
        Notifier.faults.disconnected()
    }

    /// What this event would raise, dedupe applied — the whole decision, on the object the app
    /// holds, so a test can drive it without a signed bundle.
    ///
    /// What stays uncovered is `handle`'s delivery below: nothing checks that `title` and `body`
    /// reach `content.title` and `content.body` rather than each other's. Swapped, the banner shows
    /// two hundred characters of git's stderr as its heading and every test here still passes. It
    /// ends at UNUserNotificationCenter, which needs a signed bundle and a running app.
    @MainActor
    public func request(for event: TelemetryEvent) -> NotificationRequest? {
        Notifier.faults.admit(event)
    }

    @MainActor
    public func handle(_ event: TelemetryEvent, board: String?) {
        guard let request = request(for: event) else { return }
        let content = UNMutableNotificationContent()
        content.title = request.title
        content.body = request.body
        content.userInfo = request.userInfo(board: board)
        UNUserNotificationCenter.current().add(
            UNNotificationRequest(identifier: UUID().uuidString, content: content, trigger: nil))
    }
}
