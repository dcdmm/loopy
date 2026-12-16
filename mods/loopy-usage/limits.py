"""One account quota check, only after explicit confirmation."""

import datetime as dt
import json
import math
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time


STATUS = {"codex": ("login", "status"), "claude": ("auth", "status", "--json"),
          "gemini": ("login", "--status")}


def login_error(provider, command, work):
    # Even a status command may use the network. Only run it after confirmation.
    try:
        result = subprocess.run([command, *STATUS[provider]], cwd=work, timeout=5,
                                stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
        if result.returncode != 0:
            return "signed-out" if result.returncode == 1 else "unverified"
        if provider == "claude":
            status = json.loads(result.stdout)
            if not isinstance(status, dict) or status.get("loggedIn") is not True:
                return "signed-out" if isinstance(status, dict) and status.get("loggedIn") is False else "unverified"
        # codex login status and agy login --status signal success by exit code.
        return None
    except (OSError, ValueError, subprocess.SubprocessError):
        return "unverified"


def number(value):
    return type(value) in (float, int) and math.isfinite(value)


def epoch(value):
    if number(value) and value > 0:
        return int(value / 1000 if value >= 10**12 else value)
    if isinstance(value, str):
        try:
            return int(dt.datetime.fromisoformat(value.replace("Z", "+00:00")).timestamp())
        except (ValueError, OverflowError, OSError):
            pass
    return None


def remaining_percent(used):
    return max(0, 100 - used) if number(used) and used >= 0 else None


def window(label, remaining, reset, group=""):
    if remaining is None:
        return None
    return {"label": label, "group": group, "remaining": round(remaining, 2), "reset": epoch(reset)}


def period(minutes, fallback):
    if not number(minutes) or minutes <= 0:
        return fallback
    if minutes % 1440 == 0:
        return f"{int(minutes // 1440)}d"
    if minutes % 60 == 0:
        return f"{int(minutes // 60)}h"
    return f"{int(minutes)}m"


def codex(data):
    # The primary window can also be a weekly one. The duration is authoritative.
    limits = data.get("rateLimitsByLimitId") or {}
    default = data.get("rateLimits") or {}
    if default:
        limits = {default.get("limitId") or "codex": default, **limits}
    for key in sorted(limits, key=lambda name: name != "codex"):
        report = limits[key] or {}
        group = "" if key == "codex" else short_name(report.get("limitName") or key, "Extra")
        for field in ("primary", "secondary"):
            item = report.get(field) or {}
            yield window(period(item.get("windowDurationMins", item.get("window_minutes")), field.title()),
                         remaining_percent(item.get("usedPercent", item.get("used_percent"))),
                         item.get("resetsAt", item.get("resets_at")), group)


def short_name(value, fallback):
    return value[:24] if isinstance(value, str) and re.fullmatch(r"[a-zA-Z0-9 ._+-]{1,48}", value) else fallback


def claude(data):
    limits = data.get("rate_limits") or {}
    if limits.get("limits"):
        for entry in limits["limits"]:
            scope = entry.get("scope") or {}
            kind = entry.get("kind")
            title = {"session": "5h", "weekly_all": "7d", "weekly_scoped": "7d"}.get(kind, "Limit")
            name = (scope.get("model") or {}).get("display_name") or scope.get("surface")
            group = short_name(name, "Model") if kind == "weekly_scoped" else ""
            yield window(title, remaining_percent(entry.get("percent")), entry.get("resets_at"), group)
        return
    for key, item in limits.items():
        if not isinstance(item, dict) or not key.startswith(("five_hour", "seven_day")):
            continue
        title = "5h" if key.startswith("five_hour") else "7d"
        suffix = key.split("_", 2)
        group = short_name(suffix[2].replace("_", " ").title(), "Model") if len(suffix) > 2 else ""
        yield window(title, remaining_percent(item.get("utilization")), item.get("resets_at"), group)


def gemini(data):
    # agy returns remaining fractions, including a separate pool for Claude/GPT.
    for group in (data.get("command", {}).get("data") or {}).get("groups", []):
        for item in group.get("buckets", []):
            key = item.get("id", "")
            family = "" if key.startswith("gemini-") else ("Claude + GPT" if key.startswith("3p-")
                                                              else short_name(group.get("name"), "Other"))
            span = item.get("window") or key.rsplit("-", 1)[-1]
            remaining = item.get("remaining_fraction")
            if number(remaining) and 0 <= remaining <= 1:
                yield window("7d" if span == "weekly" else short_name(span, "Limit"),
                             remaining * 100, item.get("reset_time"), family)


def windows(provider, data):
    rows = [r for r in {"codex": codex, "claude": claude, "gemini": gemini}[provider](data) if r]
    rows.sort(key=lambda r: (r["group"], {"5h": 0, "7d": 1}.get(r["label"], 2)))
    return rows


def query(provider, command, work):
    if provider == "gemini":
        result = subprocess.run([command, "usage", "--json"], stdin=subprocess.DEVNULL,
                                stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, cwd=work, timeout=18)
        return json.loads(result.stdout) if result.returncode == 0 else {}
    if provider == "codex":
        args = ["app-server"]
        requests = [
            {"id": 1, "method": "initialize", "params": {"clientInfo": {"name": "loopy_usage", "version": "1.0"}}},
            {"method": "initialized"},
            {"id": 2, "method": "account/rateLimits/read", "params": {}},
        ]
    else:
        args = ["-p", "--safe-mode", "--no-session-persistence", "--input-format", "stream-json",
                "--output-format", "stream-json", "--verbose"]
        requests = [{"type": "control_request", "request_id": "loopy-usage",
                     "request": {"subtype": "get_usage", "skip_behaviors": True}}]
    # Both protocols wait for more input after their reply. Keep stdin open
    # until the matching response and always reap the short-lived child.
    with subprocess.Popen([command, *args], cwd=work, stdin=subprocess.PIPE,
                          stdout=subprocess.PIPE, stderr=subprocess.DEVNULL) as child:
        deadline = threading.Timer(18, child.kill)
        deadline.start()
        try:
            for request in requests:
                child.stdin.write((json.dumps(request) + "\n").encode())
            child.stdin.flush()
            for line in child.stdout:
                try:
                    reply = json.loads(line)
                except (ValueError, UnicodeError):
                    continue
                if provider == "codex" and reply.get("id") == 2:
                    return reply.get("result") or {}
                if provider == "claude" and reply.get("type") == "control_response":
                    response = reply.get("response") or {}
                    if response.get("request_id") == "loopy-usage" and response.get("subtype") == "success":
                        return response.get("response") or {}
        finally:
            deadline.cancel()
            if child.poll() is None:
                child.terminate()
                try:
                    child.wait(1)
                except subprocess.TimeoutExpired:
                    child.kill()
    return {}


def read(provider, *, confirmed=False):
    if not confirmed or provider not in STATUS:
        return {"error": "manual"}
    name = {"codex": "codex", "gemini": "agy", "claude": "claude"}[provider]
    command = shutil.which(name)
    if not command:
        return {"error": "missing"}
    try:
        with tempfile.TemporaryDirectory(prefix="loopy-usage-") as work:
            error = login_error(provider, command, work)
            if error:
                return {"error": error}
            data = query(provider, command, work)
        rows = windows(provider, data)
        if rows:
            return {"at": int(time.time()), "source": name, "windows": rows}
        return {"error": "unavailable" if data else "offline"}
    except (OSError, ValueError, AttributeError, TypeError, subprocess.SubprocessError):
        return {"error": "offline"}


if __name__ == "__main__":
    # An older version of the bar called this script with only the provider ID.
    name = sys.argv[1] if len(sys.argv) > 1 else ""
    print(json.dumps(read(name, confirmed=sys.argv[2:] == ["--once"]), ensure_ascii=True))
