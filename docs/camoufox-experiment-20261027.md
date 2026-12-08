# Camoufox replacement experiment

The guarded continuation and targeted rechecks are complete. All 1,000 frozen
`source` events are covered. The first pass returned content on 897 events;
after separately rechecking six historical client timeouts and 53 queue
timeouts, the latest results contain content on 956 events, including 354
JobPosting pages. See the [completed results](camoufox-1000-replay-results-20261027.md)
for the breakdown, resource measurements and cleanup proof. The remaining
sections describe the experiment's history and implementation.

This branch replaces the browser worker with Camoufox Firefox. It has no Chromium
fallback or browser backend selector. The HTTP API, encrypted queue and VM worker
remain the service contracts.

The experiment runs in an isolated local worktree. No production deployment was
changed. The original experiment was host-run. The merge preparation now packages the
same pinned browser and Python driver in Docker, adds browser CI checks and
uses the guarded one-worker / ten-job recycle defaults. The historical replay
below still describes its original runtime and has not been reclassified as an
image-wide or production acceptance result.

## Reproduction

Use a Python environment with `requirements-browser.txt`, and configure
`CAMOUFOX_PYTHON` and `CAMOUFOX_EXECUTABLE` in the isolated service `.env`.
The executable is the Linux build even when its browser identity is Windows.
The Node worker uses the matching official Playwright driver bundled with Python
Playwright, rather than Patchright's Chromium-specific driver.

| Component | Version |
| --- | --- |
| Baseline | Current production image, digest `sha256:980774c51c5e7a5b383ce793f24f7d160159cddb457835ac70bb1cb52fee3e52` |
| Camoufox Python | 0.5.8 |
| Playwright | 1.62.0 |
| Camoufox browser | Linux x86_64, Firefox 156.0.1-beta.36 |
| Browser archive SHA256 | `72637885ee67c93466ad377831c647192f8f08fb5c6fd9279de1320b49dd2b53` |

Native page SDK access uses Camoufox's explicit main-world evaluation. This is
required for the Turnstile and AWS WAF endpoints; ordinary evaluations cannot
read the page's own JavaScript objects.

The final candidate also sets Camoufox's documented `disable_coop=True` option.
This allows interactions with cross-origin challenge frames. Chromium-specific
launch flags and MouseEvent patches are removed; there is no old-browser
fallback.

## Real request dataset

The frozen sample contains 1,000 distinct retained production request events,
837 distinct target inputs and 73 domains. Repeated targets are separately
observed events, not manufactured duplicates. All events use browser `source`
mode; none belong to Njoyn.

Dataset SHA256: `332d2777abb4fa807bc2f8ecfcde773f085f5d10d156628bda454f84383eae36`.
Private inputs, local credentials and results remain in ignored `workspace/`.
Proxy credentials, cookies and page HTML are not exported into the dataset or
result records. Both sides use the same target and proxy policy per pair, with
two workers per engine, a 120-second browser deadline and a 145-second client
budget. Both services restart on failure and must pass readiness before a request.

The baseline is a local copy of the exact production image. Redis writes go to
an isolated loopback Redis instance, never the production queue.

## Results

The initial Linux-identity run stopped after 15 completed pairs when five
old-success/new-failure cases appeared. The baseline returned content on 15/15
requests, including seven JobPosting pages; Camoufox returned content on 10/15,
including four JobPosting pages. The regressions cover Leidos, Citadel, YMCA and
MyEyeDr, with Leidos appearing twice. These failures remained Cloudflare
challenges until the 120-second deadline.

This is a failed initial acceptance check, not a completed 1,000-pair result or a
production success-rate estimate. A generic page with text is weaker evidence
than a JobPosting and is not proof of successful crawler ingestion.

One standalone Windows-identity probe returned the Leidos JobPosting directly.
The final prototype therefore uses Windows identity and native humanized mouse
movement. The same four affected domains were rechecked through the full local
service API: the baseline returned content on 4/4; Camoufox returned the Leidos
JobPosting on 1/4. Citadel, YMCA and MyEyeDr still reached the 120-second
Cloudflare challenge deadline.

The default-options run stopped after 708 cases: 128 contained JobPosting,
376 returned other HTML, three returned JSON, 194 reached the Cloudflare
challenge deadline, six had insufficient content and one returned a real
404/410. Its data is preserved separately. That run included one externally
signaled termination and a resume; the termination origin was not established.

With `disable_coop=True`, the four previously regressed domains all returned
content through the full service API, including the Citadel and Leidos
JobPosting pages. Both structured job titles match the old-image controls.

The fresh 1,000-event replay against that candidate stopped with 390 recorded
results: 126 JobPosting pages, 234 other content pages, 17 service errors, six
insufficient-content pages, one 404/410 and six client timeouts. It used six
workers on the two-core host despite an earlier saturated capacity preflight.
This is an incomplete experiment, not replacement acceptance. The exact frozen
dataset was reused; default-options results remain separate. The old-version
checks above are separate paired controls, not a 1,000-pair A/B comparison.
See the [incident audit](camoufox-replay-incident-20261027.md) before resuming.
The `getSource.js` file is
byte-for-byte identical to the production image (SHA256
`8ad410aba9fef2f83b941b0d3926115a290bb008be5fb6faaca640c65cd05df6`).

The remaining 610 events resumed at 06:56 UTC with one worker in a Docker
cgroup capped at 0.8 CPU cores, 2 GiB memory, zero swap and 384 tasks. The
candidate, Xvfb, replay and monitor share that cgroup and one cleanup owner;
Redis is a separate task-owned container capped at 0.1 cores and 128 MiB.
Effective kernel limits and termination of a child process group were verified
before any browser request. The first ten resumed events completed before the
remaining queue continued. A watchdog stopped the first segment at 435 total
records when the cgroup reached 1,955 MiB; the container exited without OOM or
swap and left no browser or display children. The continuation shortens browser
recycling from 50 jobs to 10 jobs while retaining the same hard resource limits.
The original 390 result records are preserved byte-for-byte; fresh results
append to the same frozen sample. Resource samples are saved every ten seconds
in ignored `workspace/benchmark/safe-resources.jsonl`.

The recovery uses the cached production image's Linux libraries with the same
mounted Camoufox executable, Python environments, Node executable and candidate
application files. Its environment differs from the original host-run segment;
the two resource profiles must remain distinguishable in the final report.

Local browser fixtures passed all 18 source cases and all four token/session
cases in separate test processes. They cover HTTP statuses, redirects, History
API, challenge clearing/timeout, cancellation, context cleanup, Turnstile SDK
access, AWS token acquisition, cookies and headers. Fixture token success does
not prove acceptance by an external target server. Real browser suites must run
in separate Jest processes because the native driver's process is shared across
Jest VM lifetimes.

A six-worker capacity preflight saturated this two-core host and is excluded
from the comparison. An earlier interrupted preflight also exposed a baseline
Patchright `Cannot find parent object` process crash; results collected after
that crash were excluded. The low-concurrency comparison had a live control.
