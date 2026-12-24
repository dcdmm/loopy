"""Position-aware reads over the user-visible part of one local conversation."""
from collections import deque
import hashlib
import re


PAGE = 10
CHUNK = 48_000
CONTROL = re.compile(r"[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069\ud800-\udfff]")


def clean(text):
    return CONTROL.sub("", text).strip()


def visible(rows):
    for row in rows:
        role, text = row.get("role"), row.get("text")
        if role in ("user", "assistant") and isinstance(text, str):
            text = clean(text.replace("\r\n", "\n").replace("\r", "\n"))
            if text:
                yield {"role": role, "text": text}


def anchor(msg):
    # An ordinal alone is ambiguous after a rewind, compaction or file replacement.
    return hashlib.sha256((msg["role"] + "\0" + msg["text"]).encode()).hexdigest()[:32]


def match_span(text, query):
    """Map a casefold hit back to original characters, including e.g. Straße."""
    if not query:
        return -1, 0
    folded = text.casefold()
    hit = folded.find(query)
    if hit < 0 or len(folded) == len(text):
        return hit, len(query)
    n, start = 0, None
    for i, char in enumerate(text):
        n += len(char.casefold())
        if start is None and n > hit:
            start = i
        if n >= hit + len(query):
            return start, i + 1 - start
    return -1, 0


def excerpt(text, hit, size):
    start = min(max(0, len(text) - size), max(0, hit - min(240, size // 3)))
    return ("…" if start else "") + text[start:start + size] + ("…" if start + size < len(text) else "")


def latest_reply(rows, *, from_end=False):
    reply = None
    for index, msg in enumerate(visible(rows)):
        if msg["role"] == "assistant":
            reply = index, msg
    if not reply:
        return {"error": "No completed reply available. Choose messages instead."}
    index, msg = reply
    if len(msg["text"]) > 12000:
        return {"error": "Latest reply is too long. Use Add to Agent… to quote a selection."}
    # Don't invent a global position for an answer read from the end.
    return {"start": None if from_end else index, "anchor": anchor(msg), "messages": [msg]}


def page(rows, req):
    """Retain just the requested window, even for a match older than the list preview."""
    first, query = req.get("start"), req.get("query", "").strip().casefold()
    if (first is not None and (type(first) is not int or first < 0)) or len(query) > 256:
        return {"error": "Invalid session page."}
    select = req.get("quote") == "select"
    window = deque(maxlen=PAGE)
    total = 0
    for index, msg in enumerate(visible(rows)):
        total = index + 1
        if first is None and query and query in msg["text"].casefold():
            first = max(0, index - 1)
        if first is None or first <= index < first + PAGE:
            window.append((index, msg))
    if first is None:
        first = max(0, total - PAGE)
    if first and first >= total:
        return {"error": "Session changed. Open it again."}
    turns = []
    for index, msg in window:
        if index < first:
            continue
        text = msg["text"]
        hit, length = match_span(text, query)
        item = dict(msg)
        if select:
            item["anchor"] = anchor(msg)
            if hit >= 0:
                item.update(match=hit, matchLength=length)
            if len(text) > 12000:
                item.update(unavailable=True, text=excerpt(text, hit, 600))
            elif len(text) > 600:
                item["snippet"] = excerpt(text, hit, 600)
        elif len(text) > 3200:
            item["text"] = excerpt(text, hit, 3200)
        turns.append(item)
    return {"messages": turns, "start": first, "total": total,
            "earlier": max(0, first - PAGE) if first else None,
            "later": first + PAGE if first + PAGE < total else None}


def source(rows, req):
    """Resolve a full message or an adjacent question/answer, never a nearby guess."""
    position, key = req.get("start"), req.get("anchor")
    browse = req.get("quote") == "browse"
    if position is not None and (type(position) is not int or position < 0):
        return {"error": "Invalid message location."}
    if (browse and position is None) or (not browse and not isinstance(key, str)):
        return {"error": "Invalid message location."}
    previous = found = None
    stream = enumerate(visible(rows))
    total = 0
    for index, msg in stream:
        total = index + 1
        if (position is None or position == index) and (browse or anchor(msg) == key):
            if found:
                return {"error": "More than one reply matches. Open the session to choose one."}
            found = index, msg, previous
        if position is not None and index >= position:
            break
        previous = msg
    if not found:
        return {"error": "The original message changed or is no longer available."}
    index, msg, previous = found
    if req.get("quote") == "pair":
        if position is None:
            return {"error": "Choose a message in this session first."}
        if msg["role"] == "user":
            pair = [msg, next(stream, (None, None))[1]]
        else:
            pair = [previous, msg]
            index -= 1
        if not all(pair) or [m["role"] for m in pair] != ["user", "assistant"]:
            return {"error": "No complete question and reply here."}
        if sum(len(m["text"]) for m in pair) > 12000:
            return {"error": "This turn is too long. Quote a selection instead."}
        return {"start": index, "messages": [dict(m, anchor=anchor(m)) for m in pair]}

    later = index + 1 < total if position is None else next(stream, None) is not None
    return chunk(msg, index, req, later)


def chunk(msg, index, req, later):
    text = msg["text"]
    offset = req.get("offset", 0)
    if type(offset) is not int or not 0 <= offset < len(text):
        return {"error": "Invalid message offset."}
    # Leave context around a search hit that straddles a chunk boundary.
    if req.get("match") is not None:
        if type(req["match"]) is not int or not 0 <= req["match"] < len(text):
            return {"error": "Invalid match position."}
        offset = min(max(0, req["match"] - 240), max(0, len(text) - CHUNK))
    return {"start": index, "role": msg["role"], "anchor": anchor(msg), "offset": offset,
            "text": text[offset:offset + CHUNK], "length": len(text), "later": later,
            "before": max(0, offset - CHUNK) if offset else None,
            "after": offset + CHUNK if offset + CHUNK < len(text) else None}
