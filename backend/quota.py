"""
Single source of truth for the user-facing "analyses left" quota.

One analysis = one successful /api/suggest or /api/optimize call. The quota is
checked before the LLM work starts and recorded only after it succeeds, so a
failed Gemini call never costs the user anything. (Two concurrent requests can
both pass the check and overshoot by one; acceptable for a demo limiter.)

The store is in-memory and per-process: with multiple workers or instances,
each keeps its own counts. Move to a shared store (e.g. Redis) before scaling out.
"""
import logging
import time
from collections import defaultdict

from fastapi import HTTPException

logger = logging.getLogger(__name__)

_PERIODS = {
    "second": 1,
    "minute": 60,
    "hour": 3600,
    "day": 86400,
}

DEFAULT_LIMIT = (10, 3600, "hour")


def parse_rate_limit(limit_str: str | None) -> tuple[int, int, str]:
    """Parse strings like "3/hour", "5/minute", "100 per day" into (count, window_seconds, label)."""
    if not limit_str:
        return DEFAULT_LIMIT
    normalized = limit_str.strip().strip('"\'').lower().replace(" per ", "/")
    try:
        count_str, period = (part.strip() for part in normalized.split("/", 1))
        count = int(count_str)
        period = period.rstrip("s")  # "hours" -> "hour"
        if count <= 0 or period not in _PERIODS:
            raise ValueError
        return count, _PERIODS[period], period
    except ValueError:
        logger.warning("Invalid RATE_LIMIT %r; falling back to %d/%s", limit_str, DEFAULT_LIMIT[0], DEFAULT_LIMIT[2])
        return DEFAULT_LIMIT


class AnalysisQuota:
    def __init__(self, limit_str: str | None):
        self.limit, self.window_seconds, self.window_label = parse_rate_limit(limit_str)
        self._calls: dict[str, list[float]] = defaultdict(list)

    def remaining(self, client_id: str) -> int:
        cutoff = time.time() - self.window_seconds
        recent = [ts for ts in self._calls.get(client_id, []) if ts > cutoff]
        if recent:
            self._calls[client_id] = recent
        else:
            self._calls.pop(client_id, None)  # keep the dict from growing without bound
        return max(0, self.limit - len(recent))

    def check(self, client_id: str) -> None:
        if self.remaining(client_id) <= 0:
            raise HTTPException(
                status_code=429,
                detail=f"You've used all {self.limit} analyses for this {self.window_label} — try again later.",
            )

    def record(self, client_id: str) -> None:
        self._calls[client_id].append(time.time())
