# NightShift: a maintenance crew for Node.js repositories

**Hackathon project · Omega workflows, Tirion analysis and SonarQube validation**

At 12:14 AM, we stopped NightShift’s Dependency Scanner after it had checked three of six packages. A new process loaded the checkpoint and went straight to package four. Eleven seconds after the interruption, the report contained all six packages, with no repeated lookups.

That experiment illustrates the problem NightShift tackles: **what can a developer safely leave running overnight, and how can they tell what happened in the morning?**

## The problem

A version notification tells a developer that a release exists. It doesn’t establish whether the project can use it. A failing test doesn’t establish whether the failure is intermittent. And a documentation suggestion shouldn’t demand the same review effort as moving functions between files.

NightShift separates these decisions. Four agents collect evidence, apply explicit rules and save their work. The local Control Center shows what changed, what was deferred and what still needs a person. Nothing is committed or pushed automatically.

## System architecture: Omega and Tirion in the demo

```mermaid
flowchart TB
    UI[Local Control Center] -->|Run on demand| Entry
    Daily[Daily due check] --> Entry
    Watch[Overnight watcher] -->|Local edit or npm latest changed| Entry
    Entry{Select project} --> Local[NightShift working tree]
    Entry --> External[Trusted GitHub project: managed local copy]
    Local --> Run[Project maintenance runner]
    External --> Run
    subgraph Team[Omega workflows and local decision logic]
        Run --> Scan[Dependency Scanner]
        Scan -->|Versions and risk assessment| Manager[Update Manager]
        Run --> Tests[Flaky Test Agent]
        Run --> Organizer[Code Organizer]
    end
    AI[Tirion AI via CLI] -->|Upgrade risk and rationale| Scan
    AI -->|Update or defer recommendation| Manager
    AI -->|Diagnosis and repair suggestion| Tests
    AI -->|Function comments| Organizer
    Scan -->|Omega checkpoints include Tirion assessments| Disk
    Manager -->|Eligible update| Stage[Stage candidate locally]
    Manager -->|Blocked| Defer[Record reason and retain versions]
    Organizer -->|Helper extraction| Review[Human review queue]
    Tests -->|Proposed test repair| Review
    Review -->|Approved| Stage
    Stage --> Gate{Tests and SonarQube pass?}
    Gate -->|Yes| Apply[Apply locally]
    Gate -->|No or unavailable| Hold[Keep candidate out of working tree]
    Organizer -->|Comments only| AST{Same JavaScript syntax tree?}
    AST -->|Yes| Apply
    AST -->|No| Hold
    Run -.->|Workflow events and checkpoints| Disk[(Project files under runs/)]
    Disk -.->|Reports and timelines| UI
    UI -->|Approve or reject| Review
```

*Figure 1. Omega runs the workflows and saves progress. Tirion supplies analysis and suggestions. NightShift enforces the update and review rules. In the D3 demo, Omega saved Tirion’s HIGH risk assessments for jsdom and Rollup in steps `scan_7` and `scan_8`.*

### Who does what?

| Agent | Evidence and decision | Result a developer can inspect |
| --- | --- | --- |
| Dependency Scanner | Compares the manifest, lockfile, installed versions and npm registry metadata. With AI enabled, requests a compatibility assessment. | `dependencies.json` with one row per dependency |
| Update Manager | Filters the scanner’s candidates by version, release age and compatibility. A high-risk assessment or a defer recommendation can block an otherwise eligible change. | `decisions.json` and a timestamped validation journal |
| Flaky Test Agent | Repeats supported Node tests and compares outcomes. Mixed pass/fail results identify intermittency; a model hypothesis alone cannot label a test flaky. | `reliability.json`, saved samples and optional repair proposals |
| Code Organizer | Parses JavaScript with Acorn. It inserts validated Tirion prose separately from proposals to extract related helper functions. | Local function comments and before/after previews for structural changes |

### Where the decisions live

[Omega Core](../src/workflow.js) runs workflows as steps using `AgentWorkflowRunner`. NightShift supplies local providers for tasks such as inspecting a dependency. This means a workflow step does not necessarily make an AI call. The design draws on Omega’s [crash-safe workflow](https://github.com/future-agi/omega/tree/main/examples/cookbook/39-crash-safe-workflow) and [nightly scheduled agent](https://github.com/future-agi/omega/tree/main/examples/cookbook/41-nightly-scheduled-agent) examples.

[Tirion](../src/tirion-repair.js) runs as a separate CLI process with tools denied. It returns structured answers, not permission to change the checkout. NightShift chooses package names and versions from observed data and [enforces eligibility locally](../src/manager.js). If Tirion is unavailable, the scanner can still report versions; missing AI output is not a successful assessment.

[Project workers](../src/repository-worker.js) maintain separate checkouts, reports, approval queues and SonarQube project keys. The managed copy is not a security sandbox: tests execute as the local user. Only run trusted repositories. Enabling AI can send package metadata, function excerpts and failing-test excerpts to the configured provider.

## Three different rules for changing code

1. **Comments:** Tirion supplies prose only. NightShift selects insertion points, rejects malformed comments and compares the parsed JavaScript before and after. It checks that the source hasn’t changed before replacing the file. This path needs neither approval nor a supported test runner. The syntax check cannot guarantee that a description is accurate.
2. **Dependency updates:** Automatic candidates must be stable patch or minor releases at least seven days old, with matching exact pins, installed versions and lockfile entries. Related Omega packages must stay aligned. NightShift stages eligible changes and requires tests and SonarQube to pass before local promotion. No approval click is needed.
3. **Restructuring and test repairs:** The developer reviews the proposed diff. Approval authorizes validation, not immediate installation. Failed or unavailable checks prevent promotion. SQLite stores review decisions, and a transaction journal supports recovery from interrupted file moves.

## Crash recovery: stop one process, continue in another

```mermaid
sequenceDiagram
    participant A as Scanner 31172
    participant D as Checkpoint and journal
    participant B as Scanner 5948
    participant N as npm registry
    A->>N: Look up Omega Core, Memory and SDK
    A->>D: Persist results through step 3
    Note over A,D: Test harness sends SIGTERM before lookup 4
    B->>D: Load matching unfinished workflow
    D-->>B: Restore three completed results
    B->>N: Look up acorn, prettier and semver
    B->>D: Write final six-package report
    Note over D,B: Verify six distinct lookups and exit code 0
```

*Figure 2. Real recovery drill on December 23, 2026. The test harness started the replacement process; the watcher did not independently restart the scanner.*

The [progress adapter](../src/progress.js) saves workflow state in `checkpoint.json` and appends timestamped events to `events.jsonl`. A matching project path, Node version, dependency inventory and AI mode let the scanner identify unfinished work. A request interrupted before its checkpoint can repeat. The [transaction layer](../src/transaction.js) addresses a separate problem: restoring files after interrupted promotion rather than trusting partially installed changes.

## Field results

### Overnight monitoring: December 22–23, 2026

The one-time watcher ran from **11:58:20 PM to 7:00:00 AM EST**, about seven hours. It monitored NightShift, `d3/d3-array` and `fastify/accept-negotiator`: 23 direct dependency entries across three projects. It checked local changes every 15 seconds and polled npm’s `latest` versions every 15 minutes. It also wrote quarter-hour status entries when nothing changed.

| Local time (EST) | Recorded event |
| --- | --- |
| 12:06:34 AM | A local NightShift edit was detected. |
| 12:06:50 AM | Maintenance started without a dashboard click. |
| 12:11:23 AM | The first change-triggered run completed. |
| 12:14:29–12:14:40 AM | The separate scanner recovery drill stopped, resumed and verified six results. |
| 12:17:47–12:23:32 AM | A second change-triggered maintenance run started and completed. |
| 6:45 AM | The status entry listed all three projects as watching. |
| 7:00 AM | The watcher stopped launching maintenance. |

The watcher logged two completed maintenance runs and no failed maintenance runs. The recovery drill was deliberately isolated, not a third maintenance run. [Checkpoint forwarding](../src/watch-checkpoints.js) added 91 earlier events to the watch log and added zero on a repeat import. Backfilled entries retain their original UTC timestamps, so file order need not be chronological.

### Two repositories, two different outcomes

**[D3 Array](https://github.com/d3/d3-array) · `24c015e4d894`.** The original organizer produced 57 pending previews. After separating documentation from restructuring, NightShift checked 58 modules, added comments to 55 files and left **one** proposal: move `length()` and `empty()` from `cross.js` to `cross.helpers.js`. Neither helper moved automatically. The manager excluded major upgrades to jsdom and Rollup. D3 uses Vitest, so the run reported **Deferred** rather than claiming that zero findings meant passing tests.

**[Fastify Accept Negotiator](https://github.com/fastify/accept-negotiator) · `e2e3213249cb`.** NightShift ran 115 tests three times, for **345 executions**. It observed no intermittent failures in those samples. The organizer skipped the unsupported module layout. This is the opposite of D3: useful test evidence, but no structural proposal.

## How to inspect the demonstration

Follow the [setup guide](../README.md#quick-start-windows-powershell), then run `npm run dashboard` and open the [local Control Center](http://127.0.0.1:4317). Use **Repositories** for project-specific outcomes and **Run history** for individual timelines. A fresh checkout will not contain the original machine’s managed repositories or private review data.

| Evidence | Where to look |
| --- | --- |
| Six-hour observation export, separate from the overnight watcher | [Submission log](./night-shift.log) |
| Overnight status, automatic triggers and checkpoint summaries | Local `runs/watch-20261223.log` |
| Process IDs, interruption and lookup order | Local `runs/recovery-SNg0Ng/recovery.log` |
| Project-specific reports and source copies | Local `runs/repositories/<project-id>/` |

## What we learned

The most useful result was reducing 57 D3 decisions to one meaningful review without pretending the unsupported test suite had passed. The interruption drill showed how to make saved progress observable: a developer can compare the last checkpoint, the replacement process and the final dependency list.

The next priorities are Vitest support, independent retries for failed agent processes and a reusable watcher with sign-in recovery. The overnight watcher was a time-bounded local deployment, not an always-on service. It cannot monitor a powered-off machine or automatically pull upstream GitHub changes.
