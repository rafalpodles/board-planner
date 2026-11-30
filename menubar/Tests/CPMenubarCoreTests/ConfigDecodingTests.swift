import Foundation
import Testing
@testable import CPMenubarCore

// Byte-for-byte what worker/src/local-server.ts serves on GET /config, captured from a running
// worker. The app decodes this with `try?`, so a mismatch is not an error anybody sees — it is a
// config of nil, every field in Preferences reading "—", and no way to tell that from a worker
// that is simply not running. That is how a required `autoMerge` the worker had stopped sending
// went unnoticed, and why this fixture is a copy rather than a hand-written shape.
private let SERVED = """
{
  "apiUrl": "http://localhost:3958",
  "workerName": "rig-mac",
  "projectCount": 1,
  "pollIntervalMs": 15000,
  "projects": [
    {
      "project": "6a86bbe7c3cd8d57941081c6",
      "key": "BP",
      "name": "Board Planner",
      "blocked": "",
      "baseBranch": "main",
      "model": "opus",
      "reviewModel": "opus",
      "maxDiffLines": 400,
      "taskTimeoutMs": 1800000
    }
  ],
  "githubAccount": "owner",
  "githubAccounts": [
    { "login": "owner", "active": true },
    { "login": "other-account", "active": false }
  ],
  "offers": [
    {
      "project": "6a86bbe7c3cd8d57941081c7",
      "key": "SBR",
      "name": "Sandbox Rig",
      "repositoryUrl": "/Users/owner/bp-rig-375/origins/sandbox-rig.git"
    }
  ]
}
"""

@Test func decodesExactlyWhatTheWorkerServes() throws {
    let config = try JSONDecoder().decode(ConfigResponse.self, from: Data(SERVED.utf8))

    #expect(config.apiUrl == "http://localhost:3958")
    #expect(config.projects.count == 1)
    #expect(config.projects.first?.baseBranch == "main")
    #expect(config.projects.first?.blocked == "")
    #expect(config.projects.first?.label == "Board Planner · BP")
    #expect(config.offers?.count == 1)
    #expect(config.offers?.first?.label == "Sandbox Rig · SBR")
    #expect(config.githubAccount == "owner")
}

// The worker has served `blocked` since BP-379 — the checkout failing the gates' checks, and since
// BP-512 the board refusing the claim outright — and the app read past it. This is the reason an
// operator sees for a machine that is bound to a project and doing nothing.
@Test func readsWhyAProjectIsNotBeingClaimedFrom() throws {
    let refusing = SERVED.replacingOccurrences(
        of: "\"blocked\": \"\"",
        with: "\"blocked\": \"This board has no column meaning In progress, so there is nowhere to move a task once it is taken. Give a column that role in Settings → Board.\""
    )

    let config = try JSONDecoder().decode(ConfigResponse.self, from: Data(refusing.utf8))

    #expect(config.projects.first?.blocked
        == "This board has no column meaning In progress, so there is nowhere to move a task once it is taken. Give a column that role in Settings → Board.")
}

// A worker built before the field decodes with it absent, not as a failure that empties the panel
@Test func decodesAProjectRowWithoutBlocked() throws {
    let older = SERVED.replacingOccurrences(of: "\"blocked\": \"\",\n", with: "")

    let config = try JSONDecoder().decode(ConfigResponse.self, from: Data(older.utf8))

    #expect(config.projects.first?.blocked == nil)
}

// A worker older than BP-377 sends neither field — the same shape decodesAProjectRowWithoutBlocked
// exists for. Falls back to the id in the pane itself (PreferencesView), not here.
@Test func decodesAProjectRowWithoutKeyOrName() throws {
    let older = SERVED
        .replacingOccurrences(of: "\"key\": \"BP\",\n", with: "")
        .replacingOccurrences(of: "\"name\": \"Board Planner\",\n", with: "")

    let config = try JSONDecoder().decode(ConfigResponse.self, from: Data(older.utf8))

    #expect(config.projects.first?.key == nil)
    #expect(config.projects.first?.name == nil)
    #expect(config.projects.first?.label == "6a86bbe7c3cd8d57941081c6")
}

// A worker older than this app sends neither field. It must still decode, or upgrading the app
// before the worker takes the whole panel down.
@Test func decodesAWorkerThatKnowsNeitherOffersNorGithubAccounts() throws {
    let older = """
    {
      "apiUrl": "http://localhost:3958",
      "workerName": "rig-mac",
      "projectCount": 0,
      "pollIntervalMs": 30000,
      "projects": []
    }
    """

    let config = try JSONDecoder().decode(ConfigResponse.self, from: Data(older.utf8))

    #expect(config.offers == nil)
    #expect(config.githubAccounts == nil)
}

@Test func readsWhichAgentsASettingsFaultHolds() throws {
    let holding = SERVED.replacingOccurrences(
        of: "\"blocked\": \"\",",
        with: "\"blocked\": \"\", \"held\": [{ \"agent\": \"Ship it\", \"reason\": \"this project names its own gate commands but no test command\" }],"
    )

    let project = try #require(try JSONDecoder().decode(ConfigResponse.self, from: Data(holding.utf8)).projects.first)

    #expect(project.heldAgents == [HeldAgent(agent: "Ship it", reason: "this project names its own gate commands but no test command")])
    #expect(project.claimState == .holding)
}

// BP-1164: a checkout that cannot run the build or test gate says what lifts it, unlike a settings fault
@Test func readsWhatLiftsAHoldThatIsNotASettingsFault() throws {
    let holding = SERVED.replacingOccurrences(
        of: "\"blocked\": \"\",",
        with: "\"blocked\": \"\", \"held\": [{ \"agent\": \"Every agent with a build or test gate\", \"reason\": \"no package-lock.json\", \"lifts\": \"It lifts once the checkout is fixed.\" }],"
    )

    let project = try #require(try JSONDecoder().decode(ConfigResponse.self, from: Data(holding.utf8)).projects.first)

    #expect(project.heldAgents.first?.lifts == "It lifts once the checkout is fixed.")
    #expect(project.claimState == .holding)
}

@Test func decodesAProjectRowWithoutHeld() throws {
    let project = try #require(try JSONDecoder().decode(ConfigResponse.self, from: Data(SERVED.utf8)).projects.first)

    #expect(project.heldAgents.isEmpty)
    #expect(project.claimState == .ready)
}

@Test func aBlockedProjectReadsAsNotClaimingThoughItAlsoHoldsAnAgent() throws {
    let both = SERVED.replacingOccurrences(
        of: "\"blocked\": \"\",",
        with: "\"blocked\": \"the checkout is quarantined\", \"held\": [{ \"agent\": \"Ship it\", \"reason\": \"no test command\" }],"
    )

    let project = try #require(try JSONDecoder().decode(ConfigResponse.self, from: Data(both.utf8)).projects.first)

    #expect(project.claimState == .notClaiming)
}
