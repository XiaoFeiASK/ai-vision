"""Read explicit tool outcomes from native span status and result metadata."""

import json
import math
import re


_CODEX_EXIT_HEADER = re.compile(
    r"\AChunk ID: [A-Za-z0-9_-]+\r?\n"
    r"Wall time: [0-9]+(?:\.[0-9]+)?[ \t]+(?:seconds?|s)\r?\n"
    r"Process exited with code (-?[0-9]{1,20})(?:\r?\n|\Z)"
)
_CODEX_COMPACT_EXIT_HEADER = re.compile(
    r"\AExit code: (-?[0-9]{1,20})\r?\nOutput:(?:\r?\n|\Z)"
)


def _reject_json_constant(value: str):
    # Match JSON.parse: NaN/Infinity tokens are not valid JSON evidence.
    raise ValueError(f"Invalid JSON constant: {value}")


def _relay_tool_message_data(output: dict) -> dict:
    if output.get("__nv_pydantic__") == "langchain_core.messages.tool.ToolMessage":
        data = output.get("data")
    elif (
        output.get("lc") == 1
        and output.get("type") == "constructor"
        and output.get("id") == ["langchain_core", "messages", "ToolMessage"]
    ):
        data = output.get("kwargs")
    else:
        return {}
    return data if isinstance(data, dict) else {}


def _structured_tool_outcome(output: dict, require_exit_for_success: bool) -> str:
    exit_code = output.get("exit_code")
    try:
        finite_exit = (
            not isinstance(exit_code, bool)
            and isinstance(exit_code, (int, float))
            and math.isfinite(exit_code)
        )
    except OverflowError:
        finite_exit = False
    error = output.get("error")
    if (
        (isinstance(error, str) and error)
        or isinstance(error, dict)
        or output.get("is_error") is True
        or output.get("isError") is True
        or output.get("status") in ("failed", "error")
        or (finite_exit and exit_code != 0)
    ):
        return "error"
    if (finite_exit and exit_code == 0) or (
        not require_exit_for_success and output.get("status") in ("completed", "success")
    ):
        return "ok"
    return "unknown"


def _decode_result(output: object) -> object:
    for _ in range(2):
        if not isinstance(output, str):
            break
        try:
            output = json.loads(output, parse_constant=_reject_json_constant)
        except ValueError:
            break
    return output


def codex_shell_text(output: object) -> str | None:
    output = _decode_result(output)
    if isinstance(output, list) and len(output) == 1:
        block = output[0]
        if isinstance(block, dict) and block.get("type") == "input_text":
            output = block.get("text")
    return output if isinstance(output, str) else None


def _sdk_tool_message_outcomes(attributes: dict, require_exit_for_success: bool) -> list[str]:
    outcomes = []
    for key in ("langfuse.observation.output", "output.value"):
        raw = _decode_result(attributes.get(key))
        if not isinstance(raw, dict):
            continue
        data = _relay_tool_message_data(raw)
        legacy = raw.get("data")
        if not data and raw.get("type") == "tool" and isinstance(legacy, dict) and "content" in legacy:
            data = legacy
        outcomes.append(_structured_tool_outcome(data, require_exit_for_success))
    return outcomes


def tool_span_outcome(
    span: dict, *, codex_shell: bool = False, require_exit_for_success: bool = False
) -> str:
    """Return the outcome asserted by the span, including a known shell header."""
    attributes = span.get("attributes") or {}
    status = span.get("status") if isinstance(span.get("status"), dict) else {}
    code = str(status.get("code", "")).upper()
    if (
        code in {"2", "ERROR", "STATUS_CODE_ERROR"}
        or attributes.get("langfuse.observation.level") == "ERROR"
    ):
        return "error"
    output = attributes.get("gen_ai.tool.call.result")
    if output is None:
        output = attributes.get("langfuse.observation.output")
    if output is None:
        output = attributes.get("output.value")
    if output is None:
        output = attributes.get("agentic.skill.output")
    result = _decode_result(output)
    outcomes = _sdk_tool_message_outcomes(attributes, require_exit_for_success)
    reported_exit = attributes.get("code.tool.exit_code")
    if (
        type(reported_exit) is int
        or (isinstance(reported_exit, float) and reported_exit.is_integer())
        or (isinstance(reported_exit, str) and re.fullmatch(r"-?[0-9]{1,20}", reported_exit))
    ):
        outcomes.append("error" if int(reported_exit) else "ok")
    if isinstance(result, dict):
        outcomes.append(_structured_tool_outcome(result, require_exit_for_success))
        outcomes.append(_structured_tool_outcome(_relay_tool_message_data(result), require_exit_for_success))
    text = codex_shell_text(output) if codex_shell and not isinstance(result, dict) else None
    if text is not None:
        # Only inspect the transport prefix. Command stdout can contain either
        # header string without expressing this shell tool's exit code.
        match = _CODEX_EXIT_HEADER.match(text) or _CODEX_COMPACT_EXIT_HEADER.match(text)
        if match:
            outcomes.append("error" if int(match[1]) else "ok")
    if "error" in outcomes:
        return "error"
    if "ok" in outcomes:
        return "ok"
    if not require_exit_for_success and code in {"1", "OK", "STATUS_CODE_OK"}:
        return "ok"
    return "unknown"
