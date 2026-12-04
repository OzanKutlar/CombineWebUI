"""Per-model Copilot AI credit rates: validation and the stored shape.

Rates are credits per CREDIT_UNIT tokens, the unit GitHub publishes them in,
with one credit worth $0.01. Each model has three: uncached input, cached
input and output.
"""
import math

from src.config import logger

CREDIT_UNIT = 1000000
MAX_CREDIT_RATE = 1000000.0
MAX_CREDITED_MODELS = 5000
MAX_MODEL_ID_CHARS = 300
RATE_FIELDS = ("input", "cached_input", "output")


def clean_rate(value):
    """A rate as a float from 0 to MAX_CREDIT_RATE. Missing or blank means 0."""
    if value is None or value == "":
        return 0.0
    if isinstance(value, bool):
        raise ValueError("a credit rate must be a number, not true or false")
    try:
        rate = float(value)
    except (TypeError, ValueError) as e:
        raise ValueError(f"{value!r} is not a number") from e
    if not math.isfinite(rate) or rate < 0:
        raise ValueError(f"{value!r} is not zero or a positive number")
    if rate > MAX_CREDIT_RATE:
        raise ValueError(f"{value!r} is above the {MAX_CREDIT_RATE:g} limit")
    return rate


def clean_entry(entry):
    """The three rates of one model, or None when all of them are zero."""
    if not isinstance(entry, dict):
        raise ValueError("the rates must be an object")
    rates = {field: clean_rate(entry.get(field)) for field in RATE_FIELDS}
    if all(rate == 0 for rate in rates.values()):
        return None
    return rates


def clean_model_id(model_id):
    text = model_id.strip() if isinstance(model_id, str) else ""
    if not text or len(text) > MAX_MODEL_ID_CHARS:
        raise ValueError(f"invalid model id {model_id!r}")
    return text


def clean_credit_map(models):
    """Validated {model_id: rates}. Raises ValueError naming the first bad entry."""
    if not isinstance(models, dict):
        raise ValueError("credit rates must be an object keyed by model id")
    if len(models) > MAX_CREDITED_MODELS:
        raise ValueError(f"at most {MAX_CREDITED_MODELS} models can have credit rates")
    clean = {}
    for model_id, entry in models.items():
        key = clean_model_id(model_id)
        try:
            rates = clean_entry(entry)
        except ValueError as e:
            raise ValueError(f"{key}: {e}") from e
        if rates is not None:
            clean[key] = rates
    return clean


def _stored_models(settings):
    raw = settings.get("model_credits") if isinstance(settings, dict) else None
    models = raw.get("models") if isinstance(raw, dict) else None
    return models if isinstance(models, dict) else {}


def credit_config(settings):
    """The saved rates, re-validated. A hand-edited bad entry is logged and skipped."""
    clean = {}
    for model_id, entry in list(_stored_models(settings).items())[:MAX_CREDITED_MODELS]:
        try:
            key = clean_model_id(model_id)
            rates = clean_entry(entry)
        except ValueError as e:
            logger.warn(f"Ignoring the saved credit rates for {model_id!r}: {e}")
            continue
        if rates is not None:
            clean[key] = rates
    return {"unit": CREDIT_UNIT, "models": clean}
