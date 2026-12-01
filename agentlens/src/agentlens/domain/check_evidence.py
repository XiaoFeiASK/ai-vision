"""Content-free, optional examples accompanying a frozen TaskStats span."""

from collections import Counter, defaultdict
from typing import Annotated, Literal, cast, get_args

from pydantic import BaseModel, ConfigDict, Field, ValidationError

MAX_CHECK_EXAMPLES = 20
Identifier = Annotated[str, Field(pattern=r"^[A-Za-z0-9._:-]{1,128}$")]
EvidenceItem = Literal[
    "current_request",
    "final_response",
    "executed_artifact",
    "observed_fact_comparison",
    "provided_context",
    "conversation_history",
]
Phase = Literal["pre_evaluate", "applicability", "evaluate"]
SkipCode = Literal[
    "not_applicable",
    "missing_required_evidence",
    "privacy_redacted",
    "budget_exhausted",
    "query_missing_or_blank",
    "intent_not_applicable",
    "intent_unavailable",
    "intent_ambiguous",
    "query_starts_with_http_url",
    "personalization_not_applicable",
    "missing_material",
    "missing_materials",
    "insufficient_material",
    "other",
]
_SKIP_CODES = frozenset(get_args(SkipCode))


def safe_skip_code(reason: str) -> SkipCode:
    reason = reason.partition(":")[0].strip()
    if reason == "query_input_missing_or_blank" or reason.endswith("_query_input_missing_or_blank"):
        return "query_missing_or_blank"
    return cast(SkipCode, reason) if reason in _SKIP_CODES else "other"


def public_skip_reasons(stored: dict) -> dict:
    """Historical pre-evaluate reason keys could contain arbitrary executor text."""
    public = {}
    for uuid, counts in stored.items():
        if not isinstance(counts, dict):
            continue
        safe = public[uuid] = {}
        for reason, count in counts.items():
            if not isinstance(reason, str) or type(count) is not int or count < 0:
                continue
            code = safe_skip_code(reason)
            safe[code] = safe.get(code, 0) + count
    return public


class CheckIdentity(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    trace_id: Identifier
    diagnoser_uuid: Identifier


class SkippedCheck(CheckIdentity):
    phase: Phase
    reason: SkipCode
    evidence: list[EvidenceItem] = Field(max_length=len(get_args(EvidenceItem)))


class EvaluatedCheck(CheckIdentity):
    # Fully judged metrics for this Trace and this quality Diagnoser only.
    good: int = Field(ge=0)
    bad: int = Field(ge=0)


class CheckExamples(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    skipped: list[SkippedCheck] = Field(default_factory=list, max_length=MAX_CHECK_EXAMPLES)
    evaluated: list[EvaluatedCheck] = Field(default_factory=list, max_length=MAX_CHECK_EXAMPLES)

    def has_pair(self, trace_id: str, diagnoser_uuid: str) -> bool:
        return any(
            entry.trace_id == trace_id and entry.diagnoser_uuid == diagnoser_uuid
            for group in (self.skipped, self.evaluated)
            for entry in group
        )


class WindowSkippedCheck(SkippedCheck):
    trace_id: Identifier | None = None


class WindowChecks(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    skipped: list[WindowSkippedCheck] = Field(default_factory=list, max_length=MAX_CHECK_EXAMPLES)
    evaluated: list[EvaluatedCheck] = Field(default_factory=list, max_length=MAX_CHECK_EXAMPLES)

    @classmethod
    def from_examples(cls, examples: CheckExamples, visible: set[str]):
        return cls(
            skipped=[
                WindowSkippedCheck(
                    **{
                        **item.model_dump(),
                        "trace_id": item.trace_id if item.trace_id in visible else None,
                    }
                )
                for item in examples.skipped
            ],
            evaluated=[item for item in examples.evaluated if item.trace_id in visible],
        )

    def anonymous(self):
        return WindowChecks(
            skipped=[item.model_copy(update={"trace_id": None}) for item in self.skipped]
        )


def read_check_examples(
    raw: object, stats: dict, *, window: bool = False
) -> CheckExamples | WindowChecks | None:
    """Discard unsupported examples independently of the canonical scoring facts."""
    from agentlens.domain.task_stats import task_target_count

    if raw is None or stats.get("schema_version") != 3 or not stats.get("skip_reasons"):
        return None
    try:
        examples = (WindowChecks if window else CheckExamples).model_validate(raw)
    except ValidationError:
        return None
    definitions = stats["diagnoser_definitions"]
    reasons = public_skip_reasons(stats["skip_reasons"])

    metrics = stats["diagnosers"]
    seen = set()
    skipped_counts = Counter()
    evaluated = defaultdict(list)
    for check in examples.skipped:
        pair = (check.trace_id, check.diagnoser_uuid)
        counts = reasons.get(check.diagnoser_uuid, {})
        if (
            pair in seen
            or not counts.get(check.reason)
            or len(set(check.evidence)) != len(check.evidence)
        ):
            return None
        skipped_counts[check.diagnoser_uuid] += 1
        counts[check.reason] -= 1
        if check.trace_id is not None:
            seen.add(pair)
    for judged in examples.evaluated:
        definition = definitions.get(judged.diagnoser_uuid)
        pair = (judged.trace_id, judged.diagnoser_uuid)
        if (
            pair in seen
            or not definition
            or definition["score_role"] != "quality"
            or judged.good + judged.bad != len(definition["metrics"])
        ):
            return None
        evaluated[judged.diagnoser_uuid].append(judged)
        seen.add(pair)
    if len({trace_id for trace_id, _ in seen}) > task_target_count(stats):
        return None
    for uuid in skipped_counts.keys() | evaluated.keys():
        counters = [metrics.get(uuid, {}).get(m["name"], {}) for m in definitions[uuid]["metrics"]]
        samples = evaluated.get(uuid, [])
        if any(
            c.get("skipped", 0) < skipped_counts[uuid]
            or c.get("good", 0) + c.get("bad", 0) < len(samples)
            for c in counters
        ):
            return None
        # A sample has at most one verdict per metric. Even a subset of the
        # examples cannot consume more good/bad verdicts than those metrics hold.
        for verdict in ("good", "bad"):
            used = 0
            for size, amount in enumerate(
                sorted((getattr(sample, verdict) for sample in samples), reverse=True), start=1
            ):
                used += amount
                if used > sum(min(size, c[verdict]) for c in counters):
                    return None
    return examples
