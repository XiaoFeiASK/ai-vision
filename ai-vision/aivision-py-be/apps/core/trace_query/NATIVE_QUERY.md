# Native query semantics

AI Vision trace lists, facets and metrics use the same canonical
`NativeTraceWindow` semantics. Supported trace lists use storage pagination and
project only the current page; compatibility reads and metrics use the complete
authorized, verified storage window. The metadata `queryCapabilities` is
generated from that query schema. Storage metadata is separately labelled and
does not promise that every physical column is publicly queryable.

- Time bounds are milliseconds or ISO UTC on input and use `[from, to)`.
  Omitted bounds freeze one 24-hour window for all pages and details.
- Public pages have at most 200 traces. Compatibility scans verify stable counts, unique IDs,
  complete span counts and a maximum of 10,000 traces. Incomplete data or an
  exceeded limit raises an error, rather than returning complete statistics.
- `status_code` follows the root observation's OTel status: ERROR when the
  root is ERROR, OK when the root is OK, otherwise UNSET. A failed child span
  (e.g. a retried tool call) stays visible on the span itself and does not
  fail the trace. Errors are counted per trace by the same root rule; the
  denominator is matched traces, and an empty denominator yields null.
- Explicit Langfuse trace name, IO, user and tags are read from every observation.
  Conflicts resolve per field by completion time (or start for unfinished spans),
  then start time and span ID, with the last value winning. Span timestamps are
  a deterministic proxy; the telemetry has no trace-update timestamp. Trace
  metadata merges keys in the same order. Root observation values are fallbacks
  only when the corresponding explicit trace value is absent; explicit empty,
  false, zero and null IO remain intact. This does not change collector resource
  identity, root selection or observation IO. Native detail `semantics.userId`
  and `semantics.tags` use these trace updates. The detail response carries
  string user IDs verbatim and encodes numeric and boolean IDs as text.
  Structured IDs produce null. Tag labels accept strings and string arrays,
  including their JSON encoding. Outlines retain bounded
  reported user and tag values. Deriving or removing Skill tags from tool
  arguments and results requires a full detail or preview with those bodies.
- Native `environment` is a trace-level field resolved only from the selected
  root. Nonblank string values use this precedence: root span
  `langfuse.environment`, `deployment.environment.name`, `deployment.environment`,
  then root resource `ant.agent.env`, `deployment.environment.name`,
  `deployment.environment`. Missing, non-string and whitespace-only values are
  skipped; when none is reported the value is `default`. Nonblank values retain
  their exact spelling and whitespace. `environmentSource` identifies the selected
  raw attribute path, or is null for the fallback; `rootObservationId` identifies
  its observation. A bounded outline returns null for both environment fields when
  storage cannot verify the root aliases, including older outlines or a clipped
  environment value. A complete body still resolves the original attributes.
  Child observations resolve their own environment independently
  and do not supply a trace fallback. The native list row, detail `semantics`,
  `environment` filter, `env` shortcut and `facets.env` use this same root value.
  Raw attribute/resource fields retain their original values and any/all-observation
  predicate scope. Existing stored resource representations are resolved at read
  time. The public Langfuse v1 facade retains its existing environment projection.
- Hermes Relay runtime turn scopes (`hermes.relay.schema_version` =
  `hermes.relay.runtime.v1`) report runtime `cwd`/outcome values rather than
  conversation IO. When no explicit Langfuse trace IO exists, the latest
  `hermes.turn` supplies canonical IO from its primary logical-call descendants:
  the latest user message and the last completed call's last assistant message.
  Tool-call-only or unavailable replies stay unknown/empty; no previous turn's
  response is substituted. Auxiliary calls and nested delegated turns do not
  supply the selected turn's IO. The canonical root identifies the latest turn,
  with `rootSelectionReason=hermes_turn`; `semantics.ioSources` names the actual
  OpenInference message-bearing model span. Runtime attributes and all original
  spans remain unchanged in raw views. Stored Trace IDs are never split or
  rewritten; Hermes owns per-turn segmentation through its session-segments
  configuration. The display-only skills-index notice is removed from user
  input without rewriting its reported message.
- Native primary-agent IO resolves each absent field independently from one
  unambiguous, finished primary `AGENT` child Span in a complete, non-outline
  tree whose reported expected span count, when present, matches the delivered
  span count. An agent is finished only when its end time is positive and not
  earlier than its start time. Explicit trace values and selected-root IO
  attributes, including empty, null, `[REDACTED]` and media-filtered values,
  are preserved and block derivation. The selected root, decision spans,
  auxiliary call roles and nested model or tool Spans never supply IO. Missing
  parents, cycles, multiple roots, competing primary agent Spans, contradictory
  completeness evidence, unfinished agents, outline responses and incomplete
  previews leave the field unresolved. A competing primary agent excluded by a
  list time window still disqualifies derivation in the remaining window.
  Output takes a final assistant reply only when it follows the latest user
  turn and does not require a pending tool call, so a trailing unanswered user
  turn or an intermediate response ending in a supported tool-call item
  (`tool_call`, `tool_use`, `function_call`, `custom_tool_call` or
  `web_search_call`) leaves output unresolved. Responses message wrappers
  preserve call markers and finish or stop reasons, so placing the same
  message inside a `response` object leaves classification unchanged. Input
  is derived only when that Span's own messages contain exactly one user
  message, so earlier conversation history is never substituted. Structured
  messages and JSON-encoded strings are
  supported, including text parts carrying `.text` or `.content` in `content`
  or `parts`; tool arguments/results, reasoning, attachments and media payloads
  are excluded. Direct Responses output arrays are parsed as ordered output
  items: an assistant preamble before a supported tool call is not promoted to
  the final answer, a later final assistant message is selected instead, and
  tool calls, arguments and results never supply answer text. Literal
  JSON-shaped answer text is preserved in display previews instead of being
  decoded a second time.
  `semantics.ioSources` records
  `{spanId, rule}` per derived field with rules
  `primary_agent_input_user_message` and
  `primary_agent_output_final_assistant`, or null when the value was preserved
  from trace/root evidence. Trace previews (`native-trace-preview-v2`) expose
  nullable `inputSource` and `outputSource` with the same shape. Session
  previews (`native-session-preview-v2`) use the first Trace's input and the
  last Trace's output and expose nullable `{traceId, spanId, rule}` sources.
  Trace and Session full I/O responses also leave a source null when its
  corresponding value is null. Stored summaries use projection semantics
  `native-trace-summary-v31-responses-tool-call-output`; older projection
  contexts are invalidated and rebuilt. The public Langfuse v1 facade and
  observation IO remain unchanged.
- Canonical IO, usage summaries and environment are trace-level fields. Other
  observation/resource fields project the first non-null value, preferring the canonical root then
  stable observation order. Positive filters match any observation per
  predicate; negative filters (`!=`, `not_in`, `IS_NULL`) require all
  observations to satisfy the negative condition. Separate predicates may
  match different observations. This scope is included in field metadata.
- `keyword` searches the selected search field; `input_keyword` independently
  searches canonical input. Both conditions must match when present. Tags use
  OR semantics, matching the UI multiselect. JSON equality ignores object key
  order. Unknown fields, operators and parameters fail explicitly.
- Metrics aggregate all matched traces, independent of list pagination. Model
  or provider filters select traces; groups include all billable observations
  in those traces. Grouped and time-bucket usage retain the full ancestry so
  ambiguous nested generation totals remain unknown across groups.
- Canonical usage and costs come from `semantics/usage.py`. Null is unknown,
  zero is a reported zero. Coverage describes reported measurements and is not
  a provider invoice. Missing SDK telemetry cannot be inferred from receipts.
  A bounded outline can certify additive cost only when it retains the pricing
  and ancestry evidence. Older outlines and clipped values leave the subtotal
  unknown. Selecting a span can restore its reported usage and cost. A matching
  storage revision and verified ancestry determine whether it contributes to
  the subtotal.
  A native `model_routing` or `tool_approval` decision is classified as a
  `GENERATION` call only when its span type is generic `SPAN`/`DECISION`, a
  nonempty model is available, and normalized input, output or total usage is
  reported (including zero). `agentic.decision.model` is a fallback after the
  standard/Langfuse model fields. Policy-only decisions, ordinary spans and
  explicit Agent/Tool rollups retain their type; raw attributes are unchanged.
- Native trace list rows and detail `semantics` expose `usage`, `reportedUsage`
  and `coverage` from the same normalized observations. `usage.total` and the
  compatibility `total_tokens` field remain null when any call is missing usage
  or nested calls have ambiguous accounting; `usage.unknownReason` explains why.
  `reportedUsage.total` is `{value: number | null, reportedCalls: integer}`.
  `coverage.billableCalls` counts unique `GENERATION` and `EMBEDDING` calls;
  `coverage.knownUsageCalls` is the count reporting total tokens. A 10/11 coverage
  with 120 reported tokens therefore remains an unknown canonical total with a
  subtotal of 120. Coverage describes the observed calls, not trace capture
  completeness. All-unknown measurements have a null subtotal; an explicit zero
  stays zero. Independent retries retain their identities, duplicate exports are
  deduplicated and cancelled calls receive no estimated usage. List summaries
  use already fetched page/window observations without per-row detail requests.
  These additive native fields do not change the public Langfuse v1 response.
- Native summaries and metrics expose `reportedUsage`, the **known usage subtotal** for
  each of `input`, `output` and `total`: `{value: number | null, reportedCalls:
  integer}`. Calls are deduplicated by `(traceId, observation id)`; each field
  sums only its available normalized measurements and counts those calls.
  No measurements yields null, while a reported zero stays zero. These use the
  existing inclusive input/cache semantics, including a total derived from
  reported input and output on the same call; missing values are not inferred.
- Metrics `usageByType` contains only present `GENERATION` and `EMBEDDING` types,
  in that order. Each item has `type`, a deduplicated `callCount`, canonical
  `usage`, and `reportedUsage`. Canonical usage keeps the full matched-window
  ancestry, including ancestors of a different type. An embedding's absent
  output-token measurement remains null; vector output does not imply zero
  output tokens. Both new fields describe the filtered complete window and do
  not change existing `usage`, `coverage`, V1, or Session response contracts.
  Known subtotals can include overlapping reports from nested calls. When
  canonical `usage.unknownReason` is `ambiguous_nested_generations`, consumers
  must not use `reportedUsage` as a main-card total, even at full coverage; it
  remains diagnostic reported data rather than a deduplicated token total.
- Native session lists use `NativeSessionWindow` to select the Agent UUID,
  filter raw spans, derive session metadata/facets and paginate locally.
  Every successful page, including an empty page, requires a verified scan of
  the authorized physical Space/product window. The 10,000-trace limit applies
  before local UUID selection; incomplete data or an exceeded limit fails.
  When a UUID is selected, every physical trace must have one nonempty Agent
  UUID shared by all its spans. Missing or mixed identities fail the scan;
  consistent traces from other Agents are excluded locally.
  Native pages default to 50 sessions, allow at most 200 and sort by descending
  `last_activity`. All predicates must match the same raw span to select session
  matches and their metadata. Session identity follows canonical observation
  precedence (`gen_ai.conversation.id`, `langfuse.session.id`, `session.id`, then
  the storage `session_id` fallback), matching session usage reads.
  `trace_count` and `span_count` describe that
  matching subset. Environment, scene and username use the maximum non-null
  value among matching spans. Session timestamp fields contain RFC3339Nano
  text, including the historical names `start_time_unix_nano` and
  `end_time_unix_nano`; an absent end remains null. Session facets count distinct
  sessions and omit their own dimension's filters. Valid `fields` are accepted
  without projecting the fixed row shape. Canonical `usage`, `coverage` and
  nullable compatibility
  fields `input_tokens`, `output_tokens`, `total_tokens` are always present.
  Totals use the same `aggregate_usage` rules as session usage queries: unique
  billable calls, inclusive input/output and full observation ancestry. They
  include all traces associated with the selected session within the frozen
  `[from, to)` and Agent UUID scope, regardless of list filters. List metadata
  records the exact frozen `from`, `to`, `timeBoundary`, `agent_uuid` and
  `agent_product`; `complete` confirms the verified window.
  `coverage.knownTokens` is a reported subtotal. Even when
  `knownUsageCalls` equals `billableCalls`,
  `usage.unknownReason = ambiguous_nested_generations` keeps totals unknown.

SigNoz session detail can return an inline `usage` item with the session usage
batch shape, including unknown values and cost coverage. A canonical detail or
single-ID usage request can use a validated exact session page. Compact metrics
can also resolve membership and usage, including legacy per-observation Session
IDs when the snapshot provides them. Session I/O still resolves the first and
last traces against the snapshot's source revisions and maintenance generation.
Raw mode and storage without the required evidence retain bounded recovery.

Trace facets count distinct matching traces, not span rows. Session IO includes the
selected trace/span provenance and completion state. The versioned JSON export
retains nanosecond timestamps as strings and records query scope and
completeness; it is a native-span representation, not an OTLP wire payload.

## Oversized Traces and Spans

Ordinary native lists in `auto` mode can show a partial summary when a single
Trace exceeds the worker's source, inspection or display-row budget. The
adapter opts in with `X-AIVision-Partial-Summaries: 1`. SigNoz binds the opt-in
to the prepared query identity. Upgrade SigNoz, the worker and the web adapter
together to enable recovery. Existing clients and stores keep the previous
whole-query failure behavior for these cases.

The paged source reader checks 100,000 Spans per Trace, 128 MiB per Trace
and 32 MiB per source Span. Source estimates include variable-width columns
and 6,144 bytes of overhead per Span. Encoded source and transport limits
also apply. On a per-item decline the worker releases the source and calls
`GET /list-metadata` for that Trace and frozen time window. Storage checks
the physical owner and Space across the source, then verifies the Agent
identity of the selected Spans. The worker checks the source revision and
maintenance generation again before publication. A missing or mixed identity
cannot prove membership. Whole-query admission limits, transport failures and
unverified scope retain their error paths.

- An eligible partial row has `summaryPartial=true` and `summaryReason`.
  It retains its ID, time range, duration when known, and selected Span count.
  A unique physical root may supply a display name and status. No IO preview,
  content locator, token estimate or facet value is synthesized for that row.
  External list enrichment (`io=true`, `usage=true`) skips such rows. Explicit
  batch and detail requests retain their own limits.
- Filtering uses the full value. For prepared queries with partial summaries
  enabled, the 2,048-byte binary sort key reserves space for the Trace ID.
  Strings use up to 990 UTF-8 bytes. An exact prefix precedes its longer
  continuations in ascending order. Longer values sharing that prefix tie
  on Trace ID in the requested direction. A long sort value alone preserves
  the ordinary row, preview and facets.
- If a confirmed hit exceeds the 64 KiB publication limit or a facet bound,
  the worker keeps its sort key and rechecks the scoped metadata. Only
  `summary_row_capacity` can carry the private `_confirmedMatchRevision`.
  The revision must match the prepared source. Content queries also require
  validated topic locators under the same visibility policy. The page adapter
  rejects conflicting metadata and never exposes the internal revision marker.
  Source or inspection limits reached before filtering cannot use this proof.
- ID, time, duration, Span count and Agent predicates use verified metadata.
  A known exclusion wins. When remaining predicates require unavailable
  evidence, even for negative or null checks, the row is excluded from
  `totalItems` and counted in `meta.incompleteItems`. In that case the public
  API reports `complete=false`. Pagination covers confirmed matches only.
  Within a lease, storage groups writes for verified ordinary misses of the
  same encoded size. Revision checks and cache charges remain per candidate.
  Partial and unresolved candidates keep individual states.
- `meta.partialItems` counts partial candidates in the authorized window before
  filters, including indeterminate candidates. Preview and facet completeness
  flags are false when this count is nonzero. Existing previews and facet
  values remain usable. Expiry retries partial candidates while retaining
  healthy summaries at unchanged revisions.

The drawer requests an outline first. A Span above the 32 MiB source limit
keeps its position and parent link with
`contentUnavailableReason=span_payload_limit`. The drawer skips its body and
can load other Spans independently. A selected Span that hits a response
limit also shows a local error. Direct batch requests check only the selected
Spans, up to 32 MiB each and 128 MiB in aggregate. An outline still requires
verified membership and fits up to 10,000 nodes and 16 MiB of encoded Spans.
Automatic full preview remains limited to 128 Spans and 256 KiB of estimated
source. Explicit raw reads still require complete data.

In the drawer, node bodies, related Skill reads and small previews are
scoped to one authorized outline. Reopening or replacing it drops the old
entries. The drawer rejects a body if both revisions are present and differ.
An oversized sibling with missing tool identity can obscure a second Hermes
Skill load. In that case the drawer skips inferred file ownership.

## Trace list content filter

The native and Langfuse trace-list APIs accept comma-separated `content_types`
values `image`, `audio`, `video`, `pdf`, `markdown`, `html`, `powerpoint`,
`conversation`, `mcp`, `skill`, and `memory`. The default
`content_mode=all` lets different spans satisfy different selections.
`content_mode=any` matches traces with at least one selected value.
`content_direction` is `any`, `input`, or `output` and applies only to
files. Sending a direction without types selects files in that direction.
Matching occurs before pagination. Filtered rows return the actual values
they matched in `matchedContentTypes`.

Native filtered pages include `meta.matchedContentSources` for the returned
Trace IDs. Each matched type has one source Span with its start time, file
direction and a storage row revision when available. The drawer uses these
locators with a verified outline and its current sensitive-content permission.
They neither enumerate all matching Spans nor include any content values.
URL-based navigation reuses the current scoped list's locators when available.
If a large outline has no preview and the page has no valid locator, the
drawer requests the matching locators with an exact Trace ID in the outline's
time window. This bounded server-side classification leaves Span detail reads
on demand.

The query reads recorded descriptors and existing invocation semantics
without opening attachments. A Viewer without sensitive-read permission can
match conversation and operation types. File content contributes only when
the viewer can read it. Explicitly filtered or unavailable media contributes
no information to matches or counts.

Native filters with a complete Trace ID can inspect that Trace directly. The
reader checks the Agent scope before reading the body when storage supports the
count view, then verifies the complete authorized span count. List and facet
queries that cannot match any visible content return an empty result after
validation and scope checks, without reading storage rows.

For broader searches in `auto` mode, a managed projector classifies complete
Traces once, alongside ordinary summary maintenance. An optional private
`_contentIndexV1` stores operation and file bits and the first source per
type and direction in canonical traversal order. It contains no attachment
values. An independent list of distinct request models includes child Spans.
Model equality can use this list when there is one nonempty string predicate
of up to 255 UTF-8 bytes. More than 128 names, non-string values, or a
supplement exceeding 32 KiB disable that optimization for the affected row.

The list reader first restricts the predicate to visible types. Within one
database snapshot it checks whole-window coverage, revisions, projection
context, Agent scope, time boundaries and the required evidence. It applies
the predicate before counts, facets and pagination. Only matching locators
for the requested page reach the client. A zero mask proves absence. Missing
evidence, an inspection limit (mask -1), a Trace crossing the time window or
a missing storage capability requires the existing preparation path. Older
summaries without `_contentIndexV1` require that preparation path until the
projector backfills them. Adding this index does not change preview
redaction; root evidence and primary-agent IO advance the projection context
to `native-trace-summary-v31-responses-tool-call-output`, so managed
maintenance rebuilds older summaries before reuse.

Prepared list pages and facets share an identity bound to media visibility.
Background workers reuse valid, scoped summaries and inspect complete
observations for candidates without sufficient evidence. Both paths keep
the 31-day and 50,000-candidate limits. Foreground pages return up to 200
summaries, with at most 1,024 preview characters per IO direction. The
64 KiB prepared row limit includes the locators. Facet-only responses omit
them. A storage service without the `prepared_content_sources` capability
returns a compatibility error for prepared content queries through the
adapter (`3040`, `capability_unavailable`).

On a batch-capable data plane the projector publishes each split source
batch before loading the next. It finishes the ordinary sources before
recovering oversized Traces one at a time. Ordinary writes target 8 MiB to
leave room for encoding. A single large projection can still use the 16 MiB
transport envelope. The default 192 MiB projection byte budget measures
decoded HTTP response bytes per scope. Process RSS also includes Python
objects, encoding buffers and allocator retention, and can exceed this value.

Without usable summaries, file and model filters prefetch up to eight small
sources at a time under a 16 MiB read budget or a smaller configured worker
budget. A declined source is recovered separately. A file-only query can
discard a proven miss before pricing and preview generation. It must still
read and validate the source. Hits and inconclusive inspections continue
through normal evaluation. A wide unprojected range can still take seconds.

For prepared queries, the adapter sends `X-AIVision-Prepared-Page` and
`X-AIVision-Prepared-Limit` on `POST /list-prepare`. These headers do not
change the query identity. A ready page can be returned in that response
after a single read snapshot verifies coverage, maintenance generation,
expiry, source revisions and the complete candidate set. A missing, stale or
expired job still goes through normal admission and refresh. When the store
returns only a ready envelope, the adapter fetches `GET /list-page`. Both
paths validate the same scope, predicates, pagination and bounded summaries.

For up to 1,024 matches and 512 KiB of stored facet JSON, SigNoz counts all
four dimensions in one pass over the matched facet records. Larger results use
SQL aggregation. At 500 distinct values both paths omit suggestions for that
dimension and list its key in `meta.unavailableFacets` on opted-in queries.
Other dimensions, matching rows and exact totals remain available. Explicit
filters still apply. Legacy clients retain the capacity error. Neither path
reads Span bodies to compute these counts.

A preparing query returns `3039` with a retry delay. File detection inspects
structured envelopes of up to 4,194,304 characters and traverses up to 20,000
nodes and 64 levels per value. Ordinary exact-ID content searches request
`media_view=1&bounded_content=1`. SigNoz checks at most 10,000 Spans (or the
lower configured row limit) and 32 MiB combined source bytes in the same
snapshot as the body read. Over-budget searches can fall back to indexed or
prepared membership while the request still has budget. Older stores may
ignore the opt-in. Inconclusive inspections count toward
`incompleteItems` on compatible stores. Raw reads can return `3036` and
legacy preparation can return `3040` with `content_inspection_limit`.

Langfuse applies an exact Trace ID to the scoped upstream list and requests
expanded observations only when the row cannot establish all selected content
types. The scan permits up to 500 candidates, enforces a 30-second deadline on
network reads, and shares the standard request byte budget. Standalone content
facets and inline facets use the same filtered scope. Incomplete or oversized
windows return an explicit error.

## Skill observability window

MCP and memory scans request `/api/v1/ai-vision/mcp/tools` with
`spans_only=true`. Compatible SigNoz versions omit the unused tool summaries
(`data` is empty and its `meta` counts are zero) and return the usual
`spans` and `spanMeta`.
Older versions ignore this optional parameter and retain the same scan results,
but still pay for the unused summaries. Deploy the matching SigNoz optimization
to reduce first-load latency.

The optimized MCP and Skill span pages compute their total with
`COUNT(*) OVER ()` in the page query, so the predicate and count share one
statement. Empty pages beyond page one use a count query to preserve pagination
metadata. Ordering includes timestamp, trace ID and span ID to keep ties stable.
Skill argument keys are extracted together to avoid repeatedly parsing the same
attribute document.

The Skill overview requires SigNoz's `GET /api/v1/ai-vision/skill/spans`
endpoint, introduced in [ob-labs/signoz#10](https://github.com/ob-labs/signoz/pull/10).
Deploy the compatible SigNoz implementation before or alongside this feature.
An older SigNoz without the endpoint produces an explicit scan error; it does
not establish that the selected window has no Skill calls. Trace-detail Skill
cards use the existing complete trace response independently of this endpoint.

Storage recalls native Skill attributes and candidate argument payloads. Python
then verifies read evidence and aggregates every declared span page, up to
10,000 candidates. Missing or inconsistent pagination metadata, duplicate IDs,
changed totals, and incomplete pages fail the scan. Narrow the time range when
the candidate limit is exceeded. These checks do not provide a storage snapshot
across page requests; concurrent replacement with unchanged counts remains a
limitation. Explicit `agentic.tool.derived` values remain distinct from direct
Skill reports. A path argument is evidence only for a known file reader
(`read`, `read_file`, or `readfile`). The standard `execute_tool` operation
identifies tool spans when the legacy `gen_ai.span.kind` attribute is absent.

For an explicit OpenTelemetry GenAI load by name, emit `gen_ai.operation.name=execute_tool`,
`gen_ai.tool.name=load_skill`, and a non-blank `gen_ai.skill.name` on the same span.
No arguments, `SKILL.md` path, or AI Vision-specific classification are required.
An explicitly linked, inferred entry read for the same Skill in the same Trace
is evidence, not another usage; the named load carries the count and history.
SigNoz returns the linked load's identifying attributes with the read candidate
even when the load is outside the selected dates, using the same query scope
except for time. These attributes are not additional candidates or history rows.
The usage belongs to the date of the named load, not the date of its entry read.
Time overlap alone does not merge independent loads or reads.
Only the dedicated `load_skill` tool is recognized by this contract; the Skill name
on resource reads, script executions, or other tools is context, not a load.
Skill overview and history require a SigNoz build that recalls these spans;
older builds can omit them even when they support the skill spans endpoint.
Cached Trace summaries use a new projection context so existing named loads
are reprojected with their Skill tags.

Other derived Skill loads with span links count as one use with their linked,
successful `SKILL.md` read in the same Trace, even if their times do not
overlap. OpenClaw markers with a matching producer call ID supply the catalog
name even when the directory differs or the path is redacted. The original
read supplies history, duration, and the `[from, to)` window timestamp; both
source spans remain available in Trace detail without changing stored payloads.
The read detail and its config drawer use the verified catalog name without
changing the entry path inferred from the arguments.
If only the OpenClaw marker is recalled, the scan looks up the exact source
via native span batch with the same Space, user and product predicates. Each
returned span is checked against the requested Space and Agent before use;
the batch does not load the whole Trace or restore media payloads. The 24-hour
lookup range ends at the end of the marker hour. Each request handles up to
200 span IDs, with up to 200 requests per scan. Near a window boundary, the scan
also checks up to six minutes past `to` (the OpenClaw turn expiry plus one
cleanup interval, bounded by the current time) for markers linked to reads
inside the window. A marker with a verified source read already recalled in
the lookahead cannot contribute to the requested window and does not consume
a source lookup. Only the verified in-window read is counted; out-of-window
markers never count on their own. If the source is missing, the marker remains
in its own window. If the marker is delayed beyond
this boundary reconciliation and its read cannot be recognized independently,
the original marker remains the fallback rather than losing the call. Other
linked loads still require a matching inferred Skill name; legacy periods
without links retain the time-overlap rule.

Confirmed failures of inferred `SKILL.md` reads increment `failedReads` and
appear in Skill history with `failedRead: true` and the original Trace and
Span IDs. Skill call counts, status rates, duration statistics, relations and
Trace Skill tags use the counted calls. Native Skill calls retain their
reported outcomes. An inferred path alone never contributes a call or a tag.
The original span stays inspectable when its read outcome is unknown.

A shell exit code belongs to the whole command, whichever agent ran it. It
marks the read as failed only when the command reads that `SKILL.md` alone
(single-file `cat`, `head`, `tail` and `sed` forms, including the `.system/`
bundled-skill directory) or after only literal `set -e` setup, when the tool's
error output names the file
(`cat: <path>/SKILL.md: No such file or directory`), or when the collector
marked the span `agentic.tool.derived` and redacted the arguments. A reader tool
with a single path argument fails as a whole read; on explicit success, returned
file text is not treated as stderr. A read is confirmed by explicit success from
a direct reader tool, or by exit zero for a supported single-file shell reader
running alone or as the final step after literal setup. Supported setup includes
`cd . &&` and `set -e` followed by `&&`, a semicolon, or a newline. A final
semicolon, standalone comments, and discarding stderr to `/dev/null` do not
change that proof. A nonzero exit after `cd … &&` does not establish that the
reader ran: the setup may have failed first. Likewise, the aggregate exit of
`set -e; false; cat …` does not identify a failed read.
Success of a subsequent command, background process, pipeline, or
zero-line/zero-byte reader does not establish the file was read. OpenCode
preserves the runtime's `code.tool.exit_code`, including zero. A collector-marked
physical read with missing or redacted arguments retains its explicit outcome.
The Codex static `exec` wrapper can pass the wrapped call's output to `text`
through direct access or the single `{output}` destructuring form. The command
must still be literal, with no additional tool calls in the wrapper.
Codex also keeps the `agentic.skill.invocation.source` classification outside
the redacted payload. A known `command_path_fallback` alone cannot establish
usage or retain a collector-generated Skill tag. Older redacted synthetic
invocations without a source marker cannot be distinguished from native reports.
Existing Trace read models with the previous tag semantics must be reprojected.

`relations` contains only ancestor links established by the recalled candidates.
An ordinary intermediate span is not recalled by this endpoint, so its missing
ancestry cannot establish a Skill relation. The current Skill UI does not render
a relation graph; this field must not be described as a complete dependency graph.

Skill details read the optional runtime attributes `gen_ai.skill.description`,
`agentic.skill.entry_path`, and `gen_ai.skill.version` (the Skill name is
read from `agentic.tool.name`, then `gen_ai.skill.name`). The enhanced entry path
must be a safe relative path. For an existing reader-gated entry-file match the
UI can show the observed suffix starting at `skills/`, including `.system/`
when present, without the host prefix. A same-trace OTel span link can
identify a related entry read or a file operation with
`gen_ai.skill.resource.name` (already relative to the Skill directory) and
`agentic.skill.file.action` (`read` or `execute`). A link locates the source span;
it does not make shell command success evidence that the entry read succeeded.
Entry recognition matches a complete file operand, not a
backup filename, search pattern, or output target. Native reader arguments
can name the path as `path`, `file_path`, or `filePath`. A shell's aggregate exit
status is generally not proof of a compound command's entry read. Exit zero
does confirm a single-file reader at the end of a simple `&&` chain with only
literal setup commands such as `cd .`. Quoted directory paths, shell comments
and a literal `bash -c` wrapper do not change that proof. A reader behind `||`
can still be skipped. After a confirmed read, combined output can contain file
content, including JSON, and does not establish a read error. File-specific
stderr still counts as a failed read even if a later command masks the shell
exit. Files whose source spans are missing, whose correlation is not recorded,
or whose reported Skill name disagrees with the linked call are omitted.

The official Hermes Relay adapter recognizes OpenInference `skill_view` on
the original tool span using the structured Hermes outcome. Only a successful
main document load contributes a use; a failed main load stays in history as
a failed read. A `file_path` request never counts as a load, and `skills_list`
remains discovery. A companion read with a reported owner and relative file
can appear on the Skill card when the reported owner matches exactly one
successful Hermes load under the same parent in the trace. It can match the
reported Skill name or the load's requested alias, such as a category path.
This does not assert an OTel link or pair an ambiguous read with a particular
load. The mapping applies at ingestion; it does not backfill stored traces.

Existing Agent plugins do not need an upgrade for this view. Imported
configuration can supply a labelled configuration description, but never a
runtime version. The card omits missing paths, versions, and files. A legacy
derived load may link to a physical entry read; the derived span is not itself
a file operation. Explicit entry-file metadata and linked Pi/OpenClaw reads
can provide reverse navigation without a conventional `skills/` path or an
additional usage record. Recognition evidence is shown for derived recognition or
conflicting names, without changing which name the platform recognizes.

Authenticated details can request `history_versions=true` together with
`history_skill` on the existing Skill observations endpoint. In this mode
the response pages the latest traceable observation per explicitly reported
version within the scoped Agent and time window, newest first. It uses the
original reporting span even when that span overlaps a read and is merged
away for usage counting. It does not infer a version from the imported
configuration. Native trace details pass their selected `source_system` to
the observations endpoint. Without the selector the endpoint uses the existing
Space/Agent routing; unsupported providers return an error. The trace link
preserves the reporting span and scan time bounds. Shared trace views do not
query this endpoint.

## Storage trace pagination

With a SigNoz version exposing `GET /api/v1/ai-vision/traces/page`, supported
lists issue one upstream request regardless of the number of traces in the
window. SigNoz selects whole traces, counts the filtered result, computes facets
and returns complete spans for the current page in a single SQL statement.
AI Vision verifies the versioned `native-trace-page-v1` contract, scope, frozen
bounds, page length, span counts, unique IDs and native predicate/order agreement
before projecting that page. Canonical usage and IO still use the existing
Python semantics. A page must never be interpreted as a full-window metric.

- `meta.queryMode = storage` identifies this path. It has no 10,000-trace scan
  limit; storage time and result-size limits still apply. `meta.complete` proves
  a complete page and same-statement totals/facets, not that the page contains
  the entire window. Separate page requests can observe later ingestion.
- Supported sorts/filters are trace ID, start/end nanoseconds, duration,
  status and span count. Raw environment attributes, scene, username and Agent
  UUID predicates retain the any/all-observation rules above. Trace ID substring
  search and canonical string tags use storage filtering. Returned facets
  describe the complete filtered set, including each facet's own filter.
- Canonical root-environment facets require the storage metadata capability
  `environmentSemantics = root-span-resource-v1`. Without it, ordinary lists keep
  fast storage pagination but omit `facets.env` and report
  `meta.environmentFacetsComplete = false`; they never substitute raw resource
  counts or current-page counts. The UI requests canonical environment facets
  lazily when opening the Environment filter, through the existing facets
  endpoint with the same frozen bounds, Agent identity and list predicates.
  That verified complete-window request retains the 10,000-trace cap and its
  explicit errors. This does not add per-row usage/detail requests.
- An `env` shortcut response from a storage server without that capability uses
  the verified compatibility scan, including when the old storage page is empty.
  A declared compatible server can process `env` and return canonical facets
  on the fast path. Structured `environment` filters and sorts currently use the
  verified compatibility scan. Full-window native list/facets responses report
  `environmentFacetsComplete = true` and the same environment semantics version.
  This repository does not upgrade SigNoz's storage implementation.
- Storage validates span Space identity and, when an Agent UUID is selected,
  consistent nonempty Agent identity across the authorized physical window,
  including traces that do not match the selected page. Observation filters
  select trace IDs and never discard spans used by canonical usage.
- Token filters/sorts, canonical content/name/session searches, dynamic fields,
  diagnosis-input selection and unsupported dimension/tag representations use
  the existing verified scan, labelled `meta.queryMode = compatibility_scan`.
  Standalone metrics, facets and Session APIs retain their complete-window path.
- A missing endpoint (HTTP 404) or an explicit unsupported-capability response
  permits compatibility fallback. Transport failures, invalid successful
  responses and incomplete/scope-invalid pages fail; they must not silently
  trigger a full scan or be reported as empty success.

Roll out the SigNoz endpoint before or alongside AI Vision. Until SigNoz is
upgraded the existing scan remains available. The UI's separate current-page
IO request and on-demand detail requests retain their existing contracts.

The native Trace-list fallback may opt into display-only IO by posting
`preview_only: "1"` to `/api/v1/spaces/{space_id}/signoz/traces/io`. This reads
compact media without restoring original bodies and removes media references
before truncation. Each nonempty `input`/`output` is a valid JSON
`message-content-v1` display string of at most 1,024 characters; explicit null and
empty strings remain null and empty. Rows return `id`, bounded `input`/`output`
and `ioPreview` metadata, without full `inputValue`/`outputValue` copies. These
previews must not be used for copy, export or content search. Display previews
select the complete last message before extracting ordered text parts; media
references are omitted, while literal JSON strings in text remain unchanged.
Caption-only preview semantics participate in the projection context so older
persisted previews are rebuilt through bounded managed projection. Omitting the
opt-in preserves the complete canonical IO and typed-value contract for existing
consumers.

New native share links sign the selected `agent_uuid` together with the Space,
product and time bounds. If no UUID is supplied, exactly one active Agent must
match; its UUID is frozen into the link. Ambiguous selections fail explicitly.
Default `lf` requests that resolve to native storage follow the same rule and
sign the resolved native protocol, so later route changes cannot widen a link.
Public session IO, usage, trace drilldowns and observations reuse that signed
scope and ignore unsigned viewer selectors. Existing version-1 links without
an Agent UUID retain their original product-level scope; recreate them to bind
an individual Agent instance.
