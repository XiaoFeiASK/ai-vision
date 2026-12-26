# Trace assistant

Open **Trace assistant** on a SigNoz or Langfuse trace list to compare the current
page. For native lists, choose **Full time range** to compare all matching traces
with the previous period. Select a page result to open its trace. In trace detail, ask about the trajectory
and select a citation to inspect the original span or observation. The
[panel](../../vfe/src/components/traces/assistant/TraceAssistant.tsx) keeps each
conversation in memory. A background refresh keeps the unsent draft and selected
model in the same view. A new evidence snapshot clears pending excerpts and old citations
so a citation cannot open a different row after a refresh. Open an individual
session to ask about its turns. Public shares and signed trace links have no
assistant entry.

A starter or suggested follow-up submits immediately when the editor is
empty and no excerpts are attached. With a draft, the assistant asks before
replacing the text. With excerpts, it fills the question and waits for an
explicit send. The composer shows each attached field with its own remove
control. **View details** explains what the selected model receives.

| Scope | Evidence | Limits |
| --- | --- | --- |
| `traces` | Current page in display order | Native status describes the root. A successful root can have failed children. Langfuse list status is unknown. |
| `traces` with **Full time range** | Two complete native metric responses | Aggregate questions only. No individual citations, model prompts or excerpts. |
| `spans` | All loaded calls in start order, including calls hidden by view filters | Missing timestamps sort last. Partial traces may omit calls. Start order alone cannot establish causality. |
| `session` | Loaded traces of one session in start order, including turns hidden by search | Ordering compares recorded starts. Missing timestamps sort last. A later success does not establish a retry or resolution. |

The [adapters](../../vfe/src/components/traces/assistant/evidence.ts) preserve
reported zeroes and distinguish missing measurements. Trace usage comes from
the list records. Nested calls can overlap, so the assistant never reconstructs
trace totals by adding call durations or token counts. Native turn cards and
answers share canonical usage, including explicit unknown totals. The Langfuse
session adapter uses reported usage details because its compatibility response
can synthesize a total or fill a missing value with zero.

For tools and Skill reads, the assistant checks available structured results locally with
the detail view's outcome resolver. An explicit failure can override a successful
transport status. The native detail view and standalone drawer use the same
outcome for local answers and model samples when the user has sensitive read
access and masking is off. This check does not attach raw results. The
standalone drawer offers no excerpt controls.

In trace detail, local questions that specify tools or models
use only calls of the requested type. Asking for both includes the union of
the two types and excludes unrelated calls. This applies to rankings, comparisons,
execution order, summaries, skills and media. The assistant
computes counts, mean latency and P95 within that group before limiting the
answer to five citations. It reports unknown call types separately and keeps
the original citation numbers. A request for the slowest successful tool
excludes failed and unknown outcomes before ranking. A request for failed
image calls applies both filters before limiting citations, so a failure
after the first five images remains discoverable. Negated media filters ask
for an explicit outcome because an unknown status cannot establish success.
If the cited call has a different or unknown
type, the assistant explains the mismatch and returns no citation.

**This page** and **Full time range** support P95 latency. A local question
that requests another percentile, even alongside P95, returns guidance
without a chart or citation and records an insufficient result.

Native routing and approval decisions count as model calls when they report
a model name and direct token usage under the [trace usage rules](../../vfe/src/components/traces-otel/traceUsage.ts).

## Local analysis

Page and detail questions run [one fixed query](../../vfe/src/components/traces/assistant/analysis.ts)
through the [AVA browser SDK](https://ava.antv.vision/zh/documentation/browser/).
The JavaScript engine receives in-memory JSON with one-based row references,
call type, duration, tokens, status, start time, two skill/media presence flags
and opaque numeric group memberships. Group labels stay in the local view.
The client validates the result and disposes the engine. Questions and model
responses never supply executable code.
See the [AVA API reference](https://ava.antv.vision/zh/documentation/reference/api/).
The [AVA Agent Skill](https://ava.antv.vision/zh/documentation/agent-skill/)
is optional for external analysis. The platform needs no global CLI or browser API key.

### Charts in answers

Ask “Show the slowest traces on this page in a chart” or “Compare tool
latency” in the relevant view. The [answer](../../vfe/src/components/traces/assistant/TraceAnswer.tsx)
can plot up to five measured citations for duration or reported tokens.
Move over a column, tap it or use the arrow keys. Select the record name
below the plot to open the original evidence. A model answer can supply
references from its sample. Chart values always come from the referenced
records. A single measurement or an unsupported answer needs no ranking chart.

AVA computes rankings and validates the [chart data](../../vfe/src/components/traces/assistant/plot.ts).
The assistant selects a chart for the available evidence. It does not invoke
AVA's model-driven `recommend()` or `visualize()`. A locally bundled
[AntV G2 renderer](../../vfe/src/components/traces/assistant/renderPlot.ts)
loads on demand. It receives numbers and positions only. React displays
names, units, exact monetary strings and links. Model responses cannot
inject chart code, arbitrary chart specifications or remote scripts.

### Grouped calls and data coverage

In trace detail, choose a dimension or ask “Compare failures by tool”,
“Compare reported tokens by model” or “Compare P95 latency by MCP server”.
The [grouping code](../../vfe/src/components/traces/assistant/grouping.ts)
uses known tool identities, model calls, MCP servers, counted Skill records
and media types. An unidentified label cannot form a group. A call may belong
to more than one media group. Lists and sessions have trace-level rows, so
the assistant directs call-level questions to trace detail.
For unmasked native model calls with no standard model name, the assistant
checks `langfuse.observation.model.name` and then `llm.model_name`. The model
ranking and grouped chart share the same call evidence.

AVA computes the distribution across all loaded members before displaying
up to five groups and five source references. Failures sort by count unless
the question asks for rates. Rates use known statuses. P50 and P95 use
nearest rank over measured durations. The reported Token subtotal excludes
missing values and is withheld for duplicate or nested reporting rows in a group.
Never add subtotals across overlapping groups. History and explicit bookmarks
preserve the measurements and sample references without copying group labels.

**Data coverage** checks reported duration, status and Token counts across the
loaded rows, including explicit zeros. It uses AVA profile null counts and
maximum duration, falling back to the fixed query and its ranking if profiling
is unavailable. The denominator includes all loaded rows, even non-billable
calls. This describes field availability, not billing coverage.

The [local starters](../../vfe/src/components/traces/assistant/insights.ts)
show up to two leads from the current snapshot. Signals include two or more
failures in one group, P95 at least three times P50 with a positive P95 and at
least 20 measurements, missing fields, repeated Skill records and Token usage
across turns or models. These thresholds select questions and do not establish
root cause. A local preview never calls a model or creates an assistant turn.
Submitting a question runs a separately timed analysis. The existing model
request schema and telemetry payload stay unchanged.

### Local questions

Local analysis is the default. Suggestions and keyword matches select a single
topic among latency, errors, tokens, overview, order, skills, media, latency
comparison and the first success after a session failure. Rankings and source
lists show up to five rows. Mean and nearest-rank P95 use recorded durations only.
The comparison excludes missing statuses and durations, and reports both
group sizes. Local follow-ups accept a specific reference such as `[2]` or a
turn number for status, latency and usage. “What was its latency?” follows
the previous answer's sole citation. “Which tool failed and what was its latency?”
selects from failures in the current trace. Ambiguous pronouns, multiple
references and unsupported record-level questions prompt the user to narrow
the request or select a model.
Typing a starter or reusing it from history applies the same scope rules as
selecting it. A call-order question needs a trace and a recovery question
needs a session. Unrecognized questions display the supported topics. No question goes to a model
unless the user selects a Space connection.

“Which tool was slowest and did it fail?” selects the longest measured tool
call and then reports its status. “Which failed tool was slowest?” ranks
only failed tool calls. Token rankings follow the same rule. A tie asks for
a specific reference. An unknown status stays unknown.

The [skill and media adapter](../../vfe/src/components/traces/assistant/signals.ts)
uses the trace view's Skill counting rules, including linked file reads.
A failed `SKILL.md` read counts as a tool failure and contributes no Skill load.
“Which SKILL.md read failed?” searches all loaded calls for failed reads before
limiting citations. The read marker stays local and carries no file path.
A load does not prove execution. The adapter identifies image, audio, video and
document types in message blocks and declared attachments, deduplicating types
within a call. Repeated history can put the same attachment in multiple calls.
Masked details skip both projections.
No media fetch, transcription, OCR or document parsing is part of this analysis.

### Full time range

In a native trace list, select **Full time range** to request two adjacent,
equal-duration windows. Each window includes the start and excludes the end.
Opening the assistant alone makes no metric request. The
[client](../../vfe/src/components/traces/assistant/windowAnalysis.ts) calls
`GET /api/v1/spaces/{space_id}/signoz/traces/metrics` with the current agent,
structured filters, `groupBy=model`, `bucket=hour` and `include_cost=false`.
There is no pagination parameter or extra trace-list request.

The [Django provider](../../aivision-py-be/apps/core/trace_query/signoz/provider.py)
uses the existing [statistics aggregate](../../aivision-py-be/apps/core/trace_query/signoz/statistics_aggregate.py)
when the storage projection supports the request. Structured predicates such
as root status use the complete-window path, which can read snapshots on the
server. Both paths include `latencyMs.count`. Deploy Django before the client.
A partial result, missing count, scope mismatch or failed read leaves the
comparison unavailable until the user retries or returns to **This page**.

AVA receives numeric summaries and per-model and hourly counts with opaque
positions. A fixed browser query ranks changes in root error rate, P95 latency,
trace volume and model share, plus gaps in token reporting. It omits unavailable
questions and avoids prioritizing P95 with fewer than 20 durations on either
side. Root errors use all matching traces. Token coverage uses generation and
embedding calls. A reported zero counts as known. Only known tokens contribute
to the displayed subtotal. When nested generations can report the same usage,
the assistant keeps coverage and withholds the subtotal. Blank and missing
model names form one group before ranking changes.

Type a question in the [range conversation](../../vfe/src/components/traces/assistant/AggregateChat.tsx)
or select a suggested metric. Ask “Which model had the most calls?”, then
“How much did it increase?” to compare the same model across both windows.
The [local interpreter](../../vfe/src/components/traces/assistant/windowQuestions.ts)
also handles trace volume, root errors, P95, token coverage and hourly calls.
An explicit full-window question on **This page** opens the range and keeps
the question. Follow-ups reuse the two validated responses. Choose a different
time span or filters in the list to change the data. Per-model P95 and root
errors cannot be inferred from the available call counts. Neither aggregate
view resolves arbitrary dates or durations, distinct model counts or individual
calls and traces. For example, “Which trace had the highest latency?” returns
guidance without a chart. Ask about P95 to compare the two windows. Other
percentiles, unrecognized model IDs such as an absent `o3` and percentage
growth rankings also receive guidance.

The hourly line shows generation
and embedding call starts for the current window. The [bucket checks](../../vfe/src/components/traces/assistant/callTrend.ts)
reconcile all calls before removing partial boundary hours. Gaps, duplicate
hours or fewer than three or more than 168 complete hours suppress the trend.
The peak suggestion uses the highest observed hourly count. These buckets
cannot establish hourly P95 or error rates.

When model call counts change, a waterfall starts with the previous total,
adds the signed changes of up to five models and any net remainder, and
checks the result against the current total. It describes call counts only.
The
[chart](../../vfe/src/components/traces/assistant/WindowChart.tsx) validates
bar data through AVA's visualization schema and renders accessible values and
SVG bars locally. These recommendations use measured changes and translated
prompts. No model, remote chart document or additional service is required.

### Model costs

Select **Range cost** in a supported native list or **Cost** in a trace or
session that has server pricing evidence. The assistant also recognizes
direct cost questions in English, Chinese and Japanese and answers them in
the cost view. Direct billing questions and usage scenarios use the same
[pricing intent check](../../vfe/src/components/traces/assistant/costIntent.ts)
and shared [local cost parser](../../vfe/src/components/traces/assistant/costParser.ts)
even with a model selected and an excerpt checked.
Asking “How much did it cost?” after a model ranking in the
range view carries that model into the pricing query. The assistant does
not send the typed cost question, excerpts or amounts to a
model. A reader with `telemetry.trace.read` can inspect the costs returned by
the native trace, session or range API. The assistant can report recorded
costs and estimates, but cannot verify a debit from a provider account.
When the source lacks cost evidence, the question stays local.

Opening the Space pricing inventory or fetching configured exchange rates
requires `model_pricing.read`. Without it the assistant omits the settings
link and shows the original amounts without looking up exchange rates.
Editing pricing rules still requires `model_pricing.manage`.

The [cost analysis](../../vfe/src/components/traces/assistant/costAnalysis.ts)
uses the trace or session summary for detail questions. It never adds up
the visible calls. A range request uses two independent metrics reads with
`include_cost=true` and the same scope validation as the numeric comparison.
These requests need the provider's full pricing evidence and can use complete
snapshots. Ordinary range analysis still uses the cheaper numeric requests.
AVA computes monetary coverage from counts. Only additive, complete,
same-currency totals can produce a decimal difference or model spend
comparison. Single-currency non-USD comparisons retain their native currency
without USD display conversion, and mixed currencies cannot share a ranking or
chart. The chart shows amounts when comparable and coverage otherwise. In
**Range cost**, a **Rank by** selector defaults to **Current spend** and can
re-rank across all returned model groups before taking the top five by
**Increase**, **Decrease**, **Absolute movement** (`|current - previous|`,
retaining the sign), or **Growth rate** (`(current - previous) / previous`),
displaying paired non-negative **Baseline** and **Current** bars alongside
signed deltas and growth rates via
[CostComparisonChart](../../vfe/src/components/traces/assistant/CostComparisonChart.tsx).
Models with a zero previous baseline are excluded from growth-rate ranking with
an explicit explanation while still ranking normally by increase and absolute
movement; empty directional growth results distinguish no matching comparable
models from an all-zero-baseline window. When current pricing is partial, the
default model list prioritizes missing charges, then shows at most five models.
An absent model in a period with incomplete pricing never inherits period-wide
subtotals or coverage under the absent model's name. The shared
[cost summary](../../vfe/src/features/model-pricing/CostSummary.tsx) identifies
reported amounts, estimates, known subtotals and subscription equivalents.
An unknown charge cannot establish a zero cost.

The [cost conversation](../../vfe/src/components/traces/assistant/costQuestions.ts)
compares all returned model groups, including those outside the five visible
rows, and stays in sync with the **Rank by** selector and requested growth
direction. Ask “Which model
contributed most to the increase?”, “Which model had the largest spending
change?”, “Which model had the highest spend growth rate?”, or follow up
with “What about by growth rate?”, “What did it cost last period?” or “What if
we reduce its current usage by 20%?”. Undirected change rankings select
**Absolute movement** (`|current - previous|`, retaining the sign). Combined
ranking and usage-scenario questions resolve the requested ranking criterion
before applying the usage multiplier and ask for clarification on ties or
ambiguous targets. For an observed change or historical premise check such as
“Why did total cost drop by 10%?” or “Please check if model-c usage is
increased by 20%. What was the actual cost change?”, the answer gives the
measured difference and percentage when available, does not project a
hypothetical forecast, and notes that stated usage changes cannot be verified
from cost totals alone. Explicit usage scenarios scale a complete observed
baseline assuming unchanged rates and usage mix, keep observed spend separate
from estimates, and distinguish three forms: **reduce by `P%`** (`0–100%`),
**reduce to `P%`** of baseline (`0–100%`), and **increase by `P%`** (`0–1000%`,
allowing `>100%`). A complete zero observed baseline stays at zero with an explicit
explanation distinct from missing pricing. Negative percentages, ranges, price
changes, ambiguous phrasing such as “if usage is 20%”, and contradictory
requests such as “save with 20% more usage” fail closed. Missing prices,
non-additive measurements in either period, mixed currencies and subscription
equivalents cannot establish rankings or scenario estimates. Trace and session
details support the single evidence set only.

The page, range and cost views keep separate drafts and conversations.
Each aggregate conversation retains up to 12 turns in memory. Returning
to the same validated snapshot does not repeat a metrics query.
**New conversation** clears only the active view and starts a new execution
session at turn 1. Changing the evidence or refreshing pricing clears the
affected aggregate conversation. A background refresh in the same view preserves
unsent text even while inspecting an execution. Submitting the draft
loads fresh evidence. **History → Reuse** replaces the range draft with the
page question. Later edits stay on **This page** across a background refresh.
The page journal and model context exclude aggregate turns.

The initial query records the outcome of the actual answer. Unsupported
first questions and follow-ups both record `insufficient`. Follow-ups over
nonempty evidence use local execution reports with counts only. When both
windows are empty, follow-up questions and suggestions are disabled.

When the provider reports missing rates, **Model pricing** opens the Space
inventory in another tab. The link carries only the Space and a valid
comparison range of up to 31 days. For wider ranges or details without
bounds it opens **Price rules**. The inventory covers the Space and can
include other agents. A user with `model_pricing.manage` can check the
provider, exact model ID, prices per million tokens and effective date.
The [guide](../../vfe/src/components/traces/assistant/CostGuidance.tsx) also
distinguishes missing identity or usage from a missing rate. Reload a detail
or select **Refresh cost analysis** to read updated evidence.

### Previous period on one page

Langfuse lists and native lists with keyword, tag or content conditions retain
**Compare this page with the previous period**. It makes one additional page
request. The [comparison](../../vfe/src/components/traces/assistant/period.ts)
uses the previous equal-duration window, with the same Space, source, agent,
predicates, sort, page and limit. The list stays in place. Langfuse's exact
trace ID lookup bypasses time filtering, so it has no comparison action.
Both ISO timestamps and epoch milliseconds from dashboard links work for
the range calculation and the displayed dates.

The two samples can have different sizes. Each mean, P95 and root error
rate shows its own denominator. Error-rate differences use percentage points.
Missing values stay unavailable. A lower bound on the total cannot yield an
exact change. These estimates describe the two pages, even if more matches
exist. The client never sends the previous period to the selected model.
Closing the comparison aborts the fetch. Retrying requires a click.

## Automatic assistant traces

The assistant records its own work in a separate logical `ava` project per
Space. Each question or period comparison produces one trace, even when the
user never opens History or saves an answer. The project spans the Space's
agents and data sources. Starting a new chat starts a new session.

Choose **Execution details** below an answer to inspect that turn in the
assistant. **View session** narrows the list to the same conversation.
After a reload, reopen the assistant and choose **History → Execution traces**
to [browse earlier executions](../../vfe/src/components/traces/assistant/observability/ExecutionHistory.tsx).
These controls stay inside the assistant. Opening a trace leaves the business
URL, filters and chat intact and generates no new assistant activity.

| Execution | Measured spans under `assistant.turn` |
| --- | --- |
| Local | `ava.analyze`, then `answer.local` |
| Model | `ava.analyze`, `context.sample`, then `model.request` with server children `model.trial` and `answer.validate` when reached |
| Period comparison | `period.fetch`, then `ava.analyze` across the two pages or full windows. A full comparison records the current trace count and no model sample. |

The [browser](../../vfe/src/components/traces/assistant/execution.ts) sends
one bounded report on completion, insufficient evidence, failure or stop. The
[server](../../aivision-py-be/apps/core/services/assistant_project.py) measures
the AgentLens round trip and response validation independently. A failed or
skipped trial ends at `model.trial`, even when AgentLens returns HTTP 200.
Only a successful trial reaches `answer.validate`. The ask
request carries correlation in `X-AVA-Trace-Id`, `X-AVA-Session-Id`,
`X-AVA-Turn`, `X-AVA-Source` and `X-AVA-Topic` headers outside the model input.
Each side contributes once to the same Space and owner’s trace. A stopped
browser can have a successful server result. Server offsets are anchored at
the browser request start because one-way transport latency is unknown.
Overlapping durations must not be added together.

The project uses [its own table](../../aivision-py-be/apps/core/migrations/0051_trace_assistant_trace.py)
in the platform database, separate from business traces and saved answers.
Apply migration 0051 after 0050. Reversing 0051 drops assistant telemetry
and its ratings. No external collector or new provider project is required.
The project excludes question and answer text, excerpts, business record IDs,
model credentials, raw errors and media. The database retains ownership for
access control. Responses omit member identities and scope conversation IDs
to the user and Space. Members with `telemetry.trace.read` see their own runs.
Those with `space.settings.manage` as well can inspect all runs in the Space.
The assistant UI does not display or submit ratings. The API still accepts
owner ratings from older clients, and existing records remain readable.

The [API](../../aivision-py-be/apps/core/views/assistant_project.py) uses
`/api/v1/spaces/{space_id}/trace-assistant/project/traces` with session
authentication, CSRF on writes and private, non-cacheable success responses.

| Operation | Behavior |
| --- | --- |
| POST collection | Record fixed browser steps and counts. The server rejects free text, extra fields and forged server steps. |
| GET collection | Return 25 traces per page and counts across the filtered set. Filter by `days` (1, 7 or 30), `state`, `mode`, `rating`, `session_id` and one-based `page`. |
| GET `/{trace_id}` | Return timing, parent relationships, outcome, version, scope, sampling and feedback. |
| PATCH `/{trace_id}` | For compatibility, the owner can set `helpful` to true, false or null. This field is independent of a private bookmark. |

The read window is 30 days. Later writes remove up to 100 expired rows at
a time. Browser reports and feedback share a 120 writes/minute per-user
throttle within each worker. Delivery is best effort. Closing a tab or
losing connectivity can drop browser measurements. An accepted model trial
can still produce a server-only trace. The UI keeps answers usable when
reporting fails.

Filter for failed or insufficient turns to locate evaluation
candidates. The model version tag includes a short hash of the fixed prompt
template before rendering. Use it to compare strategies alongside topic,
coverage and citation counts. Browser reports are client-supplied.
Neither the presence of a citation nor an answered status proves correctness.
This feature does not train a model or change prompts automatically.

## Personal question history

**History** opens a separate [question browser](../../vfe/src/components/traces/assistant/QuestionHistory.tsx).
Search question and answer text, filter by outcome and expand a run for its scope,
coverage, AVA time, optional model request time, sample size and references.
Timings are browser-observed elapsed intervals. The model interval includes the
network and server. These steps describe application events, with no hidden model
reasoning or inferred token charges.

The [journal](../../vfe/src/components/traces/assistant/runs.ts) holds up to 40
completed, insufficient, failed or stopped turns in memory on the current agent
page. It writes no new business traces or chat database entries. Changing user,
Space, permissions, agent or data source resets it, as does leaving or reloading
the page. Starting a new conversation retains history and disables prior source
links. Standalone trace and session drawers share a journal within their
agent and source. Reusing a question fills the composer without submitting.
An unchanged starter keeps its original topic. Editing it switches back to
free-form interpretation. Clearing history
preserves the active chat. A turn with excerpts retains only operational metadata,
excluding its question, answer, excerpts and references.

### Private saved answers

Saving is a separate, explicit action in the expanded history entry. The
[saved view](../../vfe/src/components/traces/assistant/SavedRuns.tsx) loads
only on demand. The confirmation covers the visible question, answer, scope,
mode, outcome, row count, citation count and elapsed time. A saved entry has
no trace snapshot, source identifiers, model credentials or executable links.
Reusing its question fills the editor for the current sample. Historical
citations stay inert. Local token and latency rankings include the measured
values next to the reference numbers in the confirmation and saved text.
Search by question, answer or scope. The list ignores any stored rating.

The [owner-scoped API](../../aivision-py-be/apps/core/views/trace_assistant_runs.py)
uses `/api/v1/spaces/{space_id}/trace-assistant/agents/{agent_uuid}/{source}/runs`.
It requires a session and `telemetry.trace.read`. Writes also require CSRF.
Django resolves the active Space agent and enabled trace data source
(`signoz` or `langfuse`). Every read and change also matches the signed-in user.

| Operation | Contract |
| --- | --- |
| GET collection | Newest first with a limit of 40 per user, Space, agent and source. Responses set `private, no-store`. |
| POST collection | Save an answered or insufficient turn with `attached: false`. At capacity return 409 and preserve every saved entry. |
| PATCH `/{run_uuid}` | For compatibility, accept only `helpful` as true, false or null to clear the rating. |
| DELETE `/{run_uuid}` | Permanently remove that entry and its rating. Clearing recent runs has no effect on saved entries. |

The platform database stores **plain text**. The UI excludes excerpt turns.
The API rejects extra fields, recognizable secrets and common trace identifiers
with 422. It cannot establish the provenance of arbitrary submitted text or
detect every sensitive name. Review the text before saving. There is no
automatic expiry. Apply [migration 0050](../../aivision-py-be/apps/core/migrations/0050_trace_assistant_run.py)
before enabling the API. It adds one table and an owner index. The old
application can leave the table in place. Reversing the migration drops saved data.

## Model questions and follow-ups

The selector lists available connections with a configured key. The
[Django view](../../aivision-py-be/apps/core/views/agentlens_proxy.py) requires
a browser session, CSRF, `telemetry.trace.read`, `model_connection.read` and
`diagnosis.execute`. AgentLens checks connection availability in the same Space
and retains the provider credentials.

`POST /api/v1/spaces/{space_id}/trace-assistant/ask` accepts a
[bounded snapshot](../../aivision-py-be/apps/core/services/trace_assistant.py).

| Field | Contract |
| --- | --- |
| `connection_uuid`, `scope`, `question` | Saved connection, scope above and up to 1,000 question characters |
| `total_rows`, optional `summary` | Full loaded count, P95 and counts of durations, known statuses, errors and token measurements. Optional `skill_count` and `media_count` count records with evidence. |
| `rows` | 1–100 records with `ref`, `parent_ref`, `name`, `model`, `status`, `start_ms`, `duration_ms` and `tokens`. Span rows can include `call_type` (`tool`, `model`, `other` or `unknown`). Optional `skill` and `media` carry a label and unique media types. Names and labels have a 120-character limit. |
| Optional `history` | Up to three previous question/answer pairs for that connection, excluding turns with excerpts |
| Optional `excerpts` | Only for `spans`. Trace-level `input`, `output` or both, each up to 1,500 characters |

The [client](../../vfe/src/components/traces/assistant/answers.ts) prioritizes
extremes, errors, skill and media evidence, and the beginning and end of long
trajectories. It reserves up to five matches per requested media type and
prioritizes failures and evidence for the requested topic within the named
call type. The request summary still covers the full snapshot. Where possible,
the client retains a measured P95 example, explicit references, recent model
citations, adjacent session turns and parent branches. It replaces source IDs with numeric
references. Names and questions can still contain sensitive text.

The internal Langfuse detail view honors a valid `parentObservationId` first.
If recovery fails despite an explicit parent reference or child link, the
view sets `parentMissing: true`. A span path alone does not imply a missing
parent. If the span's path and a child link resolve to different parents,
the tree follows the span's path and sets the same marker because the parent
is uncertain for aggregation. Child links can come from metadata or a
top-level span link. Shared traces and public LangGraph responses keep their
existing shape.

For either data source, the client sends `parent_missing: true` alongside
`parent_ref: null` for unresolved or conflicting parents. It does so only for
standalone token questions with all loaded spans, integer measurements and
at least two reporting model calls. Requests with history or excerpts omit
the marker and retain any resolved display parent. Django removes the marker
before building the model input. Upgrade the backend first because older
servers reject unknown row fields. After upgrading the frontend,
refresh any open Trace detail tabs before asking about token totals. An older
client can still present a missing parent as a root and double-count usage.

For unmasked detail with `telemetry.trace.read_sensitive`, users can
[preview and select](../../vfe/src/components/traces/assistant/TraceExcerpts.tsx)
plain-text prefixes for one question. Selection resets on send. Excerpts can be
incomplete and do not establish user intent.

Django passes the snapshot as untrusted data to a fixed
[AgentLens LLM trial](../../../agentlens/docs/api.md). The trial creates no job
or diagnosis record. It cannot fetch additional telemetry or invoke tools.
The [trial adapter](../../aivision-py-be/apps/core/services/trace_assistant.py)
derives citation labels and an index of failures from the submitted rows. Sparse
samples can include a skill and media index. For session follow-ups, it links
only consecutive turn numbers actually present. For a follow-up on a single
trace or call, it resolves a unique prior citation against the current rows.
These fields are server-derived. The client cannot submit its own indexes.

For native Trace detail, the assistant reads each span's canonical
`usage.total`. Zero is reported usage and null means unknown. Only spans
without that field fall back to measurements from their attributes.

For a Trace detail question mentioning tokens, Django derives `token_evidence`
when all loaded spans are present and at least one model call is identified.
It skips the trace-wide evidence for a question citing a call, history,
excerpts, fractional token counts or a mismatch between the summary and the
number of rows with token measurements.
For trace-wide usage, the model should give the recorded subtotal when
available and report coverage among identified model calls and across all
loaded records. It should state how many records have unknown call types
when that count is positive. Those records are separate from identified
model calls without usage. An explicit zero counts as reported.
The subtotal stays null if no model calls report usage, reports may overlap
or their sum exceeds the safe integer range. The model receives
`subtotal_status: overlap` for overlapping call paths or `missing_parent`
when a missing or conflicting link could hide overlap between reporting
branches. Both preserve the coverage counts. Independent siblings remain additive.

For example, if the only identified model call reports 15 tokens and four
other rows have no measurements, model coverage is 1/1 and loaded-row
coverage is 1/5. Reports from other call types count only toward the latter.
These figures describe submitted rows. Numeric references cannot establish
unique source IDs, complete trace capture or actual consumption.

On success, `data.answer` and `data.supported` contain the model's explanation
and its assessment of evidence sufficiency. Django checks numeric citations
against submitted rows. It cannot verify the original capture or the model's
conclusions. Stopping the browser request may leave inference running.

For a standalone factual token question in Trace detail, Django can also
return `data.token_summary`. This response-only object comes from the validated
snapshot. Neither the client nor the model supplies it.

| `scope` | Evidence shown by the [application](../../vfe/src/components/traces/assistant/tokenSummary.ts) |
| --- | --- |
| `call` | The requested `ref` and its own `tokens`, including zero or null. A question about `[2]` can show 15 tokens even when all reporting calls together recorded 807. |
| `unavailable` | The requested `ref` is absent from the submitted rows. |
| `sample` | Only `sampled_rows` out of `total_rows` were submitted. No extrapolated coverage or subtotal. A single submitted call can still be answered by reference. |
| `loaded` | The existing `token_evidence` counts, subtotal and status with `total_rows`. When the sum is unsafe, the application explains why and retains both coverage counts. |

The browser checks the scope and counts against the request and displays one
answer. A matching summary replaces model prose and citations even when
`supported` is false. Related records come from the requested call or up to
five reporting model calls. The summary includes their numeric references
and indicates when only some reporting calls are shown. Question history,
explicit bookmarks and subsequent model context retain the same text so a
follow-up can refer to a single cited call. An insufficient verdict still refers
to the model explanation. A user can ask for further analysis in a follow-up.
Filtered or comparative questions, history and excerpts stay on the existing
model path. Clients also use that path if a compatible summary is absent.

## Verification

The [runtime checks](validation/trace-assistant.md) cover period comparisons,
follow-up questions, media citations and execution traces on synthetic data.

| Local fixture | Expected behavior |
| --- | --- |
| [Assistant project](../../vfe/tests/e2e/traceAssistantProject.spec.ts) | Reopen the assistant after a reload, inspect server and browser spans for an unsaved turn, filter by session, mode and outcome, and verify access loss and an unchanged business URL. |
| [Drawer and refresh](../../vfe/tests/e2e/traceAssistantScope.spec.ts) | Share a scoped journal across standalone trace and session drawers. Retain drafts through background reads while invalidating links to changed snapshots. |
| [Native trace and list](../../vfe/tests/e2e/traceAssistant.spec.ts) | Rank 8 rows, open the slowest trace, find the failed tool and follow its citation. Clear or reuse questions without forwarding private turns. |
| [Multi-branch trace](../../vfe/tests/e2e/traceAssistantComplex.spec.ts) | Among 110 calls, count two distinct Skill records including a linked load/read pair. Find four media types in one call, retain late references in the 100-row model sample and check for unintended network requests. |
| [Sessions](../../vfe/tests/e2e/traceAssistantSession.spec.ts) | Order four shuffled turns. Check failure at turn 2, a six-second duration, subsequent success at turn 3, zero versus unknown tokens and mixed-session isolation. |
| [Costs](../../vfe/tests/e2e/traceAssistantCosts.spec.ts) | Verify permissions, scope, price setup, subscriptions, retry and refresh. [Amount tests](../../vfe/tests/traceAssistantCosts.test.ts) exercise tiny deltas and missing coverage. [Guidance tests](../../vfe/tests/traceAssistantPricing.test.ts) exercise access and date bounds. |
| [Full time range](../../vfe/tests/e2e/traceAssistantWindow.spec.ts) | Verify scope, two reads, chart switching, cancellation and retry. [AVA tests](../../vfe/tests/traceAssistantWindow.test.ts) cover ranking and denominators. [Chart tests](../../vfe/tests/traceAssistantChart.test.ts) cover grouped values, missing data and text labels. |
| [Previous period](../../vfe/tests/e2e/traceAssistantPeriod.spec.ts) | Check filter and page fidelity, comparison deltas, lower bounds and explicit retry for both trace sources. |
| [Saved answers](../../vfe/tests/e2e/traceAssistantSaved.spec.ts) | Confirm before saving. Reload, search previously saved answers, keep references inert and remove one answer. |
| [Focused analysis](../../vfe/tests/traceAssistantAnalysis.test.ts) | Check measured denominators, sparse 500-call samples, ambiguous follow-ups, type-specific media and refusal to infer cause. |
| [Local insights](../../vfe/tests/e2e/traceAssistantInsights.spec.ts) | Compare 40 tool calls, open the fourth failure at its original position and check missing fields on a narrow display. |
| [Grouping](../../vfe/tests/traceAssistantGroups.test.ts) and [recommendations](../../vfe/tests/traceAssistantInsights.test.ts) | Verify the AVA query, safe labels, nulls, overlapping usage, ranking, localized questions and original references. |

From `ai-vision/vfe/`, run `npm run test:trace-evidence`, `npm run test:session-io`
and `npm run test:e2e -- tests/e2e/traceAssistant`. From
`ai-vision/aivision-py-be/`, run
`.venv/bin/python manage.py test apps.core.tests.test_trace_assistant apps.core.tests.test_trace_assistant_runs apps.core.tests.test_assistant_project apps.core.tests.test_native_query apps.core.tests.test_statistics_aggregate`.
Fixtures cover client behavior and service boundaries. Live acceptance still
requires authenticated platform data, a real Space model, context-limit checks
and comparison of answers and citations with the original records.
