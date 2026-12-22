"""Resolve one completed peer turn from the agent's public conversation records."""
from __future__ import annotations

import re
import time
from pathlib import Path

import json_store
import sessions


_MAX_CANDIDATES = 8


def wait_answer(home, agent, token, since_ms, *, expected_id=None, delays, max_chars=None):
    """After hc confirms the turn, retry only the transcript read in this process."""
    for delay in delays:
        if delay:
            time.sleep(delay)
        text = answer(home, agent, token, since_ms, expected_id=expected_id)
        if text and (max_chars is None or len(text) <= max_chars):
            return text
    return None


def answer(home: Path, agent: str, token: str, since_ms: int, *, expected_id=None) -> str | None:
    """Call only after hc confirms completion. Never infer a reply from recency alone."""
    if (agent not in sessions.AGENTS or not isinstance(token, str) or not re.fullmatch(r"[a-f0-9]{32}", token)
            or type(since_ms) is not int or since_ms < 0):
        return None
    if expected_id is not None and (not isinstance(expected_id, str) or not json_store.ID.fullmatch(expected_id)):
        return None

    # Some Codex indexes only store whole seconds. A timestamp narrows the
    # search; the random marker in a user message identifies the actual turn.
    floor_ns = since_ms // 1000 * 1_000_000_000
    candidates = []
    for modified, _, _, path, sql in sessions.inventory(home, (agent,)):
        if modified < floor_ns:
            continue
        if expected_id is not None:
            # Avoid opening other conversations where the store exposes the
            # id in metadata. Always check the actual id again after reading.
            if sql and sql["id"] != expected_id:
                continue
            suffix = json_store.UUID.search(path.stem) if path else None
            if suffix and suffix[0].lower() != expected_id.lower():
                continue
        if len(candidates) == _MAX_CANDIDATES:
            # A partial scan could hide a duplicate in an omitted session.
            return None
        candidates.append((path, sql))

    marker = f"[Loopy request {token}]"
    result = None
    for path, sql in candidates:
        item = sessions.read(agent, path, sql, full=True)
        if not item or (expected_id is not None and item["id"] != expected_id):
            continue
        messages = item.get("messages", [])
        matched = False
        for msg in messages:
            if msg["role"] != "user":
                continue
            # A later user turn (including a second copy of the request)
            # takes ownership of subsequent assistant text.
            if matched:
                return None
            count = msg["text"].count(marker)
            if count:
                if count != 1 or result is not None:
                    return None
                matched = True
        if matched:
            # Claude and Pi may log several visible progress messages before
            # the final text. The adapters already exclude tools and thoughts.
            if messages[-1]["role"] != "assistant":
                return None
            result = sessions.clean(messages[-1]["text"].replace("\r\n", "\n").replace("\r", "\n"))
            if not result:
                return None
    return result
