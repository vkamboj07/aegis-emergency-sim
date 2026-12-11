"""A locally hosted language model as the scenario reader (Ollama).

Ollama runs an open model on this computer and exposes it on http://localhost:11434.
Nothing leaves the machine. The model is customised with a Modelfile (see
`Modelfile` next to this file), so the project owns the model it uses.

The model only *reads* text. Its reply is checked by the same validator as the rules
reader, so unknown cities, missing roads and bad values are dropped. If the model is
not running, not installed, or replies with something that is not a scenario, the
caller falls back to the rules reader and the page says so.
"""
import json
import os
import urllib.request

from aegis.core.prompt_engine.llm import SYSTEM, _extract_json
from aegis.core.prompt_engine.parser import INCIDENT_TYPES, ParseResult, validate_events

URL = os.environ.get("AEGIS_LLM_URL", "http://localhost:11434")
MODEL = os.environ.get("AEGIS_LLM_MODEL", "aegis-scenario")
TIMEOUT_S = 25


def _post(url, payload, timeout):
    req = urllib.request.Request(url, data=json.dumps(payload).encode(),
                                 headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.load(resp)


def _get(url, timeout):
    with urllib.request.urlopen(url, timeout=timeout) as resp:
        return json.load(resp)


def status(url=URL, model=MODEL, get=_get):
    """Is the local model running, and is our model installed? Never raises."""
    try:
        names = [m["name"] for m in get(f"{url}/api/tags", 2).get("models", [])]
    except Exception:                 # not running, or not reachable
        return {"available": False, "model": model, "ready": False,
                "message": "Local AI is not running. Start Ollama; until then the rules reader is used."}
    ready = any(n == model or n == f"{model}:latest" or n.startswith(f"{model}:") for n in names)
    message = (f"Local AI ready ({model})." if ready else
               f"Ollama is running, but the model '{model}' is not installed yet (see the Modelfile).")
    return {"available": True, "model": model, "ready": ready, "message": message}


def parse_with_local_llm(text, cities, roads, url=URL, model=MODEL, post=_post):
    """A ParseResult from the local model, or None if it is unavailable or its reply is unusable.
    `roads` is a set of frozenset({a, b}); `post` is injectable for tests."""
    edges = sorted("-".join(sorted(r)) for r in roads)
    system = SYSTEM.format(types=", ".join(INCIDENT_TYPES), cities=", ".join(cities),
                           roads=", ".join(edges))
    try:
        reply = post(f"{url}/api/chat", {
            "model": model, "stream": False, "format": "json", "options": {"temperature": 0},
            "messages": [{"role": "system", "content": system}, {"role": "user", "content": text}],
        }, TIMEOUT_S)
        data = _extract_json(reply["message"]["content"])
        if not isinstance(data, dict) or not isinstance(data.get("events"), list):
            return None
    except Exception:                 # any failure means "not available", never a crash
        return None
    events, warnings = validate_events(data["events"], cities, roads)
    return ParseResult(events, warnings, method="local-llm")
