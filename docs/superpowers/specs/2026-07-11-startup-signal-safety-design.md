# Startup Signal Safety Design

## Problem

Before this change, `main()` installed the SIGTERM/SIGINT lifecycle only after
`runtime.start()` and HTTP listen complete. Once `runtime.start()` starts the
BullMQ Worker, the pod can own a shared-queue job while it still has no signal
handler. A Kubernetes termination in that interval uses Node's default exit
behavior and skips pause, drain, and close. BullMQ can recover the stalled job,
but only after an avoidable delay.

## Chosen design

Install the existing lifecycle exactly once, immediately after runtime
construction and before `runtime.start()`.

- `main()` owns a one-shot deferred server rendezvous. It publishes the server
  immediately after listen succeeds, or `null` once startup definitively stops
  before a server can exist.
- Before listen begins, `getServer()` returns `null` immediately. Once listen is
  invoked and can produce a late server, it returns the rendezvous. This avoids
  making `runtime.close()` wait on a server that cannot exist yet, which matters
  when closing runtime is what releases a stalled `runtime.start()`.
- Add an optional `getServer()` lifecycle dependency that may return a server or
  a promise for one. Lifecycle awaits the resolver and closes the resolved
  server inside its existing grace-deadline operation, while preserving the
  legacy `server` argument for callers.
- Expose `isShuttingDown()` from the lifecycle. `main()` uses it only at async
  startup boundaries, with a synchronous predicate so false checks do not add a
  microtask gap. Normal request shutdown continues to use `shutdown()`.
- After `runtime.start()`, stop startup if a signal has already begun shutdown.
- After HTTP listen resolves, publish the server before checking shutdown. If a
  signal arrived while listen was pending, await the same lifecycle shutdown;
  lifecycle owns the late close and its timeout. Do not set HTTP-started health
  in that case.
- On ordinary startup failure, publish the server or `null`, mark HTTP health
  false best-effort, and run `shutdown('startup-failure')` so server and runtime
  cleanup share one deadline. Direct close is retained only for injected test
  lifecycle doubles that do not expose `shutdown()`.
- Keep the existing idempotent runtime and lifecycle cleanup paths. Do not add a
  second temporary signal handler or split Worker startup into a new subsystem.

## Error and race behavior

- A signal during runtime startup invokes lifecycle shutdown. Runtime close
  does not wait on the server rendezvous before listen begins. Runtime close can
  therefore resolve its internal startup promise, after which pending startup
  steps stop and no later Worker step begins.
- A signal while listen is pending waits on the deferred rendezvous. When listen
  returns, lifecycle receives and closes that exact server before it can be
  marked started.
- A resolver or server close that never settles is bounded by the total grace
  deadline. Runtime cleanup is still attempted, and signal-driven failure uses
  the existing one-shot force-exit path.
- A normal startup failure rethrows its original error after deadline-bounded
  lifecycle cleanup and listener disposal. Cleanup failures do not replace it.
- Successful steady-state shutdown remains unchanged: readiness drains, Worker
  fetching pauses, HTTP/in-flight requests drain, and runtime resources close.

## Tests

Add regression tests that prove:

1. lifecycle installation occurs before `runtime.start()`;
2. SIGTERM during a pending runtime start prevents app creation and HTTP listen;
3. a runtime start released only by runtime close shuts down before grace without
   waiting for the pre-listen server rendezvous;
4. async server resolution and non-settling resolution/close stay within the
   lifecycle grace deadline;
5. SIGTERM while HTTP listen is pending closes the late server and never marks
   HTTP health as started;
6. startup failure with a non-settling close still attempts runtime cleanup and
   rethrows the original error;
7. existing normal startup and shutdown tests remain green.

## Scope

Only `src/index.js`, `src/module/lifecycle.js`, their focused tests, and this
design/implementation documentation are in scope. Queue semantics, endpoint
behavior, Kubernetes manifests, and public HTTP contracts do not change.
