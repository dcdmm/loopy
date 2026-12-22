"""Resolve marked delegation turns from the agent's public conversation records."""
from __future__ import annotations

import re
import time
from pathlib import Path

import json_store
import sessions


_MAX_CANDIDATES = 8


def wait_answer(home, agent, token, since_ms, *, expected_id=None, max_chars=None):
    """After hc confirms the turn, retry only the transcript read in this process."""
    # Some CLIs report done several seconds before their local store catches up.
    # Check immediately, then at 0.25, 1, 2.5, 4 and 6.5 seconds.
    for delay in (0, .25, .75, 1.5, 1.5, 2.5):
        if delay:
            time.sleep(delay)
        text = answer(home, agent, token, since_ms, expected_id=expected_id)
        if text:
            return text if max_chars is None or len(text) <= max_chars else None
    return None


def answer(home: Path, agent: str, token: str, since_ms: int, *, expected_id=None) -> str | None:
    """Call only after hc confirms completion. Never infer a reply from recency alone."""
    target = {"agent": agent, "id": expected_id}
    return _turns(home, token, since_ms, {"request": target}, latest_only=True).get("request") or None


def delegation_replies(home, req):
    """Return only the public replies for the two marked turns. No waiting or resending."""
    roles = {"worker": "request", "supervisor": "review"}
    targets = {kind: req.get(role) for role, kind in roles.items()}
    turns = _turns(home, req.get("token"), req.get("since"), targets)
    result = {}
    for role, kind in roles.items():
        text = turns.get(kind)
        result[role] = {"found": text is not None}
        if req.get("statusOnly") is True:
            result[role]["answered"] = bool(text)
        elif text:
            result[role].update(text=text[:24000], truncated=len(text) > 24000)
    return result


def _turns(home, token, since_ms, targets, *, latest_only=False):
    if (not isinstance(token, str) or not re.fullmatch(r"[a-f0-9]{32}", token)
            or type(since_ms) is not int or since_ms < 0):
        return {}
    wanted = {kind: peer for kind, peer in targets.items()
              if isinstance(peer, dict) and peer.get("agent") in sessions.AGENTS and
              (peer.get("id") is None or isinstance(peer["id"], str) and json_store.ID.fullmatch(peer["id"]))}
    if not wanted:
        return {}

    matches = {}
    for kind, messages in _candidates(home, since_ms, wanted):
        marker = f"[Loopy {kind} {token}]"
        active = False
        for msg in messages:
            if msg["role"] == "user":
                if active and latest_only:
                    return {}  # Never forward an old turn into a live conversation.
                active = False
                text = msg["text"]
                if marker not in text:
                    continue
                # Display markers come first. A worker can quote a supervisor's
                # prompt, and live delivery may use its own nonce on line two.
                if not latest_only and not re.sub(r"^<hc\b[^>]*>\s*", "", text).startswith(marker):
                    continue
                if kind in matches or text.count(marker) != 1:
                    matches[kind] = None
                    break
                active = True
                matches[kind] = ""  # Unique request, no public reply yet.
            elif active and msg["role"] == "assistant":
                # The adapters omit hidden reasoning and tool records. Keep
                # the last public reply before the next user message.
                matches[kind] = sessions.clean(msg["text"].replace("\r\n", "\n").replace("\r", "\n"))
    return matches


def _candidates(home, since_ms, wanted):
    # Some Codex indexes only store whole seconds. A timestamp narrows the
    # search; the random marker in a user message identifies the actual turn.
    floor_ns = since_ms // 1000 * 1_000_000_000
    candidates = {}
    counts = dict.fromkeys(wanted, 0)
    for modified, key, agent, path, sql in sessions.inventory(home, {p["agent"] for p in wanted.values()}):
        if modified < floor_ns:
            continue
        suffix = json_store.UUID.search(path.stem) if path else None
        for kind, peer in wanted.items():
            if peer["agent"] != agent or counts[kind] > _MAX_CANDIDATES:
                continue
            expected = peer.get("id")
            if expected and ((sql and sql["id"] != expected) or (suffix and suffix[0].lower() != expected.lower())):
                continue
            counts[kind] += 1
            _, _, roles = candidates.setdefault((agent, key), (path, sql, []))
            roles.append(kind)
        if all(n > _MAX_CANDIDATES for n in counts.values()):
            return

    # Read a shared store once even when both agents are Pi. An incomplete
    # scan might hide a duplicate, so drop that role rather than guessing.
    for (agent, _), (path, sql, kinds) in candidates.items():
        kinds = [kind for kind in kinds if counts[kind] <= _MAX_CANDIDATES]
        if not kinds:
            continue
        item = sessions.read(agent, path, sql, full=True, delegation=True)
        if not item:
            continue
        for kind in kinds:
            if wanted[kind].get("id") in (None, item["id"]):
                yield kind, item.get("messages", [])
