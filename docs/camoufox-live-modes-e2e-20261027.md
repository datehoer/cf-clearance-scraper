# Camoufox live WAF / Turnstile checks — 2026-10-27

The local Camoufox service returned working AWS WAF sessions, and both Turnstile
token modes returned non-dummy tokens accepted by a live demo verifier. These
checks exercised the actual HTTP service, real browser network traffic, and real
target pages. No production service was deployed or restarted.

## AWS WAF browser engine

Two independent sticky proxy sessions acquired `aws-waf-token` using Ascensus
listing URLs `/jobs/search` and `/jobs/search?page=6`. Each session was replayed
against its listing and two current job details, preserving proxy identity and
returned browser headers.

| Replay | Results across six URLs |
| --- | --- |
| No token | 6 × HTTP 202 with `x-amzn-waf-action: challenge` |
| Returned complete cookies | 6 × HTTP 200: two listings and four complete JobPosting details |
| AWS token cookie alone | 5 × HTTP 200; one TLS transport error |

The four job details were Associate Financial Analyst, Senior Client Relationship
Manager MEP/PEP, and Product Manager – Product Governance in Pennsylvania and
Florida. Exact URLs, identifiers, description lengths, and response metadata are
in the acceptance report. This verifies `engine=browser`; the independent VM
engine was outside this browser replacement test.

## Turnstile min and max

The live target was [SolveGate's managed demo](https://solvegate.io/demo/managed),
with the production-format public sitekey declared on that page. Fresh tokens
were submitted to the demo's `/api/demo/verify` endpoint with `widget=managed`.
No Cloudflare SDK or verifier responses were intercepted or replaced.

| Mode | Direct connection | Project sticky proxy |
| --- | --- | --- |
| `turnstile-min` | Token accepted; hostname `solvegate.io` | Token accepted; browser operation 25.29 s |
| `turnstile-max` | Token accepted; hostname `solvegate.io` | Token accepted; browser operation 15.96 s |

Five distinct real tokens were accepted in total, including a further direct max
control. Arbitrary tokens and the official dummy token were rejected. Changing
one character inside a real min token was rejected through the project proxy;
the corresponding max negative control had a proxy connection timeout, so an
additional direct max token and corruption control were run and explicitly
accepted/rejected respectively.

The demo returned success when the same accepted token was submitted again. Its
backend may cache or replay a previous verification result; this test therefore
does **not** establish rejection of duplicate submissions by the demo. Cloudflare
documents single-use Siteverify tokens in its
[validation documentation](https://developers.cloudflare.com/turnstile/get-started/server-side-validation/).

## Fix and browser regression

The full demo places its widget below the initial viewport. The clicker previously
used page coordinates without first scrolling its target into view. Added a
bounded `scrollIntoViewIfNeeded` before measuring the widget parent and clicking.

All five browser fixture tests passed, including a new offscreen-widget case that
only emits a token after a real mouse click. The remaining fixtures cover min,
max, native AWS SDK acquisition, and cookies/headers, with zero contexts retained
after each case. Fixture tokens are mocks and are separate from the live results
above. `git diff --check` also passed.

## Failed attempts and limits

- The old `turnstile.zeroclover.io` document returned a Cloudflare 502 page. Min
  still produced one token using its existing key; that token was not verified.
  Max reached its bounded timeout.
- The NopeCHA min retry exposed Turnstile error `400070`. Cloudflare defines this
  as a [disabled sitekey](https://developers.cloudflare.com/turnstile/troubleshooting/client-side-errors/error-codes/).
  Its max attempt also encountered a proxy 407 and an unloaded page.
- Early SolveGate attempts through the proxy timed out and exposed 407 responses.
  Fresh bounded proxy rechecks after the viewport fix passed. Changes in session
  identity and the clicker occurred together, so this does not isolate a single
  cause for the earlier failures or establish a fleet-wide success rate.
- The official Workers demo, the current React Turnstile playground, and the
  inspected 2Captcha sample used testing keys. They were excluded from real-token
  acceptance counts. The official demo even accepted an arbitrary token in its
  test configuration.
- One Jest invocation mistakenly inherited the service's 384 MiB V8 heap limit
  and exited with a JavaScript heap allocation failure. Its evidence was retained.
  The successful retry excluded transformation of the bundled Playwright driver
  and gave only Jest a 768 MiB heap limit; service runtime remained 384 MiB.

All runs used one worker, a verified 0.8-core CPU cap, 2 GiB memory cap, no task
swap, and a 384-task limit. Redis was isolated with its own 0.1-core / 128 MiB cap.
The monitor included Firefox children. Peak main-container memory across these
runs was 1020.1 MiB; kernel OOM / OOM-kill counters and task swap were zero.
Owned containers and networks were removed and checked for leftovers.

This is a real functional sample for the Camoufox implementation. It is not a
high-concurrency, long-duration, or all-domain acceptance test. Nodriver was not
integrated or assessed in these service-mode checks.

## Evidence

- `workspace/benchmark/live-modes-20261027/acceptance-report.json`: consolidated
  metadata, preserved exceptions, resource summaries, and cleanup verification.
- `workspace/benchmark/live-modes-20261027/results.jsonl`: AWS comparisons and the
  original Zeroclover attempts.
- `workspace/benchmark/live-modes-20261027/solvegate-direct/results.jsonl` and
  `solvegate-postfix/results.jsonl`: live token acceptance and negative controls.
- `workspace/benchmark/live-modes-20261027/solvegate-direct/browser-regression.log`:
  five passing browser fixture tests.
- Each run retains its original logs, resource samples, and cleanup record.
  Reports store token hashes and lengths, never token values or proxy credentials.
