# JobDiva Turnstile validation — 2026-10-28

The current Camoufox service can produce a token that JobDiva accepts after the
solver browser context has closed. The caller must send both
`cf-turnstile-token` and `fingerprint` to JobDiva. Returning a token from the
scraper alone does not establish that authentication succeeded.

## Service change

JobDiva's current portal bundle renders its widget with `action: "portal"`.
Previously the service rejected this input at schema validation and the minimal
render page only accepted a site key. Minimal mode now accepts an optional
`action` and forwards it to `turnstile.render`. Render options are JSON encoded
and escape `<` before insertion into the script. Existing requests without an
action and the `{ token, code }` response contract are preserved.

The action is limited to 1–32 alphanumeric, underscore, or hyphen characters and
is rejected for modes that cannot apply it. The full-page mode uses the page's
own widget configuration.

An otherwise identical browser control without an action also passed JobDiva
authentication. This change matches the frontend protocol; the evidence does not
establish action omission as the cause of the production failure.

## Bounded live checks

An isolated local service exercised the actual HTTP endpoint, BullMQ queue,
encrypted result path, and Camoufox browser against the real JobDiva widget.
Redis ran in a dedicated disposable container bound to loopback. No Cloudflare
SDK or JobDiva response was mocked in these live checks.

Fresh tokens were replayed by an independent Node HTTP client. The solver context
was already closed before each replay. The two cases used different fresh tokens:

| Request | Without fingerprint | With a stable fingerprint |
| --- | --- | --- |
| `auth/a` | HTTP 403, `Captcha verification failed` | HTTP 200 with auth token and portal ID |
| `job/listall`, count 2 | Not attempted | HTTP 200, 2 records, total 7,067 |
| `job/getmore`, count 2 | Not attempted | HTTP 200, 2 records |
| Exact requested job detail | Not attempted | HTTP 200, matching ID and 15,347-character description |

The positive flow took 11.386 seconds. The browser had zero remaining contexts;
the service and owned Redis container were removed afterwards. Separate direct
replays succeeded both with and without the frontend's Basic Authorization
header when the token and fingerprint were present.

A further pair of probes used the ATSCrawler project's configured proxy with a
fresh sticky session. The actual minimal-mode endpoint generated each token via
that proxy, then an independent `curl_cffi` client replayed it through the same
proxy session after the solver context closed. Without fingerprint,
authentication returned the same 403; with fingerprint, authentication, the
two-record list, and the exact requested full detail all returned HTTP 200.
These probes exercised endpoint code directly rather than the queue/HTTP wrapper.

For these diagnostic replays, the fingerprint was a fresh SHA-256 hex value held
stable across that session's requests. This proves acceptance for these samples;
it does not establish that arbitrary fingerprints will remain supported. The
official frontend derives its fingerprint from browser properties and canvas
data and caches it separately from the auth token.

## Regression coverage

- The schema/action rendering regressions failed before the change and passed
  afterwards; the original no-action token path remains covered.
- The normal suite passed 590 tests; 35 opt-in integration tests were skipped.
- Six real Camoufox browser fixture tests passed separately, including action
  forwarding, default minimal rendering, full-page token extraction, an offscreen
  interactive widget, and AWS WAF session behavior. Their SDK responses are local
  fixtures, separate from the real-token checks above.

Sanitized local evidence is under `workspace/jobdiva/`: `http-e2e.json`,
`external-probe.json`, `action-probe.json`, `proxy-probe.json`, and the unit/browser
logs. Runtime tokens, credentials, and cookies were not persisted in those reports.

## Crawler integration boundary

The ATSCrawler caller still needs a separate change. Its source-response adapter
expects `source`, so a successful `{ token, code }` response currently becomes
`response missing source`. Its JobDiva requests also omit fingerprint and
Turnstile headers. Merely switching the middleware's mode cannot repair that.

The caller must request a fresh minimal-mode token at the portal's page origin,
attach it and a session fingerprint to authentication, and preserve those headers
on list/detail requests. Checker auth caching must preserve the associated
fingerprint rather than reusing an auth token in a different verification
session. Access or solver failures must continue to produce an unknown result.

This service PR does not change crawler/checker code, production configuration,
data, releases, or running services. It establishes a working service-side path
and the remaining caller contract; it is not a production recovery claim.
