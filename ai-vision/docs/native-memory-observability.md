# Native PowerContext memory observations

Memory observations scan recorded MCP calls and native PowerContext recall operations through the SigNoz `GET /api/v1/ai-vision/memory/operations` endpoint. This endpoint retains the existing organization, space, Agent and time filters and candidate pagination/byte/admission bounds. It does not change MCP discovery or turn HTTP calls into MCP tools.

## Supported evidence

The native adapter summarizes the two major operations, `prepare_context` and `capture_content_source`, from the normalized `powercontext.client` and `powercontext.server` instrumentation scopes. Each linked dependency/transport/application chain represents one business invocation. Prefer the SDK dependency boundary when present, then HTTP transport, then application; no server record or body is required. Scope binding, middleware wrappers and internal stages remain in the complete trace without increasing the summary call count. Repeated exports with the same trace/span identity do not multiply calls. A linked MCP operation or explicitly MCP-marked transport owns its nested native operations.

The selected business boundary supplies its actual outcome and duration. `powercontext.operation.outcome=success` is explicit success even when OTel status is UNSET; its own explicit error overrides success. A recovered lower transport attempt does not overwrite the SDK final outcome. Missing/cancelled/blocked outcomes remain unknown. Missing SDK duration is not replaced by a shorter server duration, and no OTel status is rewritten. New SDK boundaries and different operation boundaries remain separate, even when names or timestamps are close.

A linked `memory.search` stage contributes search evidence only when its mode establishes execution and it is not explicitly disabled/absent. A nonnegative integer result count supplies count-only hit evidence. Zero is a measured miss; missing/invalid counts are unknown, and unknown native search counts make the aggregate hit rate unknown. A skipped stage does not enter the search denominator. More than one linked search stage remains ambiguous: the invocation is visible but search metrics are not guessed.

The invocation duration measures the selected business boundary and retains fractional milliseconds. Native Trace aggregation uses the same original timestamps, preserving ISO microseconds and numeric nanoseconds; generic tool-duration attributes do not override this boundary. Capture is a separate business call and never enters the search denominator or creates saved-memory/inventory evidence. A search stage belongs only to its nearest preparation invocation, not every ancestor preparation. Search-duration fields use the linked search stage, when measured; the recall duration is not substituted for a missing stage duration. Memory entries and current inventory remain unavailable without separate recorded content/list evidence. HTTP argument summaries stay empty; raw queries and memory bodies are not required or captured by this adapter.

This initial support does not cover standalone native memory CRUD, orphan search stages, experience search, topic-memory search or background consolidation. Those require additional typed adapters rather than name-based guesses. Existing MCP result parsing remains unchanged.

## Submit trace experience material from the UI

1. Apply the backend migrations. By default, Space administrators can connect to a public HTTPS Server. For private networks, plain HTTP or stricter policies, see [Server access policy](#server-access-policy).
2. As a Space administrator, open **Memory Observability → Connect to Memory Observability**. Under **Save traces to a memory service**, select **Manage PowerContext**. Select **Configure connection**, enter the Server URL, enter its token if required, and select **Verify and save**. This verifies the connection and stores it once for the Space. A blank token retains the current credential for the same Server. The binding list shows each Agent with its current Scope ID. Use **Add binding** to associate an unbound Agent with an existing Scope before its first save, or **Edit** to change an existing binding. To switch Servers, enter the new Server URL in **Configure connection**, review how many Agent bindings are affected, then select **Verify and switch Server**. Once verification succeeds, AI Vision clears the old assignments for this Space. Existing content stays on the previous Server. Choose a destination on the new Server before the next submission.
3. Open a native SigNoz trace as a member with sensitive trace read permission. Select **Save to PowerContext**. Agents with a binding go directly to a preview showing the target Server and Scope, recorded user question, visible reply, tool steps and provenance. Missing user questions prevent submission. Missing final replies and excerpt limits are indicated in the material.
   When the trace and primary Agent have no recorded reply, AI Vision can use the last model response only if its input or output history links it to the current question. This also applies to a single model call. Without that link, you can still save the trace with `No final reply recorded.`
   If a marker such as `[REDACTED]`, `[FILTERED]` or `[MASKED]` replaces the entire input, preview and submission return HTTP 422 without writing to PowerContext. AI Vision does not substitute a previous question or an internal model prompt. If only the reply is masked, the preview and saved record retain the question and show `No final reply recorded.`
   AI Vision marks a task as `failed` when the selected root (`rootObservationId`) reports an OpenTelemetry error or a Langfuse level of `ERROR`. Without either signal on the root, the task status stays `unknown`, even if a wrapper or child span failed. For failed tasks, AI Vision uses the root's Langfuse error message when available and falls back to the OpenTelemetry error message. Only the selected root and its descendants can supply tool steps, truncation warnings or a fallback model reply. A reply from a sibling branch is excluded even when the question text matches.
4. For an unbound Agent, select a destination in **First Scope binding** and choose **Bind and preview**. This saves the binding immediately, then loads a fresh preview. Cancelling here before binding changes nothing. Cancelling the subsequent preview leaves the binding in place.
   - **Create a new Scope** is the default. Members with sensitive trace read permission can create a dedicated Scope using the saved Server connection. AI Vision sends the connection revision to `POST .../agents/{agent_id}/binding`. The Server credential must allow Scope creation. Retries use a stable per-Space and per-Agent creation key.
   - Space administrators can select **Bind an existing Scope** and enter its ID. AI Vision verifies the Scope before saving the binding via `PUT .../agents/{agent_id}/binding`. Both operations reject an outdated connection revision.
5. Check the bound Scope ID and trace in the preview. Only **Confirm submission** sends the material. The submit endpoint requires an existing binding and returns HTTP 409 for an unbound Agent. The backend reads the scoped trace again, compares its material and destination with the preview, and rechecks permissions, the Agent and the saved connection immediately before sending a `powercontext.task-outcome.v1` to `POST /v1/work/outcomes/record`. The Source ID includes the actual Scope ID for both automatic and manual bindings. Identical submissions to the same Scope reuse the same Source ID. After upgrading, resubmitting a trace exported by the earlier automatic binding implementation may create a second source because the old ID omitted the Scope ID. PowerContext returns a task-outcome receipt. Subsequent experience generation and review take place in PowerContext.
   The dialog stays open and prevents repeat submissions until it shows a receipt or an error. If the preview expires, AI Vision blocks confirmation until **Refresh preview** succeeds. Check the updated Server, Scope and trace before submitting again. A network timeout allows a retry of the same submission with the original Source ID.
6. With sensitive trace read permission, open **Memory Observability → Connect to Memory Observability**. Select **View PowerContext traces** (or **Manage PowerContext** for administrators), then select **View saved traces** on an Agent’s row. Expand a question to read its recorded reply, status and observations, or open the original trace. AI Vision pages through the currently bound Scope and shows submissions whose provenance matches the Space, Agent and trace. New submissions also preserve the Trace’s observed start and end, and **View original trace** carries that bounded detail window into the Trace URL. Records saved without that range retain the existing Trace-ID or default-window behavior; resubmitting one after upgrading creates a new Source because the outcome now includes its observed time range. Members without Space management permission can browse these records using a read-only list of Agent IDs, Scope IDs and the connection revision. Connection settings and manual binding controls remain restricted to Space administrators.

Service identities such as the PowerContext Server cannot bind a Scope, preview or submit a task outcome, or browse saved traces. A Space administrator can still remove an obsolete binding.

Space administrators can select **Test connection** next to **Configure connection** to check the saved Server and credential. With a token, AI Vision requires a principal ID from `GET /v1/access/me`. Without a token, the Server must support `GET /v1/connection/identity`. Anonymous access requires a Server ID, explicit `disabled` values for both `authentication` and `access_mode`, and a null `principal`. HTTP errors never establish anonymous access. The check leaves settings and Agent bindings unchanged. A successful result confirms that PowerContext returned an identity. It does not verify permission to create Scopes or write outcomes.

### Server access policy

The optional backend environment variable `AIVISION_POWERCONTEXT_SERVERS` maps Space UUIDs to rules. Restart the backend after changing it.

- A Space without an entry can use public HTTPS URLs. This also applies to unlisted Spaces on existing deployments. To disable connections for a Space, give it an empty list.
- A list limits the Space to those exact base URLs, for example `{"<space-uuid>":["https://pc.example.org"]}`.
- To allow public HTTPS alongside a specific private or HTTP endpoint, use `{"<space-uuid>":{"servers":["http://127.0.0.1:8000"],"allow_public_https":true}}`. The address must be reachable from the AI Vision backend.

Use a base URL without embedded credentials, query parameters or fragments. For each request, the backend resolves the host and connects directly to a validated address without following redirects. Unless the base URL is explicitly listed, every resolved address must be public. Changing the URL never forwards the previously saved token to the new address. Failed verification leaves the current connection and bindings intact.

## PowerContext Server setup

One dedicated `PowerContext Server` identity per deployment, in one Space that the user selects to represent the whole Server stream. The Server reports with its own Agent UUID + SpaceKey; `service.name` is only a label. AI Vision models this as a **shared service identity**, not an Agent runtime: the Agent UUID is the OTLP credential, while the Agent fleet list and the Agent selector group it separately from Agent products. The Agent market does not list service identities; shared memory services are configured from Memory observability.

**Prerequisites**

- PowerContext Server `1.6.0` with `tracing-otlp`.
- AI Vision with a SigNoz data plane that supports `GET /api/v1/ai-vision/memory/operations`; an older plane returns API 3011.
- Permission to manage Agents in that Space.

### 1. Create the identity and routes

```bash
cd ai-vision/aivision-py-be
uv run python manage.py configure_powercontext_server --endpoint https://<signoz-query>
```

Idempotent. Creates/restores `POWERCONTEXT_SERVER` (`agent_product=powercontext-server`, `capabilities.service_identity=true`, `capabilities.memory_provider=true`) and three default SigNoz routes (`traces`, `logs`, `metrics`; filter `powercontext-server`). The `memory_provider` capability makes **Memory observability** list the shared service for Space-level setup and first-trace verification; future memory services use the same contract. Set `SIGNOZ_API_KEY` if this is the first SigNoz route.

### 2. Create the service identity instance

- UI: **Memory observability → Shared memory services → Connect PowerContext Server**. The card reports recent trace activity from the selected service identity in the last 30 minutes and starts rapid verification only while its setup guide is open.
- API: `POST /api/v1/spaces/<space-id>/agents/create` with `{"agent_product":"powercontext-server"}`.

Record the **Agent UUID** and a query **SpaceKey** (use a saved query key, or in Space settings → API Keys select Create query key and copy the value when it is shown). The separate Write key row is not valid for the OTLP exporter. The identity is the global type; the Agent is the concrete instance in that Space.

### 3. Configure the Server

```bash
uv tool install 'powercontext[cli,server,tracing-otlp]==1.6.0'

export POWERCONTEXT_SERVER_HTTP_HOST=127.0.0.1
export POWERCONTEXT_SERVER_HTTP_PORT=18081
export POWERCONTEXT_SERVER_ACCESS_MODE=disabled
export POWERCONTEXT_SERVER_TRACING_ENABLED=true
export OTEL_EXPORTER_OTLP_ENDPOINT=https://<ai-vision>/api/public/otel
export OTEL_EXPORTER_OTLP_HEADERS="Authorization=Basic%20$(printf '%s:%s' '<agent-uuid>' '<space-key>' | base64 | tr -d '\n')"
export OTEL_SERVICE_NAME=powercontext-server
```

Start the Server in a dedicated terminal and keep it running:

```bash
powercontext server run --no-env-file
```

In another terminal, confirm the exact address used by the probe:

```bash
POWERCONTEXT_CLIENT_SERVER_URL=http://127.0.0.1:18081 powercontext ready
```

With no embedding profile configured, Basic memory uses the FTS recall path, and the probe's explicit atomic-memory write is available to that path before recall. To exercise hybrid recall, configure the embedding profile in PowerContext's vector-search guide and rerun the probe; a vector-only deployment that does not synchronously index explicit writes fails the marker assertion.

### 4. Run the acceptance

```bash
cd deploy/tests
export AIVISION_SESSION_COOKIE='<browser-cookie>'
export AIVISION_SPACE_KEY='<space-key>'
export SIGNOZ_VERSION='<signoz-version>'

python3 powercontext_server_acceptance.py \
  --ai-vision https://<ai-vision> \
  --powercontext http://127.0.0.1:18081 \
  --space-id '<space-uuid>' \
  --agent-uuid '<agent-uuid>'
```

**Pass criteria**: PowerContext 1.6.0; exactly 2 new memory calls for this invocation; 1 search with 1 hit; both calls `ok` with duration; Trace has `canonical -> optional transport -> application -> stage` with the same span IDs; public Trace has the same chain. The Memory overview totals must match the independent server totals, not the bounded `recentCalls` preview; when that preview is capped, the totals still may not fall below the rows shown. The probe snapshots existing trace IDs before sending its calls. On 1.6.0 it selects candidates by the current Scope ID before applying the two-call limit, polls unresolved current-Scope traces until their chain settles, and ignores other or missing-Scope traces; timestamp ordering is not used. On 1.5.x, which has no Scope ID, the probe requires a two-second quiet period before sending calls, then accepts calls only at or after this invocation; a call inside the 2-second clock-skew allowance but before the invocation, or a previously unseen call during the quiet period, is reported as inconclusive instead of passing. A SpaceKey (`--space-key` or `AIVISION_SPACE_KEY`) is required for the public check; `--skip-public-trace` records `publicTraceChecked: false` and must not be reported as a full pass. The summary records the AI Vision build, SigNoz version and PowerContext version, the observed overview, and the fresh-call delta.

**Notes**

- Run on a quiet dedicated identity; concurrent traffic breaks the "exactly 2 calls" assertion.
- The Server must use FTS/hybrid recall or synchronously index explicit atomic-memory writes. The probe waits `--memory-index-wait` (default 2s); a vector-only Server that does not embed explicit writes fails the marker assertion.
- PowerContext 1.5.x does not emit `powercontext.scope.id`. For the regression baseline, pass `--expected-version 1.5.0`; the probe uses the pre-run trace-ID baseline, a quiet-period check, required call timestamps, isolated marker, call counts, durations and parent chain, and only requires the Scope attribute on 1.6.x.
- The Agent fleet lists this entry under **Shared services**; setup and first-trace verification live on **Memory observability**, because several Agents can share one memory service. The page renders one setup card per service identity with `capabilities.memory_provider=true`, so additional memory products do not need a PowerContext-specific UI branch. The selector keeps it selectable but separate from Agent runtimes. **Open service view** selects the Server identity on the Memory observability page, and the data dashboard uses the standard Agent dashboard. Detailed calls and content remain on the Memory and Trace pages.

## Trace and Run enhanced views

The Trace memory summary and standalone memory drawer share localized operation labels without changing the raw operation names, source IDs or API measurements. The standalone view uses operation vocabulary only for native calls; MCP calls retain tool vocabulary, and a mixed window names both. The server-level `callKinds` array records kinds from all canonical calls before name grouping and the recent-call limit, so preview filters and truncation cannot change this classification. Configuration catalogs and MCP tool definitions retain their original tool labels. Expanded records follow the neutral call-card and source-link styling used by MCP and Skill summaries. The standalone page retains window-wide totals and percentiles even when its recent-call preview is limited; Trace totals cover the loaded trace and sum the selected business durations, rather than displaying a window percentile. Expand the engine row to select preparation or completed-turn capture and navigate to its SDK Run. Linked SDK, HTTP, server and search stages do not become additional calls; the complete left-side chain remains available. Explicit MCP identity owns both the current span and nested native operations, including a span carrying both native and MCP metadata.

Chain, Timeline and Graph share typed PowerContext operation icons and layer labels. The Run view covers recall, scope binding, context preparation, capture and supported search/build/lock stages when their instrumentation scope and operation/unit identify them. Display-only scope binding, experience search and topic-memory search do not enter business call counts or the atomic-memory search metrics. Capture contributes one business call, independently of recall/search metrics. Original names remain searchable and available in tooltips and raw details.

Run detail counts use unambiguous, successful native evidence along actual same-trace parent IDs. A search count links to its reporting stage. Missing, failed, skipped or ambiguous counts remain unknown; a measured zero remains zero. Capture `source_count` is a reported input-source count, not a count of newly saved memories. Child navigation starts with five operations and supports more/all/collapse. The parent-recall action is shown only for a reported ancestor, not a nearby sibling or completed-turn capture.

SDK scope binding and context preparation details explain their role and expose already reported operation metadata by default. When their own IO is absent, a separate **Related recall reference** section can reuse the nearest typed middleware recall's recorded input and scope ID, with source navigation. Context preparation can also reference that recall's recorded context when it is the sole successful SDK preparation under that recall and no PowerContext ancestor reports failure, cancellation or blocking. Scope binding never borrows the prepared context. Conflicting scope IDs, missing parents, cycles and cross-trace records do not establish a reference; multiple preparations cannot attribute a final recall context to one attempt. Own IO remains authoritative, reference content is explicitly attributed, and raw attributes, copy/export ownership and metric counts remain unchanged. This presentation reuses loaded evidence without additional producer capture, requests or database writes; missing or masked content is not reconstructed.

Reference input and output retain their respective reported truncation flags, with an explicit localized **Content truncated** badge for boolean `true` or string `"true"`. The badge does not change the received value used for display/copy or the operation's status. Missing/false flags do not invent truncation; a parent's flag is not applied to the step's own IO.

The [truncated reference example](assets/powercontext-sdk-reference/after-truncated-prepare.webp) uses synthetic 16 KiB input/output prefixes with their respective true flags. It verifies that both source-level truncation notices remain visible alongside the bounded text preview.

The following comparable browser captures use the same synthetic four-span fixture, Chinese UI, light theme, Chrome 149 and a 1280 × 960 viewport. The baseline is `historical-source-revision-redacted`. They establish frontend behavior, not a new live PowerContext execution: [before preparation](assets/powercontext-sdk-reference/before-prepare.webp), [preparation with attributed context](assets/powercontext-sdk-reference/after-prepare.webp), and [scope binding with attributed scope/input](assets/powercontext-sdk-reference/after-binding.webp). Reproduce the interactions with `tests/e2e/powerContextSdkReference.spec.ts` in `vfe/`.

Opt-in Middleware recall content and actual model system input can display complete supported PowerContext V1 memory records as readable historical reference, with citation family, artifact ID and revision. Current instructions take precedence. The view does not establish that a memory is correct or that the model used it to reason. Unknown protocol versions, malformed/mixed payloads and uncertain truncation fall back to the existing typed renderer. Generic user text cannot claim this projection. Raw mode and copy retain the received SDK envelope, quotes and escaped newlines; attributes and resources remain accessible. Missing or privacy-masked text is not reconstructed.

## Delivery and compatibility

Upgrade the SigNoz data plane with the companion native-memory endpoint before upgrading the platform backend/frontend. An older data plane returns an explicit unsupported-capability error instead of a successful empty native-memory scan. The Langfuse data source itself remains explicitly unsupported for this native scan; Langfuse SDK spans collected into SigNoz are supported.

No database migration, second exporter or MCP endpoint is required for the native scan. Instrumentation scope must survive storage and readback; the companion data plane normalizes the standard stored scope columns instead of requiring fabricated application attributes. The native recall spans remain in the Agent trace, and Memory Observability aggregates the same records. Imported MCP configuration controls metadata/catalog discovery; it is not a subscription to native HTTP telemetry or a service-health probe.

[PowerContext #2517](https://github.com/oceanbase/powercontext/pull/2517) concerns the LangChain/client path. The tag comparison shows v1.5.1 is the first release containing it; it is not a Server-path prerequisite, so do not gate this 1.6.0 Server path on it. Update the stale compatibility note separately. Run the 1.5.0 Server regression with `--expected-version 1.5.0` after the 1.6.0 path is proven; 1.5.x traces omit `powercontext.scope.id`, which the probe accepts only for that baseline.

Complete producer-side phase parentage remains a separate integration contract. With the tested asynchronous LangChain/Langfuse versions, public inline callback configuration and a per-invocation OpenTelemetry scope boundary establish the intended recall → model → capture phase relationship. Cancellation generation cleanup and cancellation metadata additionally used local changes in the owning LangChain/Langfuse dependencies. These are validation prerequisites, not changes or bundled dependencies of this AI Vision PR; do not describe #2517 alone or a stock dependency install as the complete cancellation fix.

## Verification boundaries

Regression coverage includes MCP behavior and direct-span ownership, scope propagation, unsupported providers, canonical layer selection, status precedence, count-only/zero/missing results, skipped searches, and trace links. Display tests also cover metadata classification, explicit MCP/Skill/Decision priority, real-parent navigation, bounded child controls, strict content fallback, exact raw copy, localized search and deep Timeline label width. No dependency or lockfile upgrade is required.

Validation receipts identify the actual tested source, paired data plane, commands and screenshots. Relevant checks include backend native-memory/provider regressions, frontend MCP/memory and locale regressions, changed-file ESLint, typecheck, build, targeted Python Ruff and whitespace checks. Window-wide classification covers native-only, MCP-only, mixed kinds, name collisions and capped recent history. Local source checks remain distinct from hosted CI and deployment qualification.

The live Server acceptance is separate from the synthetic canary and stored-trace replay. It requires a real PowerContext 1.6.0 Server plus the companion data plane, and its two-call assertion is meaningful only on an isolated identity or quiet window.

A successful locally stored official `FakeMessagesListChatModel` trace contains 24 spans, including 19 explicitly identified native PowerContext spans, two business calls (preparation and completed-turn capture), with one reported atomic-memory hit. The query lacks the seeded marker; actual model system input contains the recalled content. The model response is preset, so its text is not inference-quality evidence. Actual local browser checks cover Trace → expand the two major operation records → select the corresponding SDK Run → parent recall/reporting search stage when available, capture source count, raw mode, Chain/Timeline/Graph and selected theme/locale layouts. All 24 stored span records remain exactly equal to the original readback; this UI validation reuses that execution without rewriting or re-ingesting telemetry.

Earlier read-only replay of two actual stored HTTP-backed Agent traces yielded 1/4 invocations from 17/62 spans with unknown search execution. Real SeekDB fixture validation uses uniquely named temporary tables and leaves existing telemetry unchanged. None of these results establishes a production rollout, cross-browser coverage or a released producer cancellation fix.
