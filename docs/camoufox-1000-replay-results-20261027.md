# Completed Camoufox source replay

The original 1,000 frozen production request events are fully covered: 837
distinct target inputs across 73 domains, all in `source` mode. The initial
390 result records remain byte-for-byte intact; the continuation added the
remaining 610. Six historical client timeouts and 53 queue timeouts were then
rechecked separately, once each.

The guarded runs lasted from 2026-10-27 06:56:58 UTC to 09:23:02 UTC. Cleanup
was independently verified at 09:27:26 UTC. No production service was changed.

## Results

| Result category | Original 1,000-event pass | Latest result after explicit rechecks |
| --- | ---: | ---: |
| HTML with JobPosting | 333 | 354 |
| Other HTML content | 560 | 598 |
| JSON content | 4 | 4 |
| Service errors | 86 | 33 |
| Insufficient content | 9 | 9 |
| Target HTTP 404/410 | 2 | 2 |
| Client timeout | 6 | 0 |
| Total events | 1,000 | 1,000 |

The first pass returned content on 897/1,000 events. All six historical client
timeouts returned content on recheck (four JobPosting pages and two other HTML
pages). All 53 queue timeouts returned content under a separate one-worker
recheck (17 JobPosting pages and 36 other HTML pages). These queue timeouts
occurred during the frequent browser-recycle policy; they must remain visible
as first-pass service behavior.

The latest result view therefore contains content on 956/1,000 events (95.6%).
This includes explicit second attempts and is not a first-pass success rate.
The remaining service errors are 24 challenge timeouts, eight navigation
failures and one browser timeout. The nine insufficient-content results and
two target 404/410 responses are preserved separately.

Generic HTML is not proof of a valid job description. JobPosting is a structural
check; this experiment does not verify the identity of every job or downstream
ingestion. Real bulk coverage is limited to `source` mode. The earlier baseline
controls do not constitute a paired 1,000-event comparison, so this run does
not establish equivalent production behavior for all original service modes.

## Resource protection and monitoring

- Docker kernel limits, read back before browser startup: 0.8 CPU cores,
  2 GiB memory, zero swap and 384 tasks for the candidate, display, replay and
  monitor together. The isolated Redis container was limited separately to
  0.1 cores and 128 MiB.
- Started with one worker, then used two workers within the same hard limits
  after observing stable memory and successful browser recycling. Exact
  profile boundaries are retained in `run-metadata.json`.
- A 50-job recycle threshold let the first continuation segment reach the
  1,900 MiB watchdog at 435 total records. It stopped safely with 1,955 MiB
  sampled usage, no OOM, no swap and no remaining browser/display children.
- The recycle threshold was shortened to 10 jobs. Subsequent kernel memory
  peak was 1,326,608,384 bytes (1.24 GiB); sampled peak was 1,281,851,392 bytes.
  There were zero OOM kills and zero swap use throughout the guarded runs.
- The monitor recorded 856 resource samples, normally every ten seconds,
  including CPU, cgroup memory, anonymous memory, file cache, swap, process
  names, task counts and host available memory. The queue rechecks used one
  worker with a one-second gap between requests.
- Replay success, failure and cancellation share an owner that terminates
  the browser, display and replay process groups. Synthetic failure cleanup
  and the real watchdog exit both verified this behavior. Final Docker
  readback showed all four task-owned containers exited with code 0 and no
  OOM; the containers and private network were removed.

The replacement application files and browser executable match the recorded
candidate. Only the harness and local test configuration changed during this
continuation. The recovery uses the cached production image's Linux libraries
with the original mounted Node, Python and Camoufox runtimes, while the
preserved 390 records came from the earlier host-run environment.

## Local evidence

Private test configuration, request inputs and outputs remain in the ignored
`workspace/benchmark/` directory:

- `full-final-report.json`: raw first-pass results, explicit rechecks,
  latest-result totals, resource measurements, verification and cleanup.
- `full-results.jsonl`: immutable original 1,000-event result history.
- `full-latest-results.jsonl`: exactly 1,000 unique event IDs with an explicit
  `result_origin` for each retained or rechecked result.
- `safe-timeout-recheck-results.jsonl` and
  `safe-queue-recheck-results.jsonl`: the two bounded recheck cohorts.
- `safe-resources.jsonl`, `safe-resource-summary*.json` and
  `safe-final-cleanup.json`: monitoring, individual run outcomes and final
  independent cleanup readback.

Frozen sample SHA256:
`332d2777abb4fa807bc2f8ecfcde773f085f5d10d156628bda454f84383eae36`.
All 1,000 event IDs match that sample exactly; all original 390 records and
candidate application file hashes were verified unchanged.
