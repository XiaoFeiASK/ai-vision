# Selected-Trace diagnosis service contract

`GET runs/options` lists safe saved Diagnoser choices. `POST runs` accepts exactly `request_id`,
`trace_ids` and one `diagnoser_uuid`; its source is the current authorized Agent. The saved definition
owns its model/rule configuration, including configured Specialist policy. No inline model, Prompt,
spec or policy override is accepted. The existing diagnoser page owns configuration.

The schema-2 plan stores only the saved UUID/digest, public model identity and trusted datasource
scope/selection in the provisioning receipt. Complete saved policy is resolved and frozen only inside
AgentLens. Unaccepted definition drift returns a conflict. Accepted replay verifies the durable owned
receipt and returns its original Task without requiring the current definition or model to stay usable.
The new `bounded_diagnosis_v1` policy runs one saved check on 1–10 Traces with a 30/3 Judge request
budget and AVAILABLE same-Space models. Its Task context has `can_retest=false` with no denial message;
running again uses a new request and freezes the current saved configuration.

The internal receipt table and managed-resource marker retain their existing names. Old `/quick-runs`
routes and their input/model/retest behavior remain compatibility contracts as described below.

`diagnosis_quick_input` accepts only a fixed Trace selection, request UUID and catalog keys/scene/model reference.
Retest accepts only `request_id`, `trace_ids`, `before_task_uuid`; current UI defaults cannot override frozen checks.
Unknown browser fields are rejected. All current user/Space/member/Agent/binding, datasource, Trace/model and before
Task checks happen before receipt or remote resource writes. Normal and Pending can check existing authorized data;
Disabled/deleted/foreign bindings cannot. No onboarding ensure, provider probe or status promotion occurs.

`DiagnosisQuickRunRequest` uniquely retains `(space,user,request_id)`, normalized input hash, frozen plan, owned UUIDs
and a short provisioning lease/epoch. It is not a Task status table. Retry reuses owned UUIDs and revalidates current
access; changed input returns 409. The upstream Job keeps a durable Task receipt even after Task retention.

All quick result routes require receipt owner plus current `diagnosis.execute` before cache. Feedback also requires
`diagnosis.manage` and forces `reviewed_by` to the caller. General personal Job/Dataset CRUD remains disabled.
Record labels/category use the Record's Task snapshot; no current catalog fallback is presented as historical fact.

Public endpoints are `GET quick-runs/options` and `POST quick-runs`, under the existing Space diagnosis prefix.
Accepted has `state=accepted` and all three UUIDs. Unknown/in-progress provisioning has `state=provisioning`, request_id
and retry_after_seconds=2; retry the same body/key. Task `quick_run` adds current capabilities and fixed selections.
Comparison distinguishes rejudgment/new_traces/mixed, overlap counts, checking versus sampling conditions, and makes
no repair claim. Budget summary is forwarded from AgentLens unchanged; unknown usage stays null.

Database tests require `AIVISION_QUICK_TEST_DB_BACKEND=oceanbase|seekdb` and a controller-owned isolated Django
connection. Never run them against default settings or substitute SQLite/MySQL. Pure tests use a dummy backend and
cannot connect to a database. Source code does not start services or provision test databases.

## Trace diagnosis history

`GET /api/v1/spaces/{space}/diagnose/runs/trace-history` takes the exact
`agent_uuid` and `trace_id`, an optional `limit` (1–20, default 5), and a
`before` cursor returned as `next_cursor` by the preceding page. Each page
requires current READ and EXECUTE access, an active owned observation binding,
and accepted, undeleted receipts owned by the caller in that Space and Agent instance.
Both legacy quick selections and saved-check selections are eligible.

The cursor follows the persisted AgentLens Task schedule, newest first, with the receipt
primary key breaking ties. It is bound to the owner, Space, Agent and exact
case-sensitive trace ID. Once indexed, each page reads at most one extra membership and
makes one batched AgentLens request for its receipts. Missing or expired Tasks
and receipts whose frozen identity cannot be verified produce no entry. A short
or empty page can therefore still have a continuation. An upstream failure
returns an error so the caller can retry.

Each item contains `scheduled_at`, `job_uuid`, `task_uuid`, Task `status`, and
a `checks` list. A check has a frozen name when available, the Diagnoser UUID,
a trace outcome and a nullable Record UUID. The accepted source Space and
observation subject must match the authorized binding, and the worker's frozen
table, runtime and source predicates must match the accepted plan.
A Record supplies a verdict and link only when the standard detail GET resolves
a unique latest version for the exact check, Task attempt and trace.
The promoted identity and verdict must agree with the readable canonical body.
Each explicit recorded Space must match. A legacy Record
with no Space requires exact Job, Task, attempt, trace and check identities.
Opening a Record from trace history fetches its current detail again, including
on browser forward navigation and reload. A Task retry can replace the verdict
and body under the same Record UUID.
A completed single-trace check with recorded skip counters yields `skipped`,
including when a separate source projection was incomplete. For multiple
traces, only complete coverage proving every selection skipped yields
`skipped`. A mixed batch without a matching Record yields `unknown`.

Docker and native deployments run the standard Django migrations and serve.
Migration 0042 gives each receipt a nullable index completion time and adds a
pending-receipt index. Earlier writers can continue inserting receipts or
accepting previously prepared receipts during rollout. The first authorized
history read repairs up to 100 pending, accepted receipts for its owner, Space
and Agent, including selections with no membership rows. It fetches the actual
Task schedules from AgentLens before locking the receipts. Exact memberships
and completion markers commit together. A successful lookup that omits a Task
confirms expiration and completes that receipt without a history entry.

Small scopes return complete history in the same request. When more work
remains, the API returns retryable HTTP 503 with `QUICK_HISTORY_INDEXING`.
The open history dialog shows progress and requests the same page again after
two seconds. An unavailable AgentLens leaves the batch pending; the dialog
shows a load error and retries HTTP 503 after fifteen seconds. Closing the
dialog stops polling. Any later authorized read resumes outstanding work,
including receipts accepted since an earlier pass. New writers index runs in
the acceptance transaction when AgentLens supplies the schedule. Operators
can optionally drain all scopes with `python manage.py backfill_diagnosis_run_schedules`.
