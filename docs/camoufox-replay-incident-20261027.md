# Camoufox replay incident audit

Audited on 2026-10-27 using existing local source, replay output, the original
Codex tool-call record and the previous boot's accessible user journal. No
browser or load test was started during this audit.

## Findings

The replacement experiment has confirmed resource-protection and lifecycle
gaps. These are execution defects; they do not establish the host outage's
specific CPU, memory, kernel or browser trigger.

- The earlier capacity preflight had already saturated the two-core host
  (`camoufox-experiment-20261027.md`). Nevertheless, the final candidate and
  replay both used six workers (`workspace/benchmark/camoufox-coop.env`,
  `full-summary.json` and the user journal's recorded replay command).
- The recorded candidate `systemd-run` command set `RuntimeMaxSec=14400`,
  `Restart=on-failure`, `RestartSec=2` and `TimeoutStopSec=20`, but no
  service-specific CPU, memory, swap or task limits. A wall-clock lifetime
  limit does not bound those resources.
- The existing browser recycle check reads only Node's
  `process.memoryUsage().heapUsed` (`src/module/browserManager.js:421`). It
  does not measure Firefox or its subprocesses. The experiment's job-count
  recycle threshold was 1,500, above the 1,000-event sample size. There was
  no browser reconnect or recycle event in `coop-server.log`.
- Replay and candidate were separate transient services with no recorded
  dependency that stops the candidate when replay fails. `replay.py` also
  has no service shutdown in a `finally` block. Candidate navigation events
  continued after replay exited. This does not prove that browser children
  leaked, but the experiment did not ensure their termination on failure.

The browser manager, context cleanup, Turnstile loop, runtime and configuration
files above have no local changes relative to the experiment's base commit.
The migration changed browser launch and SDK evaluation but did not adapt the
existing resource safeguards to the new engine.

## Local timeline

| UTC on 2026-10-27 | Beijing time | Evidence |
| --- | --- | --- |
| 04:39:03 | 12:39:03 | User journal: final replay starts with `--concurrency 6 --engine-concurrency 6 --timeout 145`. |
| 05:13:12.060 | 13:13:12.060 | Last `http_request_completed` event in `coop-server.log`. |
| 05:22:53.791 | 13:22:53.791 | `full-summary.json` records 390 of 1,000 results, including six client timeouts. |
| 05:28:57 | 13:28:57 | User journal: replay exits with status 1; progress log ends with a 45-second readiness recovery failure. |
| 06:06:47.844 | 14:06:47.844 | Last candidate `source_navigation_finished` event. |
| 06:20:50 | 14:20:50 | Current boot begins according to `journalctl --list-boots`. |

Application event timestamps show when the process produced each log event;
they are not independent evidence of the operating system's scheduling or log
delivery latency. The supplied earlier diagnosis reports delayed system logs.

## Evidence boundaries and next validation

The saved run contains 360 pages classified as content, of which 126 contain
JobPosting. Generic content classification does not prove correct job identity
or preservation of all original service modes. No 1,000-case acceptance result
exists for this candidate.

The current account can read user-service logs but not the previous boot's
kernel/system logs; `sudo -n journalctl` requires a password. This audit
therefore cannot independently verify an OOM, kernel lockup, or the previously
reported system-service timeouts. Current post-reboot free memory is not
evidence of memory use during the incident.

Before another browser run, enforce and read back limits on the entire
experiment process group, include Firefox children in resource sampling, and
verify that timeout, cancellation and replay exit terminate the candidate and
its descendants. Begin with one worker and a short bounded batch; use observed
resource use to decide whether to expand. Keep the saved sample and result
files unchanged. Production merge, deployment and restart still require the
user’s explicit authorization.

Original command evidence:
`/home/jobright/.codex/sessions/2026/10/27/rollout-2026-10-27T00-45-57-01a17ad2-2e61-7083-b0fd-2b3fbb96e07b.jsonl`,
tool calls at 04:30:31.046Z and 04:39:03.722Z. This document deliberately
omits local credentials, proxy values, request payloads and page HTML.

## Guarded continuation completed

The [completed replay](camoufox-1000-replay-results-20261027.md) implements the
resource limits, whole-process monitoring and cleanup required above. The
1,000-event sample and both explicit recheck cohorts are complete, and all
task-owned containers and the private network were removed. The original
host-outage trigger remains unconfirmed; the completed bounded experiment
does not establish that cause or production acceptance for all service modes.
