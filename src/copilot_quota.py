"""Copilot quota for the paired copilot-api: fetching and normalising.

Only active when CombineWebUI runs inside copilot-api (embedded mode). Its
launcher stores the paired /v1 URL in state.copilot_paired_url, and requests
to that URL are served in-process by copilot-api's own app.

Under token-based billing GitHub reports AI credits in the
premium_interactions snapshot. A plan without them still reports that
snapshot, with has_quota false, so has_quota decides what counts rather than
percent_remaining.
"""
import math

import httpx

from src.config import state
from src.utils import HTTPError, safe_json

USAGE_TIMEOUT_SECONDS = 10.0
SNAPSHOT_ORDER = ("premium_interactions", "chat", "completions")
SNAPSHOT_LABELS = {"premium_interactions": "Premium requests", "chat": "Chat", "completions": "Completions"}
CREDITS_LABEL = "AI credits"
RESET_FIELDS = ("quota_reset_date_utc", "quota_reset_date")


def paired_url():
    """The paired copilot-api /v1 URL, or None outside embedded mode."""
    value = getattr(state, "copilot_paired_url", None)
    return value.strip() if isinstance(value, str) and value.strip() else None


async def fetch_usage(base_url):
    """copilot-api's raw /usage payload. Raises HTTPError when it cannot be read."""
    if not isinstance(base_url, str) or not base_url.strip():
        raise ValueError("base_url must be a non-empty string")
    url = f"{base_url.strip().rstrip('/')}/usage"
    try:
        async with httpx.AsyncClient(trust_env=state.use_proxy_env, timeout=USAGE_TIMEOUT_SECONDS) as client:
            resp = await client.get(url)
    except httpx.TimeoutException as e:
        raise HTTPError("copilot-api did not return the quota in time", 504) from e
    except httpx.HTTPError as e:
        raise HTTPError(f"Could not reach copilot-api for the quota: {type(e).__name__}: {e}", 502) from e
    if resp.status_code != 200:
        raise HTTPError(f"copilot-api returned HTTP {resp.status_code} for the quota", 502)
    data = safe_json(resp, None)
    if not isinstance(data, dict):
        raise HTTPError("copilot-api returned a quota that is not a JSON object", 502)
    return data


def _is_number(value):
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)


def _required_number(raw, field, snapshot_id):
    value = raw.get(field)
    if not _is_number(value):
        raise ValueError(f"{snapshot_id}.{field} is missing or not a number")
    return max(0.0, float(value))


def _optional_number(raw, field):
    value = raw.get(field)
    return max(0.0, float(value)) if _is_number(value) else None


def _percent_remaining(entitlement, remaining, unlimited):
    if unlimited:
        return 100.0
    if entitlement <= 0:
        return 0.0
    return round(remaining / entitlement * 100.0, 2)


def _has_quota(raw, entitlement, unlimited):
    """GitHub's own flag when present; otherwise any allowance counts."""
    if "has_quota" in raw:
        return raw.get("has_quota") is True
    return unlimited or entitlement > 0


def snapshot_label(snapshot_id, token_based):
    if snapshot_id == "premium_interactions" and token_based:
        return CREDITS_LABEL
    return SNAPSHOT_LABELS.get(snapshot_id, snapshot_id)


def normalize_snapshot(snapshot_id, raw, label):
    """One quota snapshot in a fixed shape. Raises ValueError when it is unreadable."""
    if not isinstance(raw, dict):
        raise ValueError(f"{snapshot_id} is not an object")
    unlimited = raw.get("unlimited") is True
    if unlimited:
        entitlement = _optional_number(raw, "entitlement") or 0.0
        remaining = _optional_number(raw, "remaining") or 0.0
    else:
        entitlement = _required_number(raw, "entitlement", snapshot_id)
        remaining = min(_required_number(raw, "remaining", snapshot_id), entitlement)
    used = _optional_number(raw, "credits_used")
    if used is None:
        used = max(0.0, entitlement - remaining)
    return {
        "id": snapshot_id,
        "label": label,
        "entitlement": entitlement,
        "remaining": remaining,
        "used": used,
        "percent_remaining": _percent_remaining(entitlement, remaining, unlimited),
        "unlimited": unlimited,
        "has_quota": _has_quota(raw, entitlement, unlimited),
        "overage_count": _optional_number(raw, "overage_count") or 0.0,
        "overage_permitted": raw.get("overage_permitted") is True
    }


def _reset_at(raw):
    for field in RESET_FIELDS:
        value = raw.get(field)
        if isinstance(value, str) and value.strip():
            return value.strip()
    return ""


def headline_id(snapshots):
    """The snapshot the meter leads with: the first metered one in SNAPSHOT_ORDER."""
    for snapshot in snapshots:
        if snapshot["has_quota"] and not snapshot["unlimited"]:
            return snapshot["id"]
    return None


def normalize_quota(raw):
    """The quota in the shape the UI reads. Raises ValueError when it is unreadable."""
    if not isinstance(raw, dict):
        raise ValueError("the quota is not an object")
    found = raw.get("quota_snapshots")
    if not isinstance(found, dict):
        raise ValueError("the quota has no quota_snapshots object")
    token_based = raw.get("token_based_billing") is True
    snapshots = [
        normalize_snapshot(snapshot_id, found[snapshot_id], snapshot_label(snapshot_id, token_based))
        for snapshot_id in SNAPSHOT_ORDER if snapshot_id in found
    ]
    if not snapshots:
        raise ValueError("the quota has none of the known snapshots")
    return {
        "plan": str(raw.get("copilot_plan") or ""),
        "token_based_billing": token_based,
        "reset_at": _reset_at(raw),
        "snapshots": snapshots,
        "headline": headline_id(snapshots)
    }
