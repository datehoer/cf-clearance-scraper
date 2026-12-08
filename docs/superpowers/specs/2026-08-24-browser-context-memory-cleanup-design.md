# Browser Context Memory Cleanup Design

## Goal

Stop successful and timed-out `source` jobs from retaining Puppeteer page,
listener, and context state after the request has finished, without changing the
public API, retry behavior, or absolute request deadlines.

## Verified production symptom

The production Pods show a repeatable sawtooth instead of a transient resource
spike:

- each process starts near 300-330 MiB working set;
- memory rises with completed jobs to roughly 1.5-1.8 GiB;
- V8 aborts near its 1.02 GiB JavaScript heap limit after about 35-41 hours;
- Kubernetes reports exit 139 and restarts the process; it is not a cgroup
  `OOMKilled` exit 137;
- CPU and queue depth remain well below their configured limits.

The deployed `source` endpoint creates one BrowserContext and Page per job. It
adds anonymous `request` and `response` listeners, never explicitly closes the
Page, and depends on `context.close()` to release the complete object graph.
When the browser deadline wins, `withBrowserContext()` returns promptly and
starts context cleanup in the background, but the endpoint operation is not
notified that its result is no longer needed. Its Promise and page listeners can
therefore continue past the caller's terminal timeout.

## Constraints

- Preserve the synchronous HTTP contract and existing status codes.
- Preserve prompt `BROWSER_TIMEOUT` and `REQUEST_ABORTED` responses. Cleanup may
  continue in the background if Chromium does not respond; it must not extend
  the original deadline.
- Keep one shared Browser per Pod and one isolated BrowserContext per job.
- Do not change Kubernetes resources, Redis topology, worker concurrency, or
  ATSCrawler callers in this change.
- Do not add periodic Pod or Browser recycling as a substitute for cleanup.

## Considered approaches

### 1. Request-scoped cancellation and explicit Page cleanup (chosen)

Give every browser operation a lifecycle signal owned by
`withBrowserContext()`. The signal aborts when the external request aborts or the
browser timeout expires. The `source` endpoint uses it to settle its pending
response wait, detach listeners synchronously, and close its Page in `finally`.
Context cleanup remains centralized and idempotent.

This is the smallest change at the retention boundary and preserves current
deadlines.

### 2. Periodically restart the Browser

Recycling the shared Browser after a job count or memory threshold would bound
growth, but it would interrupt concurrent work and conceal the retained-object
path. It remains an operational fallback only if explicit cleanup does not
flatten a soak test.

### 3. Run browser work in disposable child processes

Process isolation guarantees reclamation after exit, but requires a new IPC,
supervision, and failure model. It is disproportionate to the current service
and is outside this fix.

## Chosen design

### Browser operation lifecycle signal

Extend the existing lifecycle control in `src/module/browserTask.js` with an
internal `AbortController`:

1. an already-aborted caller signal, later caller abort, or browser timer calls
   the existing single-settlement `stop()` path;
2. `stop()` aborts the internal controller exactly once before publishing the
   classified lifecycle error;
3. call each endpoint operation as `operation(context, { signal })`;
4. existing one-argument operations remain compatible because JavaScript
   ignores the extra argument;
5. release still clears the timer and removes the external abort listener.

The internal signal is cancellation notification, not the public error. The
outer lifecycle race remains authoritative for returning the existing
`BROWSER_TIMEOUT` or `REQUEST_ABORTED` object.

### Source Page ownership

Make `src/endpoints/getSource.js` explicitly own everything it creates:

- keep the current proxy authentication and exact URL/status response matching;
- remove request interception because every intercepted request is immediately
  continued unchanged;
- use named response and abort handlers so both can be removed deterministically;
- reject the endpoint's internal response wait when the operation lifecycle
  signal aborts;
- in `finally`, remove both handlers before awaiting any browser operation;
- explicitly close the Page once with a cleanup helper;
- leave BrowserContext closure to `withBrowserContext()`.

Detaching listeners before awaiting `page.close()` ensures no callback retains
the request closure even if Chromium cleanup is slow. Explicit Page closure on
the normal success path avoids relying on BrowserContext teardown to release
Page-level CDP state.

### Page cleanup semantics

Add an idempotent `safeClosePage()` beside `safeCloseContext()`:

- a WeakSet prevents duplicate close calls;
- errors that only report an already-closed target are suppressed;
- unrelated transport or cleanup failures remain observable;
- if the endpoint already has a primary error, attach a later Page cleanup
  error as `cleanupError` instead of replacing the primary classification.

Context cleanup keeps its current deadline behavior: a timed-out request may
return while close remains pending, but the operation has been cancelled and
its Page listeners have already been detached.

## Error and race behavior

- A successful matching response returns the same HTML and status as today,
  after Page cleanup completes.
- Navigation, content, or listener callback errors remain the primary error.
- Browser timeout remains retryable HTTP 504 through the existing worker and
  producer mapping.
- Client abort remains non-retryable status 499 internally and produces no HTTP
  body after the client disconnects.
- A lifecycle abort and matching response racing in the same turn settle the
  endpoint once; cleanup runs once in either case.
- Late response events cannot execute request work after listener removal.
- Page and context cleanup failures are observed without creating unhandled
  Promise rejections.

## Tests

Use test-first regressions in the existing Jest suites:

1. `tests/browserTask.test.js` proves the operation receives a lifecycle signal
   that aborts on browser timeout and caller abort, without changing the
   classified outer error.
2. `tests/endpointInjection.test.js` proves successful source extraction removes
   response and abort listeners, closes the Page once, and closes the context
   once.
3. The endpoint suite proves browser timeout settles the pending source wait,
   removes listeners, and starts Page/context cleanup without waiting past the
   original deadline.
4. Navigation and content failures keep their original error while still
   removing listeners and closing Page/context once.
5. Page cleanup failure preserves an existing primary error and produces no
   unhandled rejection.
6. Existing BrowserContext late-acquisition, late-cleanup, and deadline tests
   remain unchanged and green.

Run the focused browser lifecycle and endpoint suites, the complete configured
Jest suite, syntax checks for modified JavaScript files, and `git diff --check`.
No external crawler or target request is part of verification.

## Scope

Expected implementation changes are limited to:

- `src/module/browserTask.js`
- `src/endpoints/getSource.js`
- `tests/browserTask.test.js`
- `tests/endpointInjection.test.js`
- the implementation plan derived from this design

No deployment, Kubernetes, ATSCrawler, proxy, queue, public schema, or resource
configuration changes are included.
