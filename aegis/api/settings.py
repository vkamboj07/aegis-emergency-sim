"""Service configuration, read once from the environment.

Every knob has a default that is safe on a public URL; `.env.example` lists them all.
"""
import os


def _flag(name, default=False):
    value = os.environ.get(name)
    if value is None:
        return default
    return value.strip().lower() in ("1", "true", "yes", "on")


def _list(name):
    return [v.strip() for v in os.environ.get(name, "").split(",") if v.strip()]


# Cross-origin access. Empty = same-origin only (the service serves its own front end).
ALLOW_ORIGINS = _list("AEGIS_ALLOW_ORIGINS")

# The cloud LLM fallback spends the operator's Anthropic credits on every request that asks
# for it, so a public instance must opt in explicitly.
ENABLE_CLOUD_LLM = _flag("AEGIS_ENABLE_CLOUD_LLM")

# Interactive API docs (/docs, /redoc, /openapi.json).
ENABLE_DOCS = _flag("AEGIS_ENABLE_DOCS", default=True)

# New sessions one client IP may create per minute (0 disables the limit).
SESSION_CREATE_PER_MIN = int(os.environ.get("AEGIS_SESSION_CREATE_PER_MIN", "10"))

LOG_LEVEL = os.environ.get("AEGIS_LOG_LEVEL", "info").lower()
