# Trace list and Span isolation verification, 2026-12-15

The [follow-up to #299](https://github.com/antgroup/ai-vision/issues/299#issuecomment-7727140631) could be reproduced with synthetic Codex data. One oversized candidate outside page one could block every page. The paired changes keep verified rows visible, report unresolved filter matches and preserve the tree when one Span body cannot load.

The checks used this AI Vision change over `18a93ff5`, [SigNoz fcdc95df](https://github.com/ob-labs/signoz/commit/fcdc95df9d85d0dc56781126281779d0b971d004) over `ca9a9b36`, local macOS arm64 processes and a disposable Linux arm64 seekdb 1.4.0.0 container with 4 GiB of memory. SQL fixtures exercised the Go HTTP handlers, Python provider and worker. The browser used the production frontend build in Chromium, with fixture login, Space, Agent and routing. List and detail responses came from the Django views and the local storage service.

## Review follow-up on confirmed matches and page recovery

The original mixed lease test checked that a long sort value left its neighbors intact. It used an unfiltered list, so it missed a second problem. The worker discarded a confirmed match and tried to prove it again from display metadata. That metadata cannot establish a name or content match.

The follow-up paired the [AI Vision worker](https://github.com/antgroup/ai-vision/commit/c06e5a17603ca3f487237cba298f3b95e73fd06a) with [SigNoz 5b1ab071](https://github.com/ob-labs/signoz/commit/5b1ab0717efae8a78df41d7789d6fb2b43e8fce1). A temporary SQL fixture used nine single-Span Traces. The SDK attribute `langfuse.trace.name` supplied long names because the storage column for Span names allows 512 characters. Eight names matched `xxx`. The fixture included 1,024 repeated characters, a shared prefix, Unicode, a 70 KiB name and oversized tags. Requests went through a Django view with synthetic access, the real worker, HTTP handlers and seekdb.

| Order with page size 1 | Initial pair `c25b8bcb` / `fcdc95df` confirmed / unknown | Revised pair confirmed / unknown |
| --- | --- | --- |
| Start time descending | 6 / 2 | 8 / 0 |
| Name ascending | 2 / 6 | 8 / 0 |
| Name descending | 2 / 6 | 8 / 0 |

All three orders ran with and without an MCP filter, first without projections and then with three of nine Traces projected. All 12 revised cases returned the same eight IDs across 96 pages, six normal previews and two partial rows per result. All 48 content pages retained valid Span locators. The largest stored key measured 2,047 bytes. Strings longer than 990 UTF-8 bytes sharing that prefix use Trace ID in the requested direction, so later bytes do not determine their order. All eight stored query identities checked differed from the original opt-in identities. The same inputs kept their old identities with partial summaries disabled.

The refresh check used Chromium with a mocked list API. With 10 rows per page, the confirmed count fell from 47 to 35 while page 5 was open. One request fetched page 4 and showed its five remaining rows, preserving both filters and the notice about two unresolved Traces. The two zero-hit states with and without unresolved items triggered no extra page request.

![Recovered last page with the original filters](evidence/trace-isolation-20261215/recovered-last-page.png)

The earlier throughput and large-source measurements below apply to the initial pair. The follow-up targeted correctness and did not repeat the full stress matrix.

## What the earlier tests missed

[The earlier run](trace-list-capacity-20261211.md) covered large windows and 23.55 MiB of input in one Trace. All its individual Traces fit the background reader. [#301](https://github.com/antgroup/ai-vision/pull/301) removed the ordinary foreground raw-window read. Page size still limits the rows returned. The worker has to account for the entire candidate set before it can calculate filtered counts, order and page membership. A single rejected source used to fail the job before page one. Reducing the page size to one did not help.

Prior local checks held SigNoz at `13f9d3a7` to isolate that change. Each page requested 20 rows, ordered by descending start time. The five oversized Traces were deliberately placed last.

| AI Vision | SigNoz | Pages 1–4 | Pages 5–6 |
| --- | --- | --- | --- |
| `b3f4da0c` before #301 | `13f9d3a7` | 20 rows each | HTTP 413 / 3036 |
| `643ed55c` with #301 | `13f9d3a7` | HTTP 409 / 3040 after preparation | Same failure |
| `4d5814f6` | `ca9a9b36` | HTTP 409 / 3040 after preparation | Same failure |
| Paired changes | `fcdc95df` | 20 ordinary rows each | 18 ordinary + 2 partial, then 3 partial |

The previous browser probes on `6ed27a94` / `b54733e2` and `4d5814f6` / `ca9a9b36` reproduced the same failure. Moving the fixture past the 15-minute idle deadline changed the reported cause from `source_trace_payload_limit` to `preparation_expired`. The new regression checks retain the recorded cause and retry expired partial rows without discarding healthy rows.

## Oversized candidates and missing evidence

A local test overlay created 98 ordinary Traces and five measuring 159.20, 165.17, 194.65, 205.50 and 263.42 MiB by the source estimator. The largest had 765 Spans. None of its Spans approached 32 MiB. The worker ran immediately between requests, excluding scheduler and browser polling delays.

| Check | Result |
| --- | --- |
| One day, no projections | All 103 IDs in order across six pages without duplicates. First usable page took 988 ms |
| 31-day selection, 98 projected and 5 deferred | Same six pages and five partial rows. First usable page took 270 ms |
| Input keyword, hit and miss | 98 or 0 confirmed matches plus 5 unresolved in each case. Both return `complete=false` |
| Span count greater than 500, then exact ID | 3 and 1 confirmed respectively with no unresolved matches |
| 25 warm keyword requests across five pages | Median 10.08 ms and P95 23.42 ms |
| Large Trace detail | All 765 nodes in a 599,648-byte outline. Selecting the last node returned its body |
| 32 MiB minus one byte, exactly 32 MiB and one byte over | Only the last node was marked unavailable and refused a direct storage read. HTTP encoding and client limits apply separately |
| One oversized attribute, event or legacy payload | Tree and healthy sibling stayed available. Mixed selected batches rejected the entire selection when any member exceeded the limit |
| Exact ID and content predicate | Normal source matched directly. One 33 MiB value or two 17 MiB values triggered the early guard. A two-Span fixture used a row limit of one. The Django 10,001 count case used a mock |
| 499 then 500 distinct tags | 499 remained visible. Both 500 on one row and 499 + 1 across rows omitted only tag suggestions. Explicit tag filtering still matched |

For normal rows, IO previews are capped at 1,024 characters per field. The per-Trace source ceiling is 128 MiB or 100,000 Spans. The per-Span ceiling is 32 MiB. Estimates include variable columns and 6,144 bytes per Span. A prepared envelope has 64 KiB and its binary sort key has 2,048 bytes. Above a local limit, verified metadata can establish identity, time and Span count. Missing content cannot prove a negative match. The [operational limits](../deployment/en/trace-read-model.md) still apply to the whole request.

## Browser behavior

The browser fixture has nine ordinary Traces and one three-node Trace with a 33 MiB child. It is separate from the six-page benchmark.

1. The list returned 3039, then all ten rows. Show IO remained on. Ordinary rows retained previews, and the inline badge kept all ten rows at 42 px. [View the list](evidence/trace-isolation-20261215/list.png).
2. Selecting the marked node displayed its identity and local notice without a body request. [View the oversized node](evidence/trace-isolation-20261215/span.png).
3. Selecting its sibling issued one direct request and displayed its input and output. The same tree remained visible. [View the healthy node](evidence/trace-isolation-20261215/healthy.png).

## Wide-window stress

The checked-in stress fixture used 2,143 physical candidates, 2,142 matching Traces and 593.24 MiB of estimated source. This fixture measures ordinary filtering independently from the five oversized candidates above. See [measurements by filter and page](evidence/trace-isolation-20261215/measurements.json).

- Without projections, initial background preparation took 29.26 s and peaked at 215.2 MiB worker RSS. The separate indexing run took 85.87 s and peaked at 256.3 MiB. Foreground peak RSS was 72.9 MiB. These are Python process measurements.
- After indexing, 11 of 20 filters returned immediately in 47–166 ms. Nine returned 3039 and took another 2.41–4.77 s with direct worker execution. The managed worker's combined input and output search returned 27 matches in 9.35 s through the next provider read.
- Each filter ran on two pages at limits 5 and 20, with 30 requests per combination. All 2,400 warm reads passed without worker source reads. P95 across individual variants ranged from 6.67 to 72.84 ms.
- Two concurrent callers completed 600/600 mixed list reads, P95 52.8 ms. At eight concurrent callers the application admitted 10/40 and storage admitted 6/24 in separate burst tests. Other calls returned the expected busy code 3037. All six subsequent reads succeeded.

### Same-database comparison

An initial stress run took 14.83 s after the pending response for a Trace ID keyword sorted by name. Four alternating pairs then showed a first usable median of 5.06 → 7.06 s versus the prior code. The final change groups validated nonmatches of equal encoded size in each 25-item lease. It retains individual source checks and cache charges. Unknown, partial, foreign and matched rows bypass this grouping.

For the final comparison a local Go overlay switched prepared-query methods between `ca9a9b36` and this change. The Python harness switched preparation modules between `18a93ff5` and this change. Both used the same enrolled data, projection index, updated schema and other service code. Each case alternated execution order over four new windows with identical membership. First usable time includes registration, direct worker execution and the first successful read. Each side also ran 100 warm reads per case. The initial and final comparisons used separate disposable fixtures.

| Filter | First usable median, previous → final | Warm P50, ms | Warm P95, ms |
| --- | ---: | ---: | ---: |
| Trace ID keyword, name order | 8.29 → 7.54 s | 12.25 → 12.88 | 29.13 → 34.00 |
| Input keyword beyond the preview | 5.52 → 4.62 s | 16.40 → 15.85 | 18.36 → 18.01 |

The final code was faster on all four cold pairs in each case. Warm ID P95 rose by 4.87 ms, while input P95 fell by 0.34 ms. Even the ID baseline median varied from 5.06 s to 8.29 s between runs. The four cold samples per path are too few for a latency guarantee. Index coverage, competing work and polling delay still affect the first visible page.

## Reproduction and limits

Use a disposable database and set `SIGNOZ_TEST_OCEANBASE_DSN`, `SIGNOZ_TEST_NATIVE_PYTHON` and `SIGNOZ_TEST_AIVISION_BACKEND` to the database DSN, Python executable and absolute Django project directory. From the paired SigNoz checkout run the following.

```sh
go test -count=1 -timeout 10m -run '^Test(OceanBase(TraceListMetadata|TraceOutline.*|BoundedContentDetail|PreparedPartialUpgrade|PreparedTraceList(Isolation|FacetIsolation|WorkerRecovery))|PreparedExpiredFailureKeepsCause)$' ./pkg/modules/aivision
SIGNOZ_TEST_TRACE_LIST_STRESS=1 SIGNOZ_TEST_TRACE_LIST_FILTER_STRESS=1 \
  go test -count=1 -timeout 35m -v -run '^TestOceanBasePreparedTraceList$' ./pkg/modules/aivision
```

The permanent isolation fixture uses 22 rows with a 5 × 26 MiB Trace on page two. The 103-row, 765-node and paired timing probes used temporary overlays. Frontend regression suites used mocked APIs for the language, width, permission, revision, filter and cache transitions. These local runs do not establish production latency, original deployment behavior, OTLP ingestion, gateway authentication, released-image compatibility or results on other databases and architectures. Explicit raw, Session, diagnosis and complete-detail requests retain independent limits. Query admission, membership proof, encoded page size and tree structure can still stop the entire operation.
