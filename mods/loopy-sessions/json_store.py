"""Read the user-facing turns of local Codex, Claude Code and Pi JSONL logs."""

import json
import os
import re
import stat
from collections import deque
from io import BytesIO
from pathlib import Path

# A session can include hundreds of MiB of tool output or inline images.
# Bound both the scan and retained text, keeping the start and newest turns.
HEAD = 1024 * 1024
SCAN = 16 * HEAD
MAX_TEXT = 1024 * 1024
MAX_MESSAGES = 1024
ID = re.compile(r"[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}")
UUID = re.compile(r"[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$", re.I)
HIDDEN = ("# AGENTS.md instructions", "<environment_context>", "<turn_aborted>",
          "<send_user_message_question_reply>", "<permissions instructions>",
          "<user_instructions>", "<skills_instructions>", "<collaboration_mode>",
          "<subagent_notification>", "<user_shell_command>", "<local-command-caveat>",
          "<local-command-stdout>", "<local-command-stderr>", "<command-name>",
          "<command-message>", "<bash-stdout>", "<bash-stderr>", "<task-notification>",
          "<system-reminder>", "<ide_opened_file>", "[Request interrupted by user")
STORES = {
    "codex": ("CODEX_HOME", ".codex", "sessions"),
    "claude": ("CLAUDE_CONFIG_DIR", ".claude", "projects"),
    "pi": ("PI_CODING_AGENT_DIR", ".pi/agent", "sessions"),
}


def _directory(path):
    info = path.lstat()
    return stat.S_ISDIR(info.st_mode) and not _reparse(info)


def _reparse(info):
    return getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT


def _safe_parents(path):
    return (path.is_absolute() and ".." not in path.parts and
            not (os.name == "nt" and path.drive.startswith("\\\\")) and
            all(_directory(parent) for parent in reversed(path.parents)))


def _walk(folder, depth):
    try:
        with os.scandir(folder) as entries:
            for entry in entries:
                try:
                    if entry.is_symlink():
                        continue
                    if entry.name.endswith(".jsonl") and not entry.name.startswith(("agent-", ".")):
                        if entry.is_file(follow_symlinks=False) and (
                                os.name != "nt" or not _reparse(entry.stat(follow_symlinks=False))):
                            yield entry
                    elif depth and entry.is_dir(follow_symlinks=False) and _directory(Path(entry.path)):
                        yield from _walk(Path(entry.path), depth - 1)
                except OSError:
                    continue
    except OSError:
        return


def entries(agent: str, home: Path):
    """Claude subagents are nested below <project>/<session>/subagents/."""
    if agent not in STORES:
        return
    env, relative, subdir = STORES[agent]
    try:
        root = Path(os.environ.get(env) or home / relative).expanduser() / subdir
        if agent == "pi" and os.environ.get("PI_CODING_AGENT_SESSION_DIR"):
            root = Path(os.environ["PI_CODING_AGENT_SESSION_DIR"]).expanduser()
        if _safe_parents(root) and _directory(root):
            yield from _walk(root, 3 if agent == "codex" else 1)
    except (OSError, RuntimeError):
        return


def candidates(agent: str, home: Path):
    for entry in entries(agent, home):
        yield Path(entry.path)


# A large tool result can occur between a marked request and its answer.
# Inspect only the header of a skipped record, never its partial JSON body.
_TOOL_HEADER = re.compile(
    rb'"(?:role|type)"\s*:\s*"(?:toolResult|tool_result|function_call_output|custom_tool_call_output|'
    rb'exec_command_end|CommandExecution)"')


def _lines(fp, size, metadata=False, *, delegation=False, whole=False):
    # Seek past the middle of oversized logs and discard the partial first
    # line of the tail. Never feed partial JSON to the message reader.
    ranges = [(0, size if whole else min(size, HEAD if metadata else SCAN))]
    if not metadata and not whole and size > SCAN:
        ranges = [(0, HEAD), (size - SCAN + HEAD, size)]
    for start, end in ranges:
        fp.seek(start)
        partial = start > 0
        if partial and delegation:
            yield None  # The omitted middle may contain another user turn.
        left = end - start
        while left:
            raw = fp.readline(min(left, HEAD))
            if not raw:
                break
            left -= len(raw)
            complete = raw.endswith(b"\n") or (left == 0 and end == size)
            if complete and not partial:
                yield raw
            elif delegation and not partial and not _TOOL_HEADER.search(raw, 0, 4096):
                yield None
            partial = not complete


def _tail_lines(fp, size):
    """Walk backwards in small blocks, skipping oversized and partial lines."""
    floor = max(0, size - SCAN)
    suffix = b""
    while size > floor:
        start = max(floor, size - 32768)
        fp.seek(start)
        block = fp.read(size - start)
        if len(block) != size - start:
            return
        size = start
        lines = block.split(b"\n")
        for i in range(len(lines) - 1, -1, -1):
            if suffix is not None:
                suffix = lines[i] + suffix if len(lines[i]) + len(suffix) <= HEAD else None
            if i:
                if suffix:
                    yield suffix
                suffix = b""
    if not floor and suffix:
        yield suffix


def _record(raw):
    try:
        row = json.loads(raw)
        return row if isinstance(row, dict) else {}
    except (ValueError, RecursionError):
        return {}


def _text(content):
    if isinstance(content, str):
        return content.strip()
    if not isinstance(content, list):
        return ""
    parts = []
    image = False
    for part in content:
        if not isinstance(part, dict):
            continue
        kind = part.get("type")
        if kind in ("text", "Text", "input_text", "output_text") and isinstance(part.get("text"), str):
            parts.append(part["text"])
        elif kind in ("image", "input_image", "local_image", "localImage"):
            image = True
    return "\n".join(parts).strip() or ("[Image]" if image else "")


def clean_prompt(text):
    """Drop IDE context added before the prompt and non-interactive turns."""
    text = text.strip()
    if text.startswith("# Context from my IDE"):
        _, marker, prompt = text.partition("## My request for Codex:")
        if marker:
            text = prompt.strip()
    if text.startswith("<environment_context>"):
        _, _, text = text.partition("</environment_context>")
        text = text.strip()
    return "" if text.startswith(HIDDEN) else text


def _message(agent, row, events=False, *, delegation=False):
    kind = row.get("type")
    if agent == "codex":
        body = row.get("payload")
        if not isinstance(body, dict):
            return
        if events:
            if kind != "event_msg":
                return
            if delegation and body.get("type") in ("turn_aborted", "task_aborted"):
                return {"role": "assistant", "text": ""}
            if body.get("type") == "item_completed":
                body = body.get("item")
                if not isinstance(body, dict):
                    return
            role = body.get("type")
            if role not in ("UserMessage", "AgentMessage", "user_message", "agent_message"):
                return
            role = "user" if role in ("UserMessage", "user_message") else "assistant"
        elif kind == "response_item" and body.get("type") == "message":
            role = body.get("role")
        else:
            return
        if role == "assistant" and body.get("phase") not in (None, "final_answer"):
            return
        text = _text(body.get("content", body.get("message")))
    else:
        if (agent == "pi" and kind != "message") or (agent == "claude" and (
                kind not in ("user", "assistant") or row.get("isSidechain") or row.get("agentId")
                or row.get("isMeta") or "toolUseResult" in row or row.get("sourceToolAssistantUUID"))):
            return
        body = row.get("message")
        if not isinstance(body, dict):
            return
        role = body.get("role", kind)
        if agent == "claude" and role != kind:
            return
        content = body.get("content")
        if role == "assistant":
            # Clear any earlier progress even if the abort itself has no text.
            # Older transcripts omit stop reasons, but still tag tool calls.
            stop = body.get("stopReason") if agent == "pi" else body.get("stop_reason")
            tool_call = isinstance(content, list) and any(
                isinstance(p, dict) and p.get("type") in ("toolCall", "tool_use", "server_tool_use")
                for p in content)
            if tool_call or stop not in (None, "stop", "end_turn", "stop_sequence"):
                return {"role": "assistant", "text": ""} if delegation else None
        text = _text(content)
    if role == "user":
        if delegation and text.startswith(("[Request interrupted by user", "<turn_aborted>")):
            return {"role": "assistant", "text": ""}
        text = clean_prompt(text)
    if role in ("user", "assistant") and text:
        return {"role": role, "text": text}


def _metadata(agent, fp, size):
    sid = cwd = fallback = None
    modern = False
    for raw in _lines(fp, size, metadata=True):
        row = _record(raw)
        kind = row.get("type")
        if agent == "codex" and kind == "session_meta":
            data = row.get("payload")
            if not isinstance(data, dict):
                return
            source = data.get("source")
            if (isinstance(source, dict) and "subagent" in source or source == "subagent"
                    or data.get("thread_source") == "subagent" or data.get("parent_thread_id")):
                return
            if sid is None:
                sid, cwd = data.get("id"), data.get("cwd")
            continue
        if agent == "pi" and kind == "session":
            sid, cwd = row.get("id"), row.get("cwd")
            continue
        events = agent == "codex" and kind == "event_msg"
        if events and isinstance(row.get("payload"), dict) and row["payload"].get("type") == "thread_settings_applied":
            # Modern rollouts can contain injected user-role model context
            # before the first real UserMessage, even in an empty session.
            modern = True
        msg = _message(agent, row, events)
        if not msg or msg["role"] != "user":
            continue
        if agent == "claude":
            sid, cwd = row.get("sessionId"), row.get("cwd")
        if agent == "codex" and not events:
            # Prefer the actual UI event over the model input, which may
            # include the same user message plus injected environment data.
            fallback = fallback or msg
            continue
        return sid, cwd, msg, events
    if fallback and not modern:
        return sid, cwd, fallback, False


def _turns(fp, size, agent, events, query, latest=False, *, delegation=False, whole=False):
    # Skip tool-heavy records before decoding. Escaped/non-ASCII strings
    # still need JSON decoding for exact Unicode casefold matching.
    token = query.encode()
    lines = _tail_lines(fp, size) if latest else _lines(fp, size, delegation=delegation, whole=whole)
    for raw in lines:
        if raw is None:
            yield {"role": "user", "text": ""}
            continue
        if agent == "codex" and events and not (b'UserMessage' in raw or b'AgentMessage' in raw
                or b'user_message' in raw or b'agent_message' in raw or (delegation and b'_aborted' in raw)):
            continue
        if query and b'\\u' not in raw and b'\\' not in token and b'"' not in token:
            if token.isascii() and raw.isascii() and token not in raw.lower():
                continue
            if not token.isascii() and raw.isascii():
                continue
        msg = _message(agent, _record(raw), events, delegation=delegation)
        if msg:
            yield msg


def _match(fp, size, agent, events, query):
    for msg in _turns(fp, size, agent, events, query):
        text = msg["text"]
        idx = text.casefold().find(query)
        if idx >= 0:
            return text[max(0, idx - 42):idx + 158]


def _version(info):
    return (info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns)


class SearchCache:
    """Keep verified search data only for the lifetime of a list reader."""
    MAX_FILE = 256 * 1024
    BASE_BYTES = 16 * 1024 * 1024
    MAX_BYTES = 32 * 1024 * 1024
    MAX_FILES = 12288

    def __init__(self):
        self.entries = {}
        self.size = 0
        self.budget = self.BASE_BYTES
        self.large_budget = 0

    def prepare(self, versions, agents, file_count):
        # Only entries returned by this scan's safe directory walk can be
        # reused. A renamed, deleted or replaced log loses its old snapshot.
        for key, info in versions.items():
            if key[0] in agents and (info is None or self.entries[key][0] != _version(info)):
                self.size -= len(self.entries.pop(key)[-1])
        # Allow about 4 KiB per log for large histories. This is an admission
        # limit only, so switching filters neither allocates nor evicts data.
        reserve = file_count * 4096
        self.budget = min(self.MAX_BYTES, max(self.BASE_BYTES, reserve))
        self.large_budget = max(0, self.budget - reserve)

    def _retain(self, agent, path, opened, item, events, data):
        # Scans visit newest first. Cycling older files through a full LRU
        # would evict every useful entry before the next scan could hit one.
        # events=None marks folded text used only to reject definite misses.
        limit = self.large_budget if events is None else self.budget
        if self.size + len(data) <= limit and len(self.entries) < self.MAX_FILES:
            self.entries[agent, path] = (_version(opened), item, events, bytes(data))
            self.size += len(data)

    def capture(self, agent, path, fp, opened, item, events):
        if opened.st_size > min(self.MAX_FILE, self.MAX_BYTES):
            return item, None
        fp.seek(0)
        data = fp.read(opened.st_size)
        if len(data) != opened.st_size or _version(opened) != _version(os.fstat(fp.fileno())):
            return item, None
        self._retain(agent, path, opened, item, events, data)
        return item, (events, data)

    def read(self, agent, path):
        cached = self.entries.get((agent, path))
        if cached:
            _, item, events, data = cached
            return item, (events, data)
        return _scan(agent, path, False, cache=self) or (None, None)

    @staticmethod
    def _literal(query):
        # JSON escapes and text synthesized by _text need the real decoder.
        return (query.isprintable() and query not in "[image]"
                and '\\' not in query and '"' not in query and '/' not in query)

    @staticmethod
    def _folded_miss(data, token):
        if token in data or b'\\u' in data or b'\0' in data:
            return
        # A single ASCII tool result or inline image can dwarf the rest of
        # a mixed-language log. Avoid converting those lines to Unicode.
        folded = bytearray()
        try:
            for line in BytesIO(data):
                folded += line.lower() if line.isascii() else line.decode().casefold().encode()
        except UnicodeDecodeError:
            return
        if token not in folded:
            return folded

    def search_large(self, agent, path, fp, opened, item, events, query):
        # Only read the body after the project and title checks. Larger
        # rollouts keep the normal bounded, streaming search.
        size = opened.st_size
        if not self.MAX_FILE < size <= HEAD or not self._literal(query):
            return _match(fp, size, agent, events, query)
        fp.seek(0)
        token = query.encode()
        if token in fp.peek(1):
            return _match(fp, size, agent, events, query)
        data = fp.read(size)
        if len(data) != size or _version(opened) != _version(os.fstat(fp.fileno())):
            return _match(fp, size, agent, events, query)
        folded = self._folded_miss(data, token)
        if folded is None:
            return _match(BytesIO(data), size, agent, events, query)
        self._retain(agent, path, opened, item, None, folded)

    def search(self, agent, path, source, query):
        if source is None:
            return search(agent, path, query, cache=self)
        # Use the same line limits, role filtering, escapes and case folding
        # as an uncached search. Preview text is truncated and cannot be used.
        events, data = source
        if events is None:
            if self._literal(query) and query.encode() not in data:
                return None
            return search(agent, path, query)
        if '\\' not in query and '"' not in query:
            token = query.encode()
            if data.isascii():
                if b'\\u' not in data and (not token.isascii() or token not in data.lower()):
                    return None
            # _text can join parts with newlines or synthesize "[Image]".
            # Keep escapes and literal hits on the original path so an
            # early match never needs a whole-file Unicode case fold.
            elif (query.isprintable() and query not in "[image]" and "/" not in query
                  and token not in data and b'\\u' not in data and b"\0" not in data):
                try:
                    if query not in data.decode("utf-8").casefold():
                        return None
                except UnicodeDecodeError:
                    pass
        return _match(BytesIO(data), len(data), agent, events, query)


def _scan(agent, path, full, query="", latest=False, *, delegation=False, cache=None, consume=None):
    if agent not in STORES or path.suffix != ".jsonl" or not _safe_parents(path):
        return
    info = path.lstat()
    if not stat.S_ISREG(info.st_mode) or _reparse(info):
        return
    with path.open("rb", buffering=32768) as fp:
        opened = os.fstat(fp.fileno())
        if not os.path.samestat(info, opened):
            return
        size = opened.st_size
        meta = _metadata(agent, fp, size)
        if not meta:
            return
        sid, cwd, first, events = meta
        if not isinstance(sid, str) or not ID.fullmatch(sid) or not isinstance(cwd, str):
            return
        if not os.path.isabs(cwd) or any(char in cwd for char in "\0\n\r"):
            return
        suffix = UUID.search(path.stem)
        if suffix and suffix[0].lower() != sid.lower():
            return
        title = " ".join(first["text"].split())[:240]
        item = {"id": sid, "cwd": cwd, "title": title, "messages": []}
        if cache is not None:
            if query:
                return cache.search_large(agent, path, fp, opened, item, events, query)
            return cache.capture(agent, path, fp, opened, item, events)
        if consume:
            # Only a deliberate read of one session may visit its entire file.
            # Stream it through the consumer without retaining the transcript.
            item["messages"] = consume(_turns(fp, size, agent, events, "", whole=True))
            return item
        if latest:
            turns = _turns(fp, size, agent, events, "", latest=True)
            last = next((m for m in turns if latest != "reply" or m["role"] == "assistant"), None)
            item["messages"] = [last] if last else []
            return item
        if not full:
            return item
        if query:
            return _match(fp, size, agent, events, query)
        turns = deque()
        chars = 0
        for msg in _turns(fp, size, agent, events, query, delegation=delegation):
            text = msg["text"]
            if len(text) > 65536:
                msg["text"] = text[:65535] + "…"
            chars += len(msg["text"])
            turns.append(msg)
            while chars > MAX_TEXT or len(turns) > MAX_MESSAGES:
                chars -= len(turns.popleft()["text"])
        item["messages"] = list(turns)
        return item


def read(agent: str, path: Path, *, full: bool = False, latest=False, delegation=False, consume=None):
    try:
        return _scan(agent, path, full, latest=latest, delegation=delegation, consume=consume)
    except (OSError, ValueError, OverflowError):
        return None


def search(agent: str, path: Path, query: str, *, cache=None):
    query = query.strip().casefold()
    if query:
        try:
            return _scan(agent, path, True, query, cache=cache)
        except (OSError, ValueError, OverflowError):
            return None
