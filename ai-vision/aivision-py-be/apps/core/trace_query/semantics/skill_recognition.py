"""Skill span recognition shared by the labs scanner and trace projection.

The recognition rules mirror the frontend resolver in
vfe/src/labs/skill/skillDisplay.ts: native plugin reports are authoritative
and tool spans are shape-derived from SKILL.md read payloads (reader-gated).
Kept free of Django imports so the trace projection can use it on hot paths.
"""

import json
import re
from typing import Literal

from .tool_outcome import codex_shell_text, tool_span_outcome

# Span attribute variants written by the plugins, in probe order. Mirrors
# ARGUMENT_KEYS in the frontend resolver.
ARGUMENT_KEYS = (
    "agentic.tool.call.arguments",
    "gen_ai.tool.call.arguments",
    "gen_ai.tool.call.input",
)
# Codex keeps its bundled skills below an intermediate .system/ directory,
# which the collector strips before naming the skill.
SKILL_MD_PATH = re.compile(r"(?:^|/)skills/(?:\.system/)?([A-Za-z0-9._-]+)/SKILL\.md\Z")
# Reader-gate allowlists, mirroring the collector side (skill.rs
# READER_PROGRAMS / WRAPPER_PROGRAMS). A SKILL.md mention only counts as a
# read when some pipeline segment's first program is a reader.
SKILL_READER_PROGRAMS = frozenset(
    {
        "cat",
        "head",
        "tail",
        "sed",
        "awk",
        "grep",
        "rg",
        "less",
        "more",
        "bat",
        "read_file",
        "readfile",
    }
)
SKILL_WRAPPER_PROGRAMS = frozenset({"sh", "bash", "zsh", "dash", "ksh"})
SKILL_PATH_READER_TOOLS = frozenset({"read", "read_file", "readfile"})
# Native invocations the plugin inferred from command text: their arguments
# JSON carries only {skill, invocation, source, byte_range} — no command
# text — so the platform cannot re-judge them. The same event re-enters
# through the gated shape branch on the exec TOOL span instead.
SKILL_FALLBACK_SOURCES = frozenset({"command_path_fallback"})
# Tool names that maintain a SKILL.md rather than use the skill: a write
# shape never derives usage even when the path matches.
SKILL_WRITER_TOOL_NAMES = frozenset(
    {
        "write",
        "write_file",
        "writefile",
        "edit",
        "edit_file",
        "apply_patch",
        "multi_edit",
        "create_file",
        "notebook_edit",
        "str_replace",
    }
)
# Some serializers escape the slash itself (\/skills\/x\/SKILL.md).
ESCAPED_SLASH = re.compile(r"\\/")


def _attribute_text(attributes: dict, key: str) -> str | None:
    value = attributes.get(key)
    if isinstance(value, str) and value.strip():
        return value.strip()
    return None


def _split_unquoted_operators(text: str) -> list[tuple[str, bool, str]]:
    """Split on ``; | &`` and newlines outside quotes, so a reader named
    inside an ``echo "..."`` string cannot pass the gate."""
    segments: list[tuple[str, bool, str]] = []
    start = 0
    conditional = False
    quote: str | None = None
    escaped = False
    skip_until = 0
    for index, ch in enumerate(text):
        if index < skip_until:
            continue
        if escaped:
            escaped = False
            continue
        if quote is not None:
            if ch == "\\" and quote == '"':
                escaped = True
            elif ch == quote:
                quote = None
            continue
        if ch == "\\":
            escaped = True
            continue
        if ch in "\"'":
            quote = ch
            continue
        if ch == "#" and (index == start or text[index - 1].isspace()):
            segment = text[start:index]
            newline = text.find("\n", index)
            segments.append((segment, conditional, "" if newline == -1 else "\n"))
            if newline == -1:
                return segments
            skip_until = start = newline + 1
            if segment.strip():
                conditional = False
        elif ch in ";|&\n":
            segment = text[start:index]
            short_circuit = ch in "|&" and text[index + 1:index + 2] == ch
            segments.append((segment, conditional, ch * 2 if short_circuit else ch))
            skip_until = start = index + (2 if short_circuit else 1)
            if short_circuit or segment.strip() or ch != "\n":
                conditional = short_circuit or (ch == "|" and conditional)
    segments.append((text[start:], conditional, ""))
    return segments


def _shell_tokens(segment: str, *, split_redirects: bool = False, require_complete: bool = False) -> list[str]:
    """Whitespace tokens that respect quoting, so ``"cat a; b"`` stays one."""
    tokens: list[str] = []
    start: int | None = None
    quote: str | None = None
    escaped = False
    skip_until = 0
    for index, ch in enumerate(segment):
        if index < skip_until:
            continue
        if escaped:
            escaped = False
            continue
        if quote is not None:
            if ch == "\\" and quote == '"':
                escaped = True
            elif ch == quote:
                quote = None
            continue
        if ch == "\\":
            escaped = True
            if start is None:
                start = index
            continue
        if ch in "\"'":
            quote = ch
            if start is None:
                start = index
            continue
        if split_redirects and ch in "<>":
            if start is not None and not segment[start:index].isdigit():
                tokens.append(segment[start:index])
            tokens.append(ch)
            skip_until = index + 1
            while segment[skip_until:skip_until + 1] == ch:
                skip_until += 1
            start = None
            continue
        if ch.isspace():
            if start is not None:
                tokens.append(segment[start:index])
                start = None
            continue
        if start is None:
            start = index
    if require_complete and (quote is not None or escaped):
        return []
    if start is not None:
        tokens.append(segment[start:])
    return tokens


def _unquote(token: str) -> str:
    trimmed = token.strip()
    if len(trimmed) >= 2 and trimmed[0] == trimmed[-1] and trimmed[0] in "\"'":
        return trimmed[1:-1]
    return trimmed


def _edits_in_place(tokens: list[str]) -> bool:
    """True for ``sed -i`` / ``sed --in-place`` / ``sed -i.bak`` shapes."""
    for token in tokens[1:]:
        bare = _unquote(token)
        if not bare.startswith("-"):
            continue
        if bare.startswith("--in-place") or (
            not bare.startswith("--") and bare[1:2] == "i"
        ):
            return True
    return False


def _argv_skill_read(argv: list[str], depth: int) -> tuple[str, bool] | None:
    if not argv or depth >= 3:
        return None
    executable, *operands = argv
    program = executable.rsplit("/", 1)[-1]
    if program in SKILL_READER_PROGRAMS:
        if program == "sed" and _edits_in_place(argv):
            return None
        needs_expression = program in {"sed", "awk", "grep", "rg"}
        expression = not needs_expression
        options = True
        index = 0
        while index < len(operands):
            operand = operands[index]
            if options and operand == "--":
                options = False
            elif options and operand.startswith("-") and operand != "-":
                if operand in {"--help", "--version"}:
                    return None
                if needs_expression and re.match(r"^(?:-[ef]|--(?:regexp|expression|file))(?:=|$)", operand):
                    expression = True
                    if "=" not in operand:
                        index += 1
                elif needs_expression and re.match(r"^-[ef].+", operand):
                    expression = True
                elif (
                    program in {"head", "tail"} and operand in _HEAD_TAIL_OPTIONS
                    or program in {"grep", "rg"} and operand in _SEARCH_OPTIONS
                    or program == "awk" and operand in {"-v", "-F"}
                ):
                    index += 1
            elif not expression:
                expression = True
            elif name := _skill_path_name(operand):
                return name, False
            index += 1
        return None
    if program not in SKILL_WRAPPER_PROGRAMS:
        return None
    for position, token in enumerate(operands[:-1]):
        if token in {"-c", "-lc"}:
            return _shell_skill_read(operands[position + 1], depth + 1)
    return None


def _shell_skill_read(text: str, depth: int = 0) -> tuple[str, bool] | None:
    possible = None
    for segment, conditional, _operator in _split_unquoted_operators(text):
        tokens = _shell_tokens(segment, split_redirects=True)
        argv = []
        writes_entry = False
        index = 0
        while index < len(tokens):
            token = tokens[index]
            if token in {"<", ">"}:
                if token == ">" and index + 1 < len(tokens) and _skill_path_name(_unquote(tokens[index + 1])):
                    writes_entry = True
                index += 2
            else:
                argv.append(_unquote(token))
                index += 1
        if not writes_entry and (entry := _argv_skill_read(argv, depth)):
            if not conditional and not entry[1]:
                return entry
            possible = possible or (entry[0], True)
    return possible


def _is_fallback_invocation(attributes: dict) -> bool:
    """Check the producer's source marker, then legacy arguments."""
    source = _attribute_text(attributes, "agentic.skill.invocation.source")
    if source is not None:
        return source in SKILL_FALLBACK_SOURCES
    for key in ARGUMENT_KEYS:
        value = attributes.get(key)
        if not isinstance(value, str) or not value.strip():
            continue
        try:
            parsed = json.loads(value)
        except ValueError:
            continue
        if (
            isinstance(parsed, dict)
            and isinstance(parsed.get("source"), str)
            and parsed["source"] in SKILL_FALLBACK_SOURCES
        ):
            return True
    return False


def _skill_span_info(span: dict) -> tuple[str, bool] | None:
    """(name, derived) for a skill call span; None otherwise.

    Native attributes are authoritative; the shape branch reads only this
    span's own arguments, never its result, and is gated to tool spans so
    middleware narration never matches. Physical spans attributed to a loaded
    Skill carry ``gen_ai.skill.name`` with a builtin tool type and never enter
    the native branches: they are related files, not Skill calls.
    """
    attributes = span.get("attributes") if isinstance(span, dict) else None
    if not isinstance(attributes, dict):
        return None

    tool_type = _attribute_text(attributes, "agentic.tool.type")
    if tool_type and tool_type.lower() == "skill":
        if _is_fallback_invocation(attributes):
            return None
        name = _reported_skill_name(attributes)
        derived = str(attributes.get("agentic.tool.derived", "")).strip().lower() in {
            "true",
            "1",
        }
        return name, derived

    stored_name = _attribute_text(attributes, "agentic.skill.name")
    if stored_name:
        if _is_fallback_invocation(attributes):
            return None
        return stored_name, False

    if _is_skill_tool_span(attributes):
        tool_name = (
            _attribute_text(attributes, "gen_ai.tool.call.name")
            or _attribute_text(attributes, "agentic.tool.raw_name")
            or _attribute_text(attributes, "agentic.tool.name")
            or _attribute_text(attributes, "gen_ai.tool.name")
            or ""
        ).lower()
        if tool_name not in SKILL_WRITER_TOOL_NAMES and _raw_tool_name(attributes) not in SKILL_WRITER_TOOL_NAMES:
            entry = _inferred_skill_read(attributes)
            if entry:
                return entry[0], True

    return None


def _reported_skill_name(attributes: object) -> str | None:
    if not isinstance(attributes, dict):
        return None
    tool_type = _attribute_text(attributes, "agentic.tool.type")
    if tool_type and tool_type.lower() == "skill":
        return (
            _attribute_text(attributes, "agentic.tool.name")
            or _attribute_text(attributes, "gen_ai.skill.name")
            or _attribute_text(attributes, "agentic.skill.name")
        )
    return _attribute_text(attributes, "agentic.skill.name")


def _native_skill_name(attributes: object) -> str | None:
    """Exclude synthetic command-path reports whose source tool carries the evidence."""
    name = _reported_skill_name(attributes)
    return name if name is not None and not _is_fallback_invocation(attributes) else None


def _raw_tool_name(attributes: dict) -> str:
    return (
        _attribute_text(attributes, "agentic.tool.raw_name")
        or _attribute_text(attributes, "gen_ai.tool.call.name")
        or _attribute_text(attributes, "gen_ai.tool.name")
        or ""
    ).lower()


def _is_skill_tool_span(attributes: dict) -> bool:
    kind = _attribute_text(attributes, "gen_ai.span.kind")
    if kind:
        return kind.upper() == "TOOL"
    return (_attribute_text(attributes, "gen_ai.operation.name") or "").lower() == "execute_tool"


def _is_codex_shell(span: dict, attributes: dict, agent_product: str) -> bool:
    name = _raw_tool_name(attributes)
    if name == "exec_command":
        return True
    if name == "exec":
        return True
    if name not in {"bash", "shell_command"}:
        return False
    resource = span.get("resource")
    resource = resource.get("attributes", resource) if isinstance(resource, dict) else None
    sources = (attributes, resource, span.get("resource_attributes"))
    identities = [span.get("agent_product"), agent_product]
    for key in ("aivision.agent.product", "ant.agent.product", "ant.agent.type", "agentic.runtime.name"):
        identities.extend(source.get(key) for source in sources if isinstance(source, dict))
        identities.append(span.get(f"resource.attributes.{key}"))
    return any(isinstance(value, str) and value.strip().lower() == "codex" for value in identities)


# head/tail option forms: -n N / -c N / --lines N / --bytes N split, and
# -20 / -n20 / -c20 / --lines=20 / --bytes=20 attached to the count.
_HEAD_TAIL_OPTIONS = frozenset({"-n", "-c", "--lines", "--bytes"})
_SEARCH_OPTIONS = frozenset({"-A", "-B", "-C", "-m", "-g", "--glob", "--include", "--exclude", "--exclude-dir"})
_ATTACHED_COUNT = re.compile(r"-(?:n|c)?([+-]?[0-9]+)|--(?:lines|bytes)=([0-9]+)")
_ZERO_COUNT = re.compile(r"[+-]?0+")
_STATIC_EXEC_STRING = r'"(?:[^"\\\r\n]|\\.)*"'
_STATIC_EXEC_COMMAND_KEY = r'(?:cmd|command|"cmd"|"command")'
_STATIC_EXEC_OTHER_FIELD = (
    rf'(?!{_STATIC_EXEC_COMMAND_KEY}\s*:)(?:[A-Za-z_$][A-Za-z0-9_$]*|"[A-Za-z_$][A-Za-z0-9_$]*")'
    rf'\s*:\s*(?:{_STATIC_EXEC_STRING}|[0-9]+|true|false)'
)
_STATIC_EXEC_CALL = (
    r'tools\.exec_command\s*\(\s*\{\s*'
    rf'(?:{_STATIC_EXEC_OTHER_FIELD}\s*,\s*)*{_STATIC_EXEC_COMMAND_KEY}\s*:\s*(?P<command>{_STATIC_EXEC_STRING})'
    rf'(?:\s*,\s*{_STATIC_EXEC_OTHER_FIELD})*\s*,?\s*\}}\s*\)'
)
_STATIC_EXEC = re.compile(
    rf'(?:(?:const|let)\s+([\w$]+)\s*=\s*)?(?:await\s+)?{_STATIC_EXEC_CALL}\s*;?\s*'
    r'(?:text\(\1\.output\)\s*;?)?'
)
_INLINE_STATIC_EXEC = re.compile(
    rf'text\s*\(\s*\(\s*await\s+{_STATIC_EXEC_CALL}\s*\)\s*\.output\s*\)\s*;?'
)
_DESTRUCTURED_STATIC_EXEC = re.compile(
    rf'(?:const|let)\s+\{{\s*output\s*\}}\s*=\s*await\s+{_STATIC_EXEC_CALL}'
    r'\s*[;\r\n\u2028\u2029]\s*text\s*\(\s*output\s*\)\s*;?'
)
_MAIN_STATIC_EXEC = re.compile(
    rf'async\s+function\s+main\s*\(\s*\)\s*\{{\s*return[^\S\r\n\u2028\u2029]+'
    rf'await\s+{_STATIC_EXEC_CALL}\s*;?\s*\}}'
)
_LEADING_EXEC_COMMENTS = re.compile(r'\A(?:(?://[^\r\n\u2028\u2029]*|/\*(?:[^*]|\*(?!/))*\*/)\s*)*')
_LITERAL_SHELL_WORD = re.compile(r'''(?:[A-Za-z0-9_./-]+|'[^']*'|"[^"\\$`]*")''')


def _reader_operands(program: str, paths: list[str]) -> list[str] | None:
    """File operands of a recognized single-file reader form; None otherwise."""
    if program in {"head", "tail"}:
        if len(paths) >= 3 and paths[0] in _HEAD_TAIL_OPTIONS:
            if not re.fullmatch(r"[+-]?[0-9]+", paths[1]) or _ZERO_COUNT.fullmatch(paths[1]):
                return None
            paths = paths[2:]
        elif len(paths) > 1 and (attached := _ATTACHED_COUNT.fullmatch(paths[0])):
            if _ZERO_COUNT.fullmatch(attached[1] or attached[2]):
                return None
            paths = paths[1:]
        elif len(paths) > 1 and not (len(paths) == 2 and paths[0] == "--"):
            return None
    elif program == "sed":
        if len(paths) < 3 or paths[0] != "-n" or not re.fullmatch(r"[0-9,$]*p", paths[1]):
            return None
        paths = paths[2:]
        if any(path.startswith("-") and path != "--" for path in paths):
            return None
    elif program == "cat":
        options = paths[:paths.index("--")] if "--" in paths else paths
        if any(
            operand.startswith("-") and operand != "-" and not re.fullmatch(
                r"-[AbEnstTuv]+|--(?:show-all|number-nonblank|show-ends|number|squeeze-blank|show-tabs|show-nonprinting)",
                operand,
            ) for operand in options
        ):
            return None
    else:
        return None
    option_end = paths.index("--") if "--" in paths else len(paths)
    return [
        path
        for index, path in enumerate(paths)
        if index > option_end or path == "-" or not path.startswith("-")
    ]


def _argument_values(attributes: dict) -> list[object]:
    """Decoded argument payloads: an envelope object, argv, or raw text."""
    values: list[object] = []
    for key in ARGUMENT_KEYS:
        value = attributes.get(key)
        if not isinstance(value, str) or not value.strip():
            continue
        for _ in range(2):
            try:
                value = json.loads(value)
            except ValueError:
                break
            if not isinstance(value, str):
                break
        values.append(value)
    return values


def _shell_command(value: object, attributes: dict) -> object:
    """The shell command text an argument payload carries, if any."""
    if isinstance(value, dict):
        return value.get("command") or value.get("cmd")
    if isinstance(value, str) and _raw_tool_name(attributes) == "exec":
        source = _LEADING_EXEC_COMMENTS.sub("", value.strip(), count=1)
        match = (
            _STATIC_EXEC.fullmatch(source)
            or _INLINE_STATIC_EXEC.fullmatch(source)
            or _DESTRUCTURED_STATIC_EXEC.fullmatch(source)
            or _MAIN_STATIC_EXEC.fullmatch(source)
        )
        if match is not None:
            try:
                return json.loads(match["command"])
            except ValueError:
                pass
        return None
    return value


def _carries_shell_command(attributes: dict) -> bool:
    """True when the span's arguments are a shell command rather than a
    reader tool's path; a native Skill call never carries one."""
    for value in _argument_values(attributes):
        command = _shell_command(value, attributes)
        if isinstance(command, list):
            return True
        if isinstance(command, dict):
            continue
        if isinstance(command, str):
            if _raw_tool_name(attributes) == "exec" or command != value:
                return True
            tokens = _shell_tokens(command.strip())
            if tokens and tokens[0].rsplit("/", 1)[-1] in (
                SKILL_READER_PROGRAMS | SKILL_WRAPPER_PROGRAMS
            ):
                return True
    return False


def _skill_path_name(text: object) -> str | None:
    match = SKILL_MD_PATH.search(ESCAPED_SLASH.sub("/", text)) if isinstance(text, str) else None
    return match[1] if match else None


def _file_path_argument(value: object) -> str | None:
    if isinstance(value, dict):
        for key in ("path", "file_path", "filePath"):
            path = value.get(key)
            if isinstance(path, str) and path:
                return path
    return None


def _path_reader_name(value: object, attributes: dict) -> str | None:
    tool = _raw_tool_name(attributes) or (
        _attribute_text(attributes, "agentic.tool.name") or ""
    ).lower()
    return _skill_path_name(_file_path_argument(value)) if tool in SKILL_PATH_READER_TOOLS else None


def _inferred_skill_read(attributes: dict) -> tuple[str, bool] | None:
    if isinstance(attributes.get("agentic.skill.file.action"), str):
        return None
    possible = None
    for value in _argument_values(attributes):
        command = _shell_command(value, attributes)
        if isinstance(command, str):
            entry = _shell_skill_read(command)
        elif isinstance(command, list) and all(isinstance(token, str) for token in command):
            entry = _argv_skill_read(command, 0)
        else:
            name = _path_reader_name(value, attributes)
            entry = (name, False) if name else None
        if entry and not entry[1]:
            return entry
        possible = possible or entry
    return possible


def _is_single_read_shell_wrapper(argv: list[str]) -> bool:
    return (
        len(argv) == 3
        and argv[0].rsplit("/", 1)[-1] in SKILL_WRAPPER_PROGRAMS
        and argv[1] in {"-c", "-lc"}
    )


_ReadAttribution = Literal["both", "success-only", "unattributed"]


def _read_setup_attribution(segment: str, operator: str) -> _ReadAttribution:
    tokens = _shell_tokens(segment, require_complete=True)
    if tokens == ["set", "-e"] and operator in {"&&", ";", "\n"}:
        return "both"
    literal_cd = (
        len(tokens) == 2
        and tokens[0] == "cd"
        and bool(_LITERAL_SHELL_WORD.fullmatch(tokens[1]))
    )
    if operator == "&&" and (literal_cd or tokens in (["true"], [":"])):
        return "success-only"
    return "unattributed"


def _single_read_argv(
    argv: list[str], *, allow_shell_wrapper: bool = True
) -> tuple[str, _ReadAttribution] | None:
    if allow_shell_wrapper and _is_single_read_shell_wrapper(argv):
        return _single_read_command(argv[2], allow_shell_wrapper=False)
    if not argv:
        return None
    program, *paths = argv
    operands = _reader_operands(program.rsplit("/", 1)[-1], paths)
    if operands and len(operands) == 1 and (name := _skill_path_name(operands[0])):
        return name, "both"
    return None


def _single_read_command(
    command: str, *, allow_shell_wrapper: bool = True
) -> tuple[str, _ReadAttribution] | None:
    segments = [
        (segment, operator)
        for segment, _conditional, operator in _split_unquoted_operators(command.strip())
        if segment.strip() or operator not in {"\n", ""}
    ]
    if not segments:
        return None
    reader, operator = segments.pop()
    if not reader.strip() or operator not in {"", ";", "\n"}:
        return None
    attribution = "both"
    for segment, operator in segments:
        setup = _read_setup_attribution(segment, operator)
        if setup == "unattributed":
            return None
        if setup == "success-only":
            attribution = setup
    reader = re.sub(r"\s+2>[ \t]*/dev/null\s*\Z", "", reader)
    tokens = _shell_tokens(reader, require_complete=True)
    argv = [_unquote(token) for token in tokens]
    if _is_single_read_shell_wrapper(argv):
        if not all(_LITERAL_SHELL_WORD.fullmatch(token) for token in tokens):
            return None
    elif re.search(r"[;|&<>\r\n`]|\$\(", reader):
        return None
    read = _single_read_argv(argv, allow_shell_wrapper=allow_shell_wrapper)
    if read is None:
        return None
    return (read[0], "success-only") if attribution == "success-only" else read


def _read_outcome_attribution(attributes: dict, name: str) -> _ReadAttribution:
    """Which aggregate outcomes can be attributed to this entry reader."""
    attribution = "unattributed"
    for value in _argument_values(attributes):
        command = _shell_command(value, attributes)
        if isinstance(command, str):
            reader = _single_read_command(command)
        elif isinstance(command, list) and all(isinstance(token, str) for token in command):
            reader = _single_read_argv(command)
        elif command is None and _path_reader_name(value, attributes) == name:
            return "both"
        else:
            continue
        if reader and reader[0] == name:
            if reader[1] == "both":
                return "both"
            attribution = reader[1]
    return attribution


def _read_error_pattern(name: str) -> re.Pattern[str]:
    """A stderr line naming this skill's SKILL.md as the file a reader could
    not open: ``cat: /skills/<name>/SKILL.md: No such file or directory``,
    ``head: cannot open '<path>' for reading: ...``, ``bash: line 1: <path>: ...``."""
    return re.compile(
        r"^[^\n:]{1,64}:(?: \d+:| line \d+:)? (?:cannot open |can't read |can't open (?:file )?)?"
        r"['\"]?(?:[^\n'\"]*/)?skills/(?:\.system/)?"
        + re.escape(name)
        + r"/SKILL\.md['\"]?(?: for reading)?: (?:No such file or directory|Permission denied|"
        r"Operation not permitted|Not a directory|Is a directory|Input/output error|Too many levels of symbolic links)",
        re.MULTILINE,
    )


def _error_texts(value: object, depth: int = 0, *, allow_plain: bool = True) -> list[str]:
    if depth >= 4:
        return []
    if isinstance(value, str):
        if depth < 2 and value.lstrip()[:1] in {"{", "[", '"'}:
            try:
                return _error_texts(json.loads(value), depth + 1, allow_plain=allow_plain)
            except ValueError:
                pass
        return [value] if allow_plain else []
    if isinstance(value, dict):
        keys = (
            ("error", "message", "output", "result")
            if allow_plain and "stderr" not in value
            else ("stderr", "error", "message")
        )
        return [
            text
            for key in keys
            for text in _error_texts(value.get(key), depth + 1)
        ]
    if isinstance(value, list):
        return [
            text
            for item in value
            for text in _error_texts(item, depth + 1, allow_plain=allow_plain)
        ]
    return []


def _error_names_read(span: dict, name: str, *, allow_combined: bool, codex_shell: bool) -> bool:
    """True when the tool's error output names this skill's SKILL.md as the
    file the reader failed on, so a compound command's failure belongs to
    the read and not to another step."""
    attributes = span["attributes"]
    status = span.get("status") if isinstance(span.get("status"), dict) else {}
    texts = _error_texts(status.get("message"))
    for key in ("gen_ai.tool.call.result", "langfuse.observation.output", "output.value"):
        if key in attributes:
            value = attributes[key]
            text = codex_shell_text(value) if codex_shell else None
            texts.extend(_error_texts(value if text is None else text, allow_plain=allow_combined))
    pattern = _read_error_pattern(name)
    return any(pattern.search(text) for text in texts)


def _skill_read_outcome(
    span: dict, info: tuple[str, bool], *, reported: bool, agent_product: str = ""
) -> str | None:
    """Return the evidence for a physical read, or None for a reported Skill call."""
    name, derived = info
    attributes = span["attributes"]
    if not _is_skill_tool_span(attributes):
        return None
    codex_shell = _is_codex_shell(span, attributes, agent_product)
    shell = (
        codex_shell
        or _raw_tool_name(attributes) in {"bash", "shell_command"}
        or _carries_shell_command(attributes)
    )
    entry = _inferred_skill_read(attributes)
    if reported and (not entry or entry[0] != name) and not shell:
        return None
    attribution = _read_outcome_attribution(attributes, name)
    result = tool_span_outcome(span, codex_shell=codex_shell, require_exit_for_success=shell)
    confirmed = result == "ok" and attribution != "unattributed"
    if _error_names_read(span, name, allow_combined=not confirmed, codex_shell=codex_shell):
        return "error"
    if confirmed:
        return "ok"
    if result == "error" and attribution == "both":
        return "error"
    # Older hooks can label the physical Bash span as a Skill. Its reader
    # arguments must match that Skill name. When arguments are unavailable,
    # the derived-read marker distinguishes a read from an attributed script.
    arguments = (attributes[key] for key in ARGUMENT_KEYS if attributes.get(key) is not None)
    if (
        shell
        and reported
        and derived
        and all(
            isinstance(part, str)
            and part.strip() in {"", "[REDACTED]", '"[REDACTED]"', "[TRUNCATED]", '"[TRUNCATED]"'}
            for part in arguments
        )
    ):
        return tool_span_outcome(span, codex_shell=codex_shell)
    return "unknown"


def trace_skill_tag_changes(spans: object) -> tuple[list[str], set[str]]:
    """Derive Skill tags and identify stale ones written without read evidence."""
    if not isinstance(spans, list):
        return [], set()
    calls: set[str] = set()
    tagged_fallbacks: set[str] = set()
    for span in spans:
        info = _skill_span_info(span)
        attributes = span.get("attributes") if isinstance(span, dict) else None
        if not info or not info[0]:
            name = _reported_skill_name(attributes)
            if name and _is_fallback_invocation(attributes):
                tagged_fallbacks.add(name)
            continue
        name = info[0]
        reported = _native_skill_name(attributes) is not None
        read = _skill_read_outcome(span, info, reported=reported)
        if read in {"error", "unknown"}:
            if reported:
                tagged_fallbacks.add(name)
        else:
            calls.add(name)
    stale = tagged_fallbacks.difference(calls)
    return sorted(f"skill:{name}" for name in calls), {f"skill:{name}" for name in stale}
