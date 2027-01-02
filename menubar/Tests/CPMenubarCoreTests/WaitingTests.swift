import Foundation
import Testing
@testable import CPMenubarCore

private let question = WaitingTask(key: "BP-7", title: "Store the invoices")
private let now = Date()

private func asked(_ key: String = "BP-7") -> WorkerState {
    var state = WorkerState()
    state.apply(.outcome(Outcome(outcome: "blocked", taskKey: key)), at: now)
    return state
}

@Test func aQuestionOutlivesTheNextRunAndItsOutcome() {
    var state = asked()
    state.adopt(waiting: [question])
    state.apply(.progress(Progress(phase: "agent", taskKey: "BP-8")), at: now)
    state.apply(.outcome(Outcome(outcome: "merged", taskKey: "BP-8")), at: now)
    state.adopt(StatusResponse(paused: false, current: nil, recent: []), at: now)

    #expect(state.waiting == [question])
}

@Test func anAnswerEndsTheStateThatAskedForIt() {
    var state = asked()
    state.adopt(waiting: [question])
    #expect(state.health == .needsHuman)
    #expect(state.currentTaskIsWaiting)

    state.adopt(waiting: [])
    #expect(state.health == .idle)
}

@Test func aNewRunOfAnAnsweredTaskThatStopsForAnotherReasonIsNotHidden() {
    var state = asked()
    state.adopt(waiting: [question])
    state.apply(.progress(Progress(phase: "worktree", taskKey: "BP-7")), at: now)
    #expect(state.waiting.isEmpty)

    state.apply(.outcome(Outcome(outcome: "blocked", taskKey: "BP-7", detail: "The branch is protected")), at: now)
    #expect(!state.currentTaskIsWaiting)
    state.adopt(waiting: [])
    #expect(state.health == .needsHuman)
    #expect(state.iconGlyph(now: now).badge == .attention)
}

@Test func aTaskFoundRunningOnAReconnectNoLongerWaits() {
    var state = WorkerState()
    state.adopt(waiting: [question, WaitingTask(key: "BP-8", title: "Other")])
    state.adopt(StatusResponse(paused: false, current: Progress(phase: "agent", taskKey: "BP-7"), recent: []), at: now)

    #expect(state.waiting.map(\.key) == ["BP-8"])
}

@Test func theHeadlineLeavesTheTaskToItsRow() {
    var state = asked()
    #expect(state.panelSummary(now: now, pollSeconds: nil).detail == "BP-7 is waiting for you.")
    state.adopt(waiting: [question])
    #expect(state.panelSummary(now: now, pollSeconds: nil).detail == "")

    var other = asked("BP-9")
    other.adopt(waiting: [question])
    #expect(other.panelSummary(now: now, pollSeconds: nil).detail == "BP-9 is waiting for you.")
}

@Test(arguments: [(19, "14", "19"), (20, "15+", "20+")])
func aFullListSaysThereMayBeMore(count: Int, more: String, all: String) {
    let tasks = (1...count).map { WaitingTask(key: "BP-\($0)", title: "") }
    #expect(WaitingTask.count(count - 5, of: tasks) == more)
    var state = WorkerState()
    state.adopt(waiting: tasks)
    #expect(state.spokenSummary(now: now) == "Board Planner, Waiting for work, \(all) waiting for you")
}

@Test func anAnswerToAnotherTaskLeavesTheStateAlone() {
    var state = asked("BP-9")
    state.adopt(waiting: [question])
    state.adopt(waiting: [])

    #expect(state.health == .needsHuman)
}

@Test func aQuestionNotYetListedIsNotTakenForAnAnsweredOne() {
    var state = asked()
    state.adopt(waiting: [])

    #expect(state.health == .needsHuman)
}

@Test func aPauseOutlivesAnAnswer() {
    var state = asked()
    state.adopt(waiting: [question])
    state.forceHealth(.paused)
    state.adopt(waiting: [])

    #expect(state.health == .paused)
}

@Test(arguments: [Health.idle, .paused, .working, .needsHuman])
func theIconCarriesTheAttentionBadgeWhileAQuestionWaits(health: Health) {
    var state = asked()
    state.forceHealth(health)
    state.adopt(waiting: [question])

    #expect(state.iconGlyph(now: now).badge == .attention)
}

@Test(arguments: [(Health.faulted, IconGlyph.Badge.fault), (.disconnected, .offline)])
func aQuestionHidesNoFault(health: Health, badge: IconGlyph.Badge) {
    var state = WorkerState()
    state.forceHealth(health)
    state.adopt(waiting: [question])

    #expect(state.iconGlyph(now: now).badge == badge)
}

@Test func theIconSaysAloudHowManyWait() {
    var state = WorkerState()
    #expect(state.spokenSummary(now: now) == "Board Planner, Waiting for work")
    state.adopt(waiting: [question])
    #expect(state.spokenSummary(now: now) == "Board Planner, Waiting for work, 1 waiting for you")
}
