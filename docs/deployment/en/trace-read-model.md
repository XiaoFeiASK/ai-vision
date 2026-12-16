# Native Trace and Session queries: operation and recovery

This reference applies to matching AI Vision and SigNoz source builds containing managed projection maintenance. Older released images may not contain these commands or contracts. External Langfuse retains its own query path. Raw Spans remain the source of truth; derived summaries can be rebuilt.

## Two emergency controls

| Process | Setting | Default | Effect |
|---|---|---|---|
| AI Vision backend | `AIVISION_QUERY_MODE` | `auto` | `auto` uses verified indexed pages; ordinary Trace lists fall back to background-prepared summary pages. Session and metrics reads retain complete hybrid/raw recovery. `raw` bypasses derived summaries for Trace lists, canonical Session lists and their facets. Filters retain the same meaning. |
| SigNoz | `SIGNOZ_AIVISION_PROJECTION_MAINTENANCE_ENABLED` | `true` | `false` durably suspends derived maintenance and serving across instances before untracked raw writes. Returning the process setting to `true` does not clear that suspension; explicit recovery is required. |

Environment changes require restarting the affected process. The Docker image blueprint, source blueprint and Kubernetes manifests forward both controls. Bounded list previews, batched Session summaries and Token query acceleration are standard implementation paths; they have no separate switches. Retired Trace/Session `legacy`/`shadow`/`prefer` and individual SQL strategy variables no longer select runtime behavior.

Deployment configuration is owned by [`deploy/`](../../../deploy/README.md). CLI vars and product Compose `.env` prefer `BACKEND_QUERY_MODE` and `DATA_BACKEND_PROJECTION_MAINTENANCE_ENABLED`; they map to the two application environment names above. These are aliases, not additional controls. Edit canonical `deploy/` inputs and run `make assets` in `aivision-cli/` to update embedded and Compose outputs. Reuse the original configuration, namespace and lifecycle entrypoint when applying changes.

## Automatic schema and maintenance

SigNoz creates the derived control/source/projection/coverage tables and applies a serialized, versioned migration. The standard projection schema includes `session_trace_tokens_v1` (`DECIMAL(65,0)`) and `session_billable_v1` (`TINYINT`) STORED generated columns. Both derive from `row_json`, including writes by older publishers. They preserve the existing SQL CASE and numeric conversion rules; they do not guarantee arbitrary-size integer precision.

A populated-table migration can consume write and storage resources. It uses a dedicated bounded migration connection; ordinary query deadlines and global database settings remain unchanged. A failure keeps derived reads ineligible and is retried. Raw ingestion and raw snapshot recovery remain available when their own schema and connection are healthy. A real permission, transport or malformed-response error is surfaced; it is never represented as an empty result.

The first managed migration rebuilds untrusted historical derived state, retaining raw Spans. Derived cleanup commits at most 256 rows per transaction, so raw writers can proceed between batches; an interrupted attempt retains OFF and resumes from remaining records. Explicit operator recovery has a four-minute server deadline and a 245-second client deadline; the client automatically sends the existing `timeout: 240` request header so the main API timeout middleware honors that operation budget. Ordinary query deadlines are unchanged. These deadlines apply to one resume HTTP request. The management command also performs one bounded projection iteration, so its total wall time can be longer; the supervised worker continues catch-up afterward. An ordinary restart at the current schema version preserves coverage and historical enrollment cursors. Multiple instances coordinate the migration lease and shared maintenance fence. A failed or interrupted migration can resume from the observed schema.

The normal backend entrypoint supervises the production Gunicorn API and `maintain_trace_read_model` together; explicit bootstrap commands bypass this server supervisor. The worker discovers live Agents, Spaces and enabled native trace routes, enrolls historical data, and refreshes dirty or context-stale Traces. New routes and credential/price-context changes are discovered without a per-Space process. Publication checks the current source revision; conflicting updates remain pending. Bounded snapshot/publication batches reduce transport overhead while retaining per-Trace revision checks.

For a source-run web server outside the normal entrypoint, run the worker under the same backend configuration:

```sh
python manage.py maintain_trace_read_model
```

`--once` runs one discovery iteration; `--limit` bounds Traces per route. The output reports enrollment, publication, deferred sources and conflicts. Historical enrollment completion does not by itself prove every summary is ready. A failed route retries without blocking later routes. The existing per-Space `project_trace_read_model` command remains a diagnostic tool.

## Reading while projections catch up

Framework dashboards use the same canonical Trace/Session queries as the Agent Trace page. Session tables use server pages of 10, 20 or 50 items; opening a Session retains that canonical grouping. Operation trends can use the typed SQL aggregation below. General metrics use versioned compact observation facts while the `statistics-v1` aggregate lacks complete cost provenance. The facts retain call identity, ancestry, timestamps, type, model/provider and normalized usage/cost, so nested-call ambiguity and unknown usage keep their raw-query meaning.

Clean summaries in the dedicated metrics window exclude message bodies and IO previews; dirty or unavailable summaries retain complete raw recovery. Content predicates retain the complete-content path. Concurrent fallback sections with the same storage credentials, physical scope and frozen window share only an active snapshot read; completed snapshots are not cached. A read after completion executes again; concurrent refreshes of the same frozen window may join the active read. The event stream requests at most 200 latest operation keys and hydrates only their selected Traces, in batches of at most 100 complete source snapshots. Both source revision and maintenance generation must match the key selection; any change abandons the entire selection and rereads one complete raw window. Older compact windows without a generation proof use that safe raw recovery for split-step hydration. Atomic metrics/list queries and raw-only reads do not acquire a new derived-state dependency.

The additional facts keep the existing canonical/price projection context, so ready Trace and Session pages stay eligible during backfill. Matching data planes accept the worker's optional `required_supplement` predicate and refresh summaries missing the requested facts in bounded batches. Populating this JSON supplement does not require a table migration or switch; the optional typed statistics schema below is migrated separately. `supplementSupported=false` in worker output identifies an older data plane: ordinary dirty maintenance continues, but historical facts are not proactively added until the data plane is upgraded. During catch-up, dashboards missing facts select a complete raw snapshot; authentication, transport and malformed data remain errors. `AIVISION_QUERY_MODE=raw` also bypasses the compact dashboard path. Existing deployment aliases and the two emergency controls are unchanged.

Each response carries only the requested page of verified summaries and bounded IO previews. When the index cannot answer the query, the foreground registers a background job for the frozen authorization scope, time window, predicates, ordering and price context. Page number, page size and selected summary columns share the same job. Before serving page one, the worker must account for every candidate in the window. It reuses clean projections or reads bounded source pages for individual Traces.

A single nonempty scene equality can use the index of all scenes, including child Spans. For input/output keyword searches the worker accepts a literal match or miss only from a complete content index covering the entire Trace inside the window. Matching uses the stored lowercase text, including content beyond the preview. A model filter can reuse a single Span with a known model. Multiple Spans, missing proof, partial windows or stale projections retain source verification as appropriate.

The managed worker starts one batch per route, runs regular projection maintenance, then rotates among routes that finished a full batch during the remaining discovery interval. Each batch has at most 25 candidates. At the default settings the worker starts extra batches for up to two seconds and processes at most 500 preparation candidates per route per iteration. An in-flight batch can finish later. Short batches, conflicts and failures stop extra work for that route. `--once` retains a single preparation batch per route. Unmatched rows keep only identity, revision and eligibility for progress and counts after validation.

Workers give the next batch to the longest waiting job, measured from creation or its latest lease. They check pending source revisions in batches and reconcile stale candidates without a client poll. Only publication advances the idle deadline during worker recovery. An Agent-scoped query requires one known Agent across the selected Spans. Missing or mixed identities fail preparation. Only a known foreign Agent can be excluded.

When storage advertises `compact_nonmatch`, a verified miss sends only the Trace ID, revision, eligibility and match flag. This avoids a 64 KiB display-row failure for a Trace outside the results. Matching rows and workers talking to older storage retain full row validation.

When upgrading from an earlier development build of this feature, stop old workers, upgrade every SigNoz instance, then start the matching API and workers. This keeps claims and publications on compatible instances. The preparation key changed to prevent reuse of old Agent decisions. The regular projection index remains reusable.

On `503/3039`, reuse the returned `data.from` and `data.to` in milliseconds for all retries, including after a busy response. First-Trace detection in Hermes and Memory starts a fresh rolling window after an empty success or a change of Space or Agent.

SigNoz checks membership, source revisions and the maintenance generation in one repeatable-read transaction before serving a page. Pending work can return `3039`. A completed job can include partial summaries. With matching SigNoz, worker and API versions, recognized per-Trace capacity failures use scoped metadata. Storage adds a `summary_state` column to the prepared row cache and separates opted-in jobs from older jobs. On expiry it retries partial candidates and reuses valid healthy rows. A failure to verify scope still blocks publication.

- `summaryPartial=true` identifies the affected row. Its ID, selected time range, duration when known and Span count remain available. Any name or status is a display hint. Missing IO and usage stay unknown. External list enrichment skips this row.
- With partial summaries enabled, a prepared string sort uses up to 990 UTF-8 bytes, then the Trace ID for ties in the requested direction. Filtering still uses full values. A long sort key alone retains the normal preview. A display or facet overflow after filtering retains a confirmed match only after scope and revision checks. These jobs use a new cache key to avoid reusing prior exclusions.
- `meta.partialItems` counts affected candidates in the authorized window before filtering. Metadata can prove a match or exclusion. If the filter depends on unavailable content, `meta.incompleteItems` counts unresolved candidates and `meta.complete=false`. The total and pages include only confirmed matches. An empty page can still have unresolved candidates.
- Suggestions reflect available evidence. At 500 distinct values, a prepared page omits only that dimension's suggestions and lists its key in `meta.unavailableFacets`. Explicit filters still apply.
- For exact-ID content filters, the initial body read checks 32 MiB combined source and the lower of 10,000 Spans or the configured row limit. Exceeding this can trigger background preparation. In the drawer, a Span above 32 MiB keeps its tree position and skips body loading. Selected bodies have a 128 MiB aggregate source cap. The outline itself must fit 10,000 nodes and 16 MiB of encoded Spans. See the [isolation tests](../../testing/trace-isolation-20261215.md).

This requires both matching backends and the managed projection worker. A standalone source web server must also run `maintain_trace_read_model`. An older data backend or suspended maintenance produces an explicit failure, not a raw foreground fallback. `raw` mode, diagnosis/input-evidence requests and explicit Session member reads retain their existing bounded contracts. Ordinary summary lists accept the standard typed fields; full IO field selection and untyped dynamic attribute selection/filtering/ordering return `3027`. Use detail/IO endpoints for complete content and explicit raw mode for dynamic predicates.

Ready Session pages retain limits of 50 Sessions, 5,000 selected Traces and 16 MiB. Exceeding these ready-page bounds selects complete snapshot recovery. List previews contain at most 1,024 Unicode characters per serialized IO field; content search and detail/export use the complete recorded canonical content.

## OceanBase statistics aggregation

The current `statistics-v1` contract contains amounts and counts but cannot reconstruct `costCoverage` pricing sources, unknown reasons, subscription markers or list-price equivalents. After validating that response, general metrics fall back to the complete compact metrics window; `framework.events.timeseries` still uses verified typed operation counts, and recent-operation paging still hydrates revision-bound content. Compact facts retain canonical cost provenance and use the same request-local Space prices and projection context as raw fallback. Previously measured typed-metrics timings describe their recorded source only; they are not performance results for this pricing-compatible integration.

Matching data planes can serve common complete-window statistics from separate typed Trace and operation contribution tables. New tables default to explicit row storage; existing hybrid/column layouts remain usable without automatic conversion. Windows containing both a missing and an explicitly empty grouping key retain the existing window to preserve canonical group ordering. SQL returns counts, usage accumulators, model/provider groups and time buckets, plus a bounded latency-only vector for the existing exact latency calculation. Message bodies, previews and per-observation JSON are not part of this read. Content and other unsupported predicates retain the verified complete-window path.

The optional schema uses a separate additive migration lease and does not change base projection readiness, generation or canonical/price context. A STORED generated receipt on the existing projection document is recomputed on every write, including old publishers, so typed contributions cannot remain eligible after their source document changes. The normal projector incrementally populates missing contributions and atomically replaces a Trace's previous contributions under the existing source revision and maintenance fence. Unsupported dimension/numeric values and facts exceeding the publication budget keep ordinary summaries usable and record an ineligible receipt; they do not trigger continuous reprojection of an unchanged document. The automatic path targets OceanBase 4.4 or later, including CE and Enterprise; older engines keep the existing compact-window recovery. Actual SQL/layout validation in this change is on CE 4.4.2.1. The aggregation uses one combined completeness/Trace-summary query, a bounded latency query and one `GROUPING SETS` query for the five usage/operation partitions.

Dirty, stale, missing or boundary-crossing contributions select the existing metrics-window/raw recovery. Unknown Token usage, nested-call ambiguity, reported subtotals, coverage and Decimal cost retain their canonical meaning. Recovery clears optional contribution tables in the same bounded, fenced chunks as the base model; missing optional tables are allowed. No additional environment switch is introduced: `AIVISION_QUERY_MODE=raw` bypasses this path and the existing maintenance OFF latch remains authoritative. Storage-layout measurements and local validation boundaries are recorded separately from production-capacity claims.

See the [OceanBase aggregation verification](../../testing/ob-ap-dashboard-aggregation-20261026.md) for the same-data four-framework/10k results, row/hybrid/column comparison, additional projection-write cost and concurrent-list contention. Those prepared local API measurements are not a production capacity or browser-render guarantee.

### Lightweight seekdb compatibility

OceanBase CE remains the default recommendation for team deployments and growing observability workloads. seekdb is the lightweight option for individual use and local development. Recognized seekdb 1.x versions from 1.4 can reuse the typed row tables, incremental maintenance and bounded operation-page/content path. Its tables use ordinary row-table DDL without OceanBase's explicit column-group clause; its aggregate uses explicit grouping axes with `CASE` and `GROUP BY`, rather than requiring `GROUPING SETS`. Both shapes return the same canonical contract and retain the existing completeness, source-revision and maintenance-generation checks.

The query shape is selected internally; there is no additional user switch. Older/unrecognized engines and unavailable optional facts retain complete-window recovery. The [seekdb compatibility verification](../../testing/seekdb-dashboard-compatibility-20261026.md) records the actual tested version, data, costs and limits separately from the OceanBase measurements; it is not a guarantee for the default personal-use resource settings.

### Upgrade expectations

Upgrade the matching SigNoz data backend and AI Vision Python backend. On supported OceanBase 4.4+ and recognized seekdb 1.x deployments from 1.4, startup automatically creates `<prefix>_trace_statistics` and `<prefix>_call_statistics` (including its time index), and adds the `statistics_receipt_v1` STORED generated column to `<prefix>_trace_projections`. The existing database account needs `CREATE`, `ALTER`, ordinary read/write permissions and schema-metadata access. A normal upgrade needs no hand-written SQL or raw Span table rewrite. Older/unrecognized engines keep the existing query path without this optional schema.

The normal worker populates historical contributions incrementally. Missing or ineligible facts use complete-window recovery while ready Trace/Session pages retain their base readiness. Adding a STORED column to a populated table can consume IO/storage and encounter DDL locking; allow an appropriate upgrade window. The 12-Trace initializer test does not establish production-history migration time. Optional initialization failures are logged and retried; absent/incompatible optional facts permit recovery, but real metadata-permission, connection or SQL errors remain visible errors. Use the existing raw query control for functional rollback; dropping these columns or tables is not required.

## Filter semantics and evidence

Task user, environment, tags and input/output search must match the same Trace. Matching Sessions retain all selected-window turns for counts, usage, status, duration and expansion. Missing Session IDs do not create invented Sessions. Environment and SDK task user remain separate from physical authorization identity.

Total Token thresholds, including zero, require known billable usage. Missing usage is not zero. Tool-only Traces do not invalidate known billable usage from other turns. Stored columns are used only when their definitions match; absent or mismatched columns select the internal JSON_TABLE compatibility strategy. Metadata inspection and database errors remain errors.

| Response evidence | Meaning |
|---|---|
| `meta.queryMode=read_model` | Verified indexed page. |
| `meta.queryMode=hybrid_snapshot` | Complete snapshot combines clean summaries and raw data. |
| `meta.queryMode=raw_snapshot` | Complete snapshot uses raw Spans. |
| `meta.queryMode=streamed_session_recovery` | An automatic canonical Session read exceeded the ordinary window response budget and recovered from a bounded stream of complete Traces. |
| `meta.queryMode=prepared_summary` | Verified background preparation (`queryContract=native-trace-list-prepared-v1`, `singleSnapshot=true`). Check `partialItems` for metadata-only candidates and `incompleteItems` for unresolved matches. |
| `meta.queryMode=selected_trace_batches` | Explicit `purpose=session_members` recovery assembled from bounded `trace_id` chunks (`queryContract=native-session-member-traces-v1`, `singleSnapshot=false`). |
| `meta.sessionPageSummaryStrategy=batch` | Standard bounded Session summary batch. |
| `meta.sessionTokenQueryStrategy=generated_columns` | Verified standard stored Token values. |
| `meta.readModel.reason` | Why an indexed page was unavailable; it does not imply a failed complete fallback. |

Counts, filters, facets and ordering inside a generic single-snapshot response share one storage snapshot. Explicit `purpose=session_members` batch recovery reads bounded member chunks independently (`singleSnapshot=false`) and never reports `queryMode=storage`. Separate requests can observe later completed revisions. Authentication failures, malformed successful responses and transport failures remain visible errors.

Streaming Session recovery requires a SigNoz data backend that supports `GET /api/v1/ai-vision/traces/read-model/sessions/recovery`. This path is used only after a capacity error in `auto` mode. It retains the original bounds and scope in one repeatable-read transaction. For known Session IDs, the storage engine selects candidate Traces using the supported Session attributes and each candidate's full span set. The application computes exact membership and validates the final record before returning results. Response-size, span, trace and deadline limits still apply. Older data backends retain the original capacity response, so upgrade the data backend to enable recovery.

### Ordinary-list limits and states

These are query protections, not ingestion or retention quotas. **1 MiB = 1,048,576 bytes.** They describe matching source builds; the current deployment lock must be updated separately after the companion SigNoz change is published.

| Guard | Value | Boundary |
| --- | --- | --- |
| Returned page | 1–200 rows; API default 50, browser default 20 | Both ready and prepared ordinary lists |
| IO preview | 1,024 Unicode characters per serialized field | Display only; complete-content predicates execute before truncation |
| Prepared row | 64 KiB encoded publication envelope; 2,048-byte binary sort key | JSON escaping counts; arbitrary raw attributes and complete IO are excluded |
| Query specification | 64 KiB | Bound query registration; not a raw telemetry allowance |
| Prepared candidates | 50,000 physical candidate Traces per job | Authorized source timestamp overlap, before canonical Agent/content filtering |
| Prepared cache | 256 MiB encoded row envelopes per job; 8 cached jobs per organization/Space | Logical payload, not total disk size; completed/expired jobs may be evicted for a new query. Eight active preparations cause busy rejection |
| Preparation lifecycle | 15-minute idle expiry; 120-second worker lease | New row publication renews idle expiry. Expired unfinished results remain eligible for retry-tombstone retention for one hour unless evicted; cleanup runs on registration, not a timer; page reads do not extend a lease |
| Background batch | At most 25 candidates | Reusable content at most 2 MiB per projection and below 16 MiB per batch; otherwise use bounded per-Trace source reads |
| Background source | 2 MiB source page, 1,280 KiB fragment budget, 128 Spans/page, 128 MiB/Trace, 32 MiB/Span, 100,000 Spans/Trace | Source estimates include variable columns and 6,144 bytes per Span. A verified oversized Trace can return a partial summary |
| Prepared page | 16 MiB encoded response, including metadata/facets | A large facet set or bounded rows can still hit the limit; this producer terminal state maps to public HTTP 409 / `3040` (`preparation_page_payload_limit`), not direct `3036` |
| Django upstream JSON / request | Default 32 MiB per response / 64 MiB cumulative request | `AIVISION_TRACE_RESPONSE_MAX_BYTES` / `AIVISION_TRACE_REQUEST_MAX_BYTES`; `AIVISION_TRACE_PROJECTION_MAX_BYTES` defaults to 192 MiB per background source batch (one Trace here), counting decoded upstream JSON/base64/framing; resets between Traces and never overrides an existing HTTP budget |
| Foreground admission | Default 2 active queries per Python process (`AIVISION_TRACE_QUERY_CONCURRENCY`); fixed 2 participating reads per SigNoz process | Shared pools across requests/tenants, not cluster-wide quotas or requests per second; busy requests are rejected without queueing |
| Deadline / range | Default 30-second storage query; prepared fallback range `min(configured range, 31 days)` | Ready indexed pages retain the configured range (default 93 days). Client connection/read inactivity timeout is 30 seconds; preparation is multiple bounded requests, not one 30-second operation |

The old complete-window limits (24 MiB encoded response, 512 MiB source footprint and 16 MiB source Span) are no longer the ordinary foreground fallback contract. Pagination now bounds transferred rows and previews; it does not make exact filtering/counting over arbitrary data free. Background work still has candidate, per-Trace, cache and time bounds. Byte limits do not bound process RSS, and a page below these limits is not a latency guarantee.

| Public result | Meaning / client behavior |
| --- | --- |
| Success | Confirmed matches with bounded previews when available. Check completeness before interpreting counts or missing values |
| HTTP 503 / `3039`, `Retry-After: 2` | The browser keeps the same query and waits 2, 2, 4, 6, 8, then 10 seconds between checks. At most 15 retries add 122 seconds of scheduled delay by default, plus request and suspension time. A longer integer server minimum is respected up to 10 seconds. Beyond that, use manual Retry. Stop waiting ends polling on this page. The shared background job continues |
| HTTP 409 / `3040` | The job cannot complete, for example due to unavailable capability, source bound, exhausted query capacity or expiry; no automatic retry and no partial page. A recorded failure keeps its original cause after expiry |
| HTTP 413 / `3036` | Direct request/response byte protection; no partial successful page, automatic retry or stale-results fallback |
| HTTP 429 / `3037` | Admission busy or an upstream HTTP 429. The browser retains previous rows only for the same query, marks them stale with the last successful time, and never carries them to a changed time range, filter, page or sort. It makes at most one automatic retry, independently of preparation polling; a supplied upstream `Retry-After` (delta-seconds or HTTP-date) sets the wait and suspends rolling refresh during cooldown, while a missing header shows generic retry copy without inventing a wait. Later attempts use manual Retry of the exact query |
| HTTP 400 / `3041` | Preparation would exceed 31 days. Narrow the window to 31 days or less or remove the predicate requiring preparation. No automatic retry. Indexed pages retain their configured range |
| `3035` | Invalid scope, revision, count or completion contract; never treated as an empty list |

Full-content matches can occur beyond the displayed preview. A matching list row does not imply the searched text is visible in its 1,024-character preview. Refreshing a changing source can return preparation pending again; prepared rows are reusable cache, not an immutable historical snapshot across requests. See the [paired large-Trace/window validation](../../testing/trace-list-capacity-20261211.md) for measured page bytes, foreground/background memory, stress results and explicit unverified scope.

## Recovery order

1. Set the deployment key `BACKEND_QUERY_MODE=raw` and reapply the original deployment to bypass indexed reads while preserving filters. Expect a slower complete snapshot, within the stated bounds.
2. If derived schema/writes are faulty, set `DATA_BACKEND_PROJECTION_MAINTENANCE_ENABLED=false` and reapply all data-backend writers. The shared suspension prevents remaining locally enabled replicas from trusting old summaries. Raw mutations must continue through this controlled ingestion path.
3. Repair the cause. Before resuming, set `DATA_BACKEND_PROJECTION_MAINTENANCE_ENABLED=true` on all writers. Explicit resume requires both the configured SigNoz admin credential and the existing deployment-internal ingest key; an ordinary organization reader cannot reset fleet-wide state.
4. With `SIGNOZ_INGEST_INTERNAL_KEY` exported from the original private deployment configuration in the operator's shell, run:

```sh
docker exec --workdir /app --env SIGNOZ_INGEST_INTERNAL_KEY aivision-be   /app/.venv/bin/python manage.py maintain_trace_read_model --resume-maintenance --once
```

Use the actual backend container name from `aiv status` or the original `aiv status --target compose --compose-file ... --compose-env-file ...` command; Compose uses the `backend` role and may not call the container `aivision-be`. Passing the variable name inherits it from the operator environment; do not put the value in command arguments or logs. The normal backend worker does not need this secret. Resume discards rebuildable derived records, including orphan projections for deleted Traces, and increments the shared generation. Raw Spans are retained. The worker then reenrolls and refreshes data; recovery queries continue to work while it catches up.

5. Verify the same fixed queries, complete counts and Token-zero behavior. Return the same deployment key `BACKEND_QUERY_MODE=auto` after repair. There is no requirement to drop generated columns for a functional query rollback.

Manual SQL imports, retention, restore, partition/table replacement and direct raw-table writes bypass ingestion tracking. Suspend maintenance before those operations and explicitly resume/rebuild afterward. This is an operator workflow, not automatic detection of external database changes. CE and seekdb data volumes are not interchangeable; changing engines requires a separate deployment and explicit data migration.

### Kubernetes recovery process

Reapply the original fixed-CLI deployment with the same context, namespace and vars file after setting `DATA_BACKEND_PROJECTION_MAINTENANCE_ENABLED=true` on every writer. Obtain the existing single-line internal key through the deployment's approved Secret procedure and export it only in the authorized operator shell. Replace the context and namespace below. Send the value on stdin to a one-shot exec process; do not put it in command arguments, Pod environment, history output or logs. No bootstrap Job or serving worker is restarted by this command.

```sh
test -n "${SIGNOZ_INGEST_INTERNAL_KEY:-}" &&
printf '%s\n' "$SIGNOZ_INGEST_INTERNAL_KEY" |
  kubectl --context YOUR_CONTEXT --namespace YOUR_NAMESPACE \
    exec -i deployment/aivision-be -c be -- /bin/sh -c \
    'IFS= read -r SIGNOZ_INGEST_INTERNAL_KEY || exit 1; export SIGNOZ_INGEST_INTERNAL_KEY; cd /app && exec /app/.venv/bin/python manage.py maintain_trace_read_model --resume-maintenance --once'
```

The retained physical Deployment/container names are `aivision-be` / `be`; role selectors do not rename them. The key exists only in this recovery process. Verify fixed queries and complete coverage, then set the same deployment key `BACKEND_QUERY_MODE=auto` and reapply through the original CLI. This procedure does not establish live-cluster validation.

## Validation boundary

See [the same-data performance and recovery report](../../testing/standard-query-defaults-20261025.md) and [the preceding opt-in comparison](../../testing/session-query-recovery-20261025.md). Local prepared-environment checks, real database SQL and external test transports are reported separately from full SigNoz authentication, released images, Kubernetes execution and production deployment.
