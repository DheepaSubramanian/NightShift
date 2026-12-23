# NightShift

[Local quality gate history](submission/SONAR-HISTORY.md) · [SonarQube Cloud](https://sonarqube.us/project/overview?id=DheepaSubramanian_NightShift)

NightShift uses four Omega agents to check test reliability, scan dependencies, apply eligible updates and automatically document JavaScript while proposing structural changes in a **local checkout**. The scanner reads the npm registry. The update manager installs candidates in a temporary copy, runs tests with coverage, and waits for a passing SonarQube quality gate before replacing local dependencies. Neither agent commits, pushes, or merges Git branches. No LLM key is required.

## Quick start (Windows PowerShell)

Use Node.js 24 or newer with npm. The project has been tested with Node 26 and npm 11. From the repository root:

```powershell
npm.cmd ci --ignore-scripts
if (!(Test-Path .env)) { Copy-Item .env.example .env }
npm.cmd test
npm.cmd run scan
```

The tests use local fixtures. The scan sends package names to your configured npm registry and writes reports without changing installed dependencies. It does not require SonarQube.

## Code Organizer · automatic comments, reviewed restructuring

Run `npm.cmd run beautify -- monitor.js` to analyze one JavaScript ES module directly under `src/`. The same Omega agent also runs automatically on each due night at **02:00 UTC**, before the flaky-test and dependency checks. It previews eligible regular `.js` files directly under `src/`, skipping `.helpers.js` modules. It logs results to `runs/nightly.jsonl` and continues past individual preview failures. Identical proposals retain their previous decision. The dashboard need not be open overnight: review new entries in **Pending Approvals** in the morning. Scheduling never approves or applies proposals.

With Tirion enabled, manual `beautify` and nightly runs automatically insert comments above undocumented top-level named functions. Each eligible file can send one request containing up to 1,800 characters per function to the configured provider. Excerpts may include sensitive literals and requests may incur charges. Disable with `NIGHTSHIFT_TIRION_CLI=off` before running on private code. External projects also require the Tirion checkbox.

NightShift accepts only single-line prose, inserts it locally without formatting and compares Acorn syntax trees before replacing unchanged source. These comment-only writes need neither approval nor a test runner. Review the prose for accuracy. Missing or invalid responses skip comments. The next scan retires obsolete pending cleanup previews without accepting them; only helper extraction goes to organizer review. Existing approvals and Tirion test repairs remain separate.

For eligible modules, the agent can propose a sibling `.helpers.js` for a connected group of private declarations. It avoids extraction when it detects external imports, module-state dependencies or unsupported top-level statements. Public entry points stay in the original module. Static checks do not prove equivalence: review module initialization, comments and behavior before accepting.

1. Start `npm.cmd run dashboard` and select **Pending Approvals** for all proposals awaiting a decision. The sidebar count updates on refresh. Decided proposals leave this queue and remain in **Code Review**, where approved proposals show progress and a retry button if paused. Expand each file to compare the current source and proposed version. This queue is separate from dependency maintenance; dependency updates remain automatic.
2. Choose **Approve proposal** or **Reject**. Decisions are final for identical content. Rejection leaves files alone. Approval authorizes automatic local application once checks pass. The local SQLite queue in `runs/reviews.sqlite` contains source previews. Restrict access to your machine and use trusted code only. This is local review, not authenticated multi-user authorization.
3. Keep `npm.cmd run dashboard` running. Its worker checks approved jobs every five seconds, runs coverage tests and SonarQube in a staged copy, then rechecks the inputs before applying locally. Restart the dashboard after an interruption. A failed check pauses the job; fix the cause and select **Retry validation** in **Code Review**, or run `npm.cmd run beautify -- --apply <id>` manually. Changed source or a conflicting helper requires a fresh preview. Nothing is committed or pushed.

Rerun the same preview command to resume preview generation. Keep `runs/` and `.update-work/` intact. Omega saves checkpoints and timestamped events under `runs/beautify-*/` and `runs/review-*/`. A check interrupted mid-command runs again. Completed tests are reused only with matching staged inputs and saved coverage. An installation journal lets the worker recognize a completed edit or remove an unchanged, partially installed helper before retrying. Inspect any conflicting local edits before retrying.

## Flaky Test Agent

Each due night, before the dependency workflow, the third Omega agent runs `test/*.test.js` three times in fresh Node processes. Nightly runs automatically attempt the verified local repair described below. Manual `npm.cmd run flakes` remains detection-only. Results are independent of the update decision: staged dependency updates still need their own passing tests and SonarQube gate. The existing Windows task picks this up automatically.

```powershell
npm.cmd run flakes                  # detection only
npm.cmd run flakes -- --runs=5      # 2–20 attempts
npm.cmd run flakes:fix              # resample and try a verified local repair
```

The agent matches tests by file, source line and name. Mixed passes and failures are flaky; repeated failures are consistent. Missing, skipped or TODO cases are inconclusive. An unresolved finding or runner error exits nonzero on demand. A clean sample is evidence, not proof that a test can never flake.

**Repair scope:** only one isolated flaky test with `EADDRINUSE` and a single recognized fixed loopback `server.listen` statement whose client already uses `server.address().port`. The agent changes only the port literal to `0` so the OS selects a free port. It runs the entire suite again in a temporary project copy, requiring the same test identities and all passes on every attempt before replacing the local test file. Other failure patterns are reported, not rewritten. No skipped assertions, changes to production files, commits or pushes. Run only on trusted tests in a clean checkout; test execution itself is not sandboxed.

See **Flaky Test Agent** in the dashboard or `runs/flake-*/reliability.json` for each finding's pass/fail sequence and error codes. `flake.jsonl` records sampling and verification steps. Restart a running dashboard once after installing this version.

### Nightly Tirion analysis

On a due night, Omega runs the following steps with the existing headless Tirion CLI. Set `NIGHTSHIFT_TIRION_CLI=off` in `.env` to keep only local rules. Manual scan, update and test commands do not request AI analysis.

- **Dependency Scanner:** one assessment per available update using package name, versions, change type, publish date, local Node version, compatibility issues and up to 4,000 characters of `releaseNotes` if npm supplies that field. No external changelog is fetched. See `assessment` in `dependencies.json`.
- **Update Manager:** one recommendation per policy-eligible candidate. A HIGH assessment or DEFER holds the update and keeps Omega packages together. UPDATE cannot change versions or override policy, tests or SonarQube. Updates remain automatic without human approval. See `recommendation` in `decisions.json`.
- **Flaky Test Agent:** one diagnosis per observed flaky test using its name, outcomes and error codes. The hypothesis is saved in `reliability.json` and supplied to the repair step. Only measured outcomes determine flakiness. AI patches still require human approval.

Run details show the analysis under Dependencies or Execution timeline. Missing or invalid replies show `UNAVAILABLE`; existing local rules still run, including automatic eligible updates unless another result blocks them. The provider receives the data described above and may bill per request. Disable AI before scheduling if package or test metadata is private.

### Tirion runtime proposals

For an isolated live demo, run `node examples/demo-tirion.js` from the project root with Tirion configured. This sends a synthetic async test to your provider and may incur a charge. The test passes once and fails once; the port repair does not match. If Tirion returns a valid proposal, open the printed local URL within three minutes and select **Pending Approvals**. The demo saves its own queue under `runs/demo-tirion-*/reports/` and does not run an application worker. The failed detection stays visible because the proposed fix has not been applied.

After the built-in nightly repair, unresolved flaky tests can produce **Pending Approvals** labeled **Tirion · Flaky test repair**. Manual detection and automatic port repair remain separate. The scheduled account needs `tirion` on PATH (or set `NIGHTSHIFT_TIRION_CLI` to its absolute executable path) and a working User provider. Check `tirion doctor` and `tirion --prompt "Reply OK" --deny-tool "*" --prompt-permission-mode fail-on-ask --ephemeral` from that account. No Tirion key belongs in this project.

Enabled by default; set `NIGHTSHIFT_TIRION_CLI=off` before scheduling to prevent model calls. Each repair request additionally sends a single failing top-level `test(...)` excerpt, outcome/error codes and any diagnosis. Use only with tests you can share; excerpts may contain sensitive literals. Requests can incur provider charges. Tirion runs in a temporary directory with tools denied. Unsupported cases, missing providers and invalid patches leave the failure unresolved; see `runs/nightly.jsonl`. Existing proposals for unchanged test input are reused.

Review the proposed executable code and assertions before approving. Approval runs tests on this computer, not in a security sandbox. Two fresh suite runs must pass without skips and include the target, followed by coverage tests and SonarQube in a staged copy. Only then can the approved test file be replaced locally. The original reliability report remains historical evidence.

### Resume an interrupted reliability run

Rerun the **same command**, for example `npm.cmd run flakes -- --runs=10`. Each full suite repetition is one Omega step. If the sixth process stops after five saved results, the next invocation restores those five and starts repetition six again. A partially executed suite is not resumable at the individual test level. Nightly retries resume automatic detection and repair separately from manual scans and on-demand repairs.

`runs/flake-*/checkpoint.json` holds the last atomically saved Omega state including test outcomes. `diagnosis/` and `verification/` hold independent checkpoints for analysis and validation of a proposed edit. The agent rebuilds the isolated candidate before resuming verification. `flake.jsonl` records attempts and restarts; a final `reliability.json` closes the run. The dashboard shows unfinished runs as incomplete. Completed runs always start fresh next time.

The run key includes the checkout, Node version, contents of `src/` and `test/`, manifests, lockfile, installed package manifests listed by the lockfile, repetition count and mode. Changed inputs start a separate run. If external fixtures or environment variables change, move the unfinished run folder outside `runs/` before restarting to avoid mixing samples. To exercise recovery without changing local tests, run `node --test test/flakes.test.js`.

### See a repair in the dashboard

Run `node examples/demo-flakes.js` from the project root. Start `npm.cmd run dashboard` with the normal `RUNS_DIRECTORY=./runs` and choose **Test Reliability** (not **Try demo**). Each `runs/demo-port-*/reports` folder pairs its detection and independent rerun, separately from the live test suite, inbox and overview. Choose **All history** for older examples. New repairs include the changed listener line; older reports retain the repair description. The comparison counts observed failures among passes and failures, not skipped or missing samples.

## Control Center

Run `npm.cmd run dashboard` in a separate terminal and open **http://127.0.0.1:4317**. Keep the server running while viewing it; Windows Task Scheduler runs the agents independently. The dashboard reads existing `runs/` reports every 30 seconds, so it can be started after overnight work. Use **Try demo** for sample data without running updates. Select a row for version decisions, validation results and the timeline. Inbox read state belongs to this browser. Marking a message read never controls an update. There is no dependency approval step: eligible updates apply automatically; others are skipped or deferred under policy.

Other trusted processes on this machine can post one JSON summary per execution to `POST /api/v1/agent-events` with `Content-Type: application/json`. Example PowerShell (adds one real inbox entry):

```powershell
$report = @{ id = [guid]::NewGuid().ToString(); project = 'Example'; agent = 'Build Agent'; status = 'Completed'; summary = 'Build passed'; time = [DateTime]::UtcNow.ToString('o') }
Invoke-RestMethod -Method Post -Uri 'http://127.0.0.1:4317/api/v1/agent-events' -ContentType 'application/json' -Body ($report | ConvertTo-Json)
```

Use a globally unique ID, reuse it on retries, and send `Completed`, `Failed`, `Running` or `Deferred`. IDs are immutable; send a new ID for each distinct notification. The latest 1,000 external reports are shown from `runs/monitor.sqlite`. The endpoint trusts local processes, has no user accounts and must not be exposed to the network. Do not submit secrets. The inbox is in-app only, not email or Teams.

## Local SonarQube setup

1. Start SonarQube and create a local project with the key `omega-agent-team`, matching `sonar-project.properties`. Generate a project analysis token. A GitHub App is not required.
2. Install the scanner separately from the dependencies NightShift manages:

   ```powershell
   $tools = Join-Path $HOME '.nightshift-sonar-tools'
   if (!(Test-Path $tools)) { New-Item -ItemType Directory -Path $tools }
   npm.cmd install --prefix $tools --ignore-scripts --save-exact @sonar/scan@5.1.0
   ```

3. Set the following values in `.env`. Replace the example URL if your server uses another port. Fill in the token locally; never commit it or put it in a report.

   ```dotenv
   TARGET_PROJECT_PATH=.
   RUNS_DIRECTORY=./runs
   SONAR_HOST_URL=http://localhost:9002
   SONAR_TOKEN=
   ```

4. Generate fresh coverage, then submit it to the configured server:

   ```powershell
   npm.cmd run test:coverage
   npm.cmd run sonar
   ```

The scanner imports `lcov.info` and waits for the server's quality gate. The [local dashboard](http://localhost:9002/dashboard?id=omega-agent-team) shows the most recent analysis, including analyses from staged updates.

## Choose a command

| Command | Behavior |
| --- | --- |
| `npm.cmd run scan` | Compare direct dependencies with the registry's `latest` tag. |
| `npm.cmd run dry-run` | Evaluate and validate eligible candidates without applying them. This can submit a SonarQube analysis. |
| `npm.cmd run update:safe` | Apply a batch locally only after every required check passes. |
| `npm.cmd run update:safe -- --verify-current` | Also test and scan the existing versions in isolation if nothing qualifies. |
| `npm.cmd run schedule` | Initialize the nightly checkpoint or run the gated update if due. |

The standalone scanner is the only CLI that uses a different `TARGET_PROJECT_PATH`. For managed GitHub projects leave this set to `.` and use **Repositories** instead. Use an installed project with an npm v2 or v3 lockfile. Relative paths resolve from the NightShift checkout. Run one operation at a time and stop processes using `node_modules` before applying updates.

## How update decisions work

- The scanner checks production, development and optional direct dependencies, not workspaces or the entire transitive tree. It blocks the `@omega` scope. Omega dependencies come from `@future-agi` only.
- Automatic updates require exact production pins matching both the installed and locked versions. Only stable patch and minor releases at least seven days old qualify. Related Omega packages must align. A newer `latest` release starts its own waiting period.
- Deprecation, incompatible Node or peer requirements, unexpected lockfile changes, nested packages, unsupported sources and install scripts can block a batch. Major and prerelease upgrades are excluded automatically.
- The manager stages the batch in `.update-work/candidate`, checks the lockfile, installs with scripts disabled, validates the dependency tree, runs coverage tests, and checks SonarQube. This separates files, not arbitrary code execution. Use a trusted checkout.
- A passing batch replaces `package.json`, `package-lock.json` and `node_modules`. Exit code `0` includes successful no-ops, `1` indicates failure, and `2` means validation was deferred for missing SonarQube configuration.

## Maintaining other repositories

Run `npm.cmd run dashboard` with Git and npm on PATH. Open **Repositories** and enter a public `https://github.com/owner/repository` URL. Confirm trust **only for code and dependencies you would execute locally**. This is not a security sandbox. Tests run as your OS user, with access to your files and network. Prefer a dedicated, disposable account. The dashboard never pushes, commits or changes your existing checkout.

1. Choose optional Tirion analysis (may incur provider charges and send function excerpts, package metadata, test names and failing test excerpts) and/or nightly maintenance. Click **Run maintenance** and confirm. Refresh to see progress and project-specific approvals. Use **Load settings** to rerun; uncheck nightly and run again to opt out. Opted-in projects use the existing nightly scheduler, not a second timer. The dashboard does not need to remain open.
2. NightShift clones the default branch once. The displayed revision is the **starting commit**. Subsequent jobs reuse the managed copy to preserve local updates, reviews and checkpoints; they do not pull new commits. Find the checkout at `runs/repositories/<hash>/source`, with `<hash>` taken from the displayed `nightshift-repo-<hash>` key. `reports/` contains the project's separate SQLite approval queue, Omega events and checkpoints. These reports stay out of the local submission log.
3. Supported: single-root npm projects with up to 100 direct registry dependencies, no workspaces or shrinkwrap. A missing lockfile is generated in the copy. Downloaded npm and Sonar settings are set aside. Dependency lifecycle scripts are disabled. Projects requiring custom build steps, private registries or native installation scripts may not work. Node tests are discovered recursively as `*.test.js`, `*.spec.js` and their `.cjs`/`.mjs` equivalents. Duplicate identities are accepted only when all copies pass in every sample; otherwise the group is inconclusive. No supported tests means no automatic updates.
4. Local policy and strict lock checks still apply. Eligible pinned updates are automatic only after three clean samples, staged Node coverage tests and a passing SonarQube gate. Provide `SONAR_HOST_URL` and `SONAR_TOKEN` with permission to analyze the separate displayed key; pre-create the project if needed. No repository-specific `test:coverage` or `sonar` scripts are needed. A scan with no eligible changes does not submit a quality analysis.
5. JavaScript ES modules directly under `src/` get organizer previews. With Tirion enabled, supported unresolved flaky tests under `test/` can get proposals. Restructuring and test repairs require approval in the respective repository card and staged validation. A failed gate leaves the original unchanged. Failed jobs can be rerun with the same URL. Only trust repositories for which you are authorized to send source to the configured SonarQube service.

## Six-hour observation and submission log

From the project directory run `npm.cmd run monitor` before the scheduled job. Leave the process running and the machine awake. This **observes** the existing scheduler and agents; it does not start updates or trigger provider calls. The Windows task below must run independently. Monitor and scheduler must share `RUNS_DIRECTORY`.

- Each minute the monitor records a real UTC observation in `runs/shift.sqlite` and rebuilds `runs/night-shift.log` from the saved observations and recognized local agent events. This includes historical events, excludes demo folders and skips incomplete JSONL tails. A single writer lock prevents overlapping monitors.
- `submission/night-shift.log` is refreshed automatically. It contains only the current session's window, including any restart/gap markers. It uses fixed labels and timestamps instead of raw messages, paths, test names, source, prompts or AI explanations. Review this file before sharing. Do **not** submit the private `runs/` directory.
- Ctrl+C stops observation. Rerun the monitor to recover the incomplete session. Restarts and heartbeat gaps over two minutes reset continuous coverage; downtime is not filled in. After six continuous hours it exits. A new invocation after completion starts a fresh session, so save the previous export first. With the monitor stopped, `npm.cmd run export:log` rebuilds both files without adding observations.
- **INCOMPLETE** means the six-hour window has not been observed yet. Six hours of monitor uptime is not six hours of agent execution. Check the recorded work, failures and gate results before submitting; an idle monitor alone is not evidence of a successful nightly job.

## Nightly scheduling on Windows

The schedule is **02:00 UTC daily**. The first invocation initializes `runs/nightly.json` without installing updates. Later invocations check Omega's daily schedule. Missed nights become one catch-up run; a completed night is not repeated. Manual `update:safe` runs do not advance this checkpoint.

Cloning the repository does **not** register a Windows task. Run `npm.cmd run schedule` once, then configure Task Scheduler as follows:

| Setting | Value |
| --- | --- |
| Name | `NightShift-Local-Updates` |
| Program | Full path to `node.exe` (run `(Get-Command node).Source`) |
| Arguments | `--env-file=.env src/manage.js --nightly` |
| Start in | Absolute path of the NightShift checkout |
| Triggers | Daily at 02:00 UTC, synchronized across time zones, and at your sign-in |
| Account | Your signed-in account, without elevated privileges |
| Settings | Start when available, ignore overlapping launches, retry failures three times at 15-minute intervals |

Keep the checkout on a trusted branch, the local server running and the token valid. The task runs the files on disk; it does not fetch from GitHub. Disable it before switching to untrusted code.

```powershell
Get-ScheduledTaskInfo -TaskName NightShift-Local-Updates
# Pause or resume as needed:
Disable-ScheduledTask -TaskName NightShift-Local-Updates
Enable-ScheduledTask -TaskName NightShift-Local-Updates
```

## Reports and recovery

| File under `runs/` | What to check |
| --- | --- |
| `scan-*/dependencies.json` | Installed, locked and latest versions, release dates and compatibility issues |
| `update-*/decisions.json` | Final outcome, linked scan and reasons for deferrals. A null reason means eligible, not necessarily applied. |
| `update-*/manager.jsonl` | Timestamped validation and promotion stages |
| `events.jsonl` and `checkpoint.json` inside each run | Omega events and saved workflow state |
| `nightly.json` and `nightly.jsonl` | Schedule checkpoint and execution history |

Rerun the same command after interruption. An unchanged inventory, project path and Node version allow an unfinished scan to resume. An in-flight request may repeat. A SQLite lock prevents concurrent managers. The manager restores incomplete file moves before loading Omega and repeats validation instead of trusting stale checks. **Do not delete `.update-work` during recovery.** If npm cannot start because `package.json` is between moves, run `node src/manage.js` first.

## GitHub Actions is separate from local updates

`.github/workflows/quality.yml` runs tests and coverage on pushes to `main`, pull requests targeting `main`, and manual dispatch. Keep **Automatic Analysis** enabled in the linked SonarQube Cloud project for GitHub changes. Cloud analyzes the repository independently; Actions does not run a second scanner or upload its coverage report. No Sonar token is needed in Actions. Local maintenance still checks the local SonarQube gate before promotion. Local scans do not populate Cloud history.

## Omega references

- [Recipe 39: Crash-safe workflow](https://github.com/future-agi/omega/tree/main/examples/cookbook/39-crash-safe-workflow)
- [Recipe 41: Nightly scheduled agent](https://github.com/future-agi/omega/tree/main/examples/cookbook/41-nightly-scheduled-agent)
