"""The AEGIS web service: the simulation as JSON, plus the browser front end.

Shape of the thing
------------------
Every route that touches a simulation does the same three steps, in order:
hold the session's lock, bring its clock up to now, then act. Acting before
advancing would apply a command at a stale simulated time - an incident
reported "at t=3.0 h" when the run is really at t=4.2 h - and the CSP would
prioritise it against the wrong queue.

Routes are plain `def`, not `async def`, on purpose. The engine is synchronous
CPU work - the CSP does real backtracking search - so Starlette running each
call in its worker threadpool is exactly right; an `async def` would block the
event loop for every other visitor while one allocation ran.
"""
import json
import logging
import threading
import time
from collections import defaultdict, deque
from functools import lru_cache
from pathlib import Path

from fastapi import Body, FastAPI, HTTPException, Query, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.responses import JSONResponse
from fastapi.staticfiles import StaticFiles

from aegis import __version__
from aegis.api import serialize, settings
from aegis.api.schemas import BatchIn, ControlIn, DemoIn, IncidentIn, RoadIn, ScenarioIn
from aegis.api.sessions import SessionLimit, SessionStore
from aegis.core import clock
from aegis.core.ai.logic import explain, incident_facts
from aegis.core.insight import insight
from aegis.core.algorithms import ALGORITHMS
from aegis.core.environment.city import DELHI_DATA, CityGraph
from aegis.core.environment.events import DELHI_SCENARIOS
from aegis.core.prompt_engine import local_llm
from aegis.core.prompt_engine.parser import describe
from aegis.core.prompt_engine.scenario_generator import build_scenario, schedule
from aegis.core.simulation.engine import AVG_SPEED_KMH
from aegis.core.simulation.fairness import fairness_rows, summary

WEB_DIR = Path(__file__).resolve().parent.parent / "web"
INCIDENT_TYPES = ["Fire", "Accident", "Medical"]

log = logging.getLogger("aegis.api")

app = FastAPI(
    title="AEGIS",
    version=__version__,
    description="Multi-agent emergency response simulation: search, CSP allocation, "
                "knowledge rules and replanning, over the Delhi-Gurugram road network.",
    docs_url="/docs" if settings.ENABLE_DOCS else None,
    redoc_url="/redoc" if settings.ENABLE_DOCS else None,
    openapi_url="/openapi.json" if settings.ENABLE_DOCS else None,
)
store = SessionStore()

# The browser polls state several times a second; those payloads compress well.
app.add_middleware(GZipMiddleware, minimum_size=1024)

# Same-origin by default: the service serves its own front end, so no browser
# needs cross-origin access unless someone deliberately opens it up.
if settings.ALLOW_ORIGINS:
    app.add_middleware(CORSMiddleware, allow_origins=settings.ALLOW_ORIGINS,
                       allow_methods=["GET", "POST", "PUT", "DELETE"],
                       allow_headers=["Content-Type"])

# The front end loads Leaflet from cdnjs and map tiles from OpenStreetMap; nothing else
# leaves the origin. Inline styles are needed by Leaflet and by the lab view's markup.
CSP = "; ".join([
    "default-src 'self'",
    "script-src 'self' https://cdnjs.cloudflare.com",
    "style-src 'self' 'unsafe-inline' https://cdnjs.cloudflare.com",
    "img-src 'self' data: https://*.tile.openstreetmap.org https://tile.openstreetmap.org "
    "https://cdnjs.cloudflare.com",
    "connect-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "frame-ancestors 'none'",
])
SECURITY_HEADERS = {
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "strict-origin-when-cross-origin",
    "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
}
_DOCS_PATHS = ("/docs", "/redoc", "/openapi.json")    # Swagger UI needs its own CDN + inline JS


@app.middleware("http")
async def _harden_and_log(request: Request, call_next):
    started = time.perf_counter()
    response = await call_next(request)
    for name, value in SECURITY_HEADERS.items():
        response.headers.setdefault(name, value)
    if not request.url.path.startswith(_DOCS_PATHS):
        response.headers.setdefault("Content-Security-Policy", CSP)
    if request.url.path.startswith("/api/"):
        response.headers.setdefault("Cache-Control", "no-store")
    elapsed_ms = (time.perf_counter() - started) * 1000
    # State polls are the bulk of traffic; keep them out of the log unless they are slow.
    if response.status_code >= 400 or elapsed_ms > 500 or not request.url.path.endswith("/state"):
        log.info("%s %s -> %d (%.0f ms)", request.method, request.url.path,
                 response.status_code, elapsed_ms)
    return response


@app.exception_handler(Exception)
def _unhandled(request: Request, exc: Exception):
    """Log the traceback; never leak it to the client."""
    log.error("unhandled error on %s %s", request.method, request.url.path, exc_info=exc)
    return JSONResponse({"detail": "internal error"}, status_code=500)


class _RateLimiter:
    """Sliding one-minute window per key. In memory, which matches the single-process
    session store: the hard cap on sessions is the real guard, this just stops one
    client from taking every slot."""

    def __init__(self, per_minute):
        self.per_minute = per_minute
        self._hits = defaultdict(deque)
        self._lock = threading.Lock()

    def allow(self, key):
        if self.per_minute <= 0:
            return True
        now = time.monotonic()
        with self._lock:
            hits = self._hits[key]
            while hits and now - hits[0] > 60:
                hits.popleft()
            if len(hits) >= self.per_minute:
                return False
            hits.append(now)
            if len(self._hits) > 10_000:             # bound memory: forget idle clients
                for k in [k for k, v in self._hits.items() if not v or now - v[-1] > 60]:
                    del self._hits[k]
            return True


_session_limiter = _RateLimiter(settings.SESSION_CREATE_PER_MIN)


# ---- helpers -----------------------------------------------------------
def _session(session_id):
    session = store.get(session_id)
    if session is None:
        # 404 is the signal the client watches for: its run has expired or the
        # instance restarted, so it should create a new session and carry on.
        raise HTTPException(404, "no such session; create a new one")
    return session


def _city(session, name):
    if name not in session.graph.coords:
        raise HTTPException(422, f"unknown city: {name}")
    return name


def _road(session, a, b):
    road = session.graph.road(a, b)
    if road is None:
        raise HTTPException(422, f"no road between {a} and {b}")
    return road


def _incident_args(session, item):
    if item.kind not in INCIDENT_TYPES:
        raise HTTPException(422, f"unknown incident type: {item.kind}")
    return dict(kind=item.kind, location=_city(session, item.location),
                severity=item.severity, people=item.people)


def _state(session, since=0):
    return serialize.state_payload(session, since)


# ---- service -----------------------------------------------------------
@app.get("/healthz", tags=["service"])
def healthz():
    """Liveness and capacity, for a load balancer or an uptime check."""
    return {"status": "ok", "version": __version__, **store.stats()}


@lru_cache(maxsize=1)
def _scenarios():
    return json.loads(DELHI_SCENARIOS.read_text(encoding="utf-8"))


@app.get("/api/meta", tags=["service"])
def meta():
    """What the front end needs to build its controls."""
    scenarios = _scenarios()
    return {
        "version": __version__,
        "incident_types": INCIDENT_TYPES,
        "speeds": clock.SPEEDS,
        "default_speed": clock.DEFAULT_SPEED,
        "avg_speed_kmh": AVG_SPEED_KMH,
        "algorithms": list(ALGORITHMS),
        "cloud_llm": settings.ENABLE_CLOUD_LLM,
        "scenarios": [{"name": k, "description": v.get("description", "")}
                      for k, v in scenarios.items()],
    }


# ---- sessions ----------------------------------------------------------
@app.post("/api/sessions", status_code=201, tags=["session"])
def create_session(request: Request):
    """Start a new run. The map is returned with it, since it never changes."""
    client = request.client.host if request.client else "unknown"
    if not _session_limiter.allow(client):
        raise HTTPException(429, "too many new simulations from this address; wait a minute",
                            headers={"Retry-After": "60"})
    try:
        session = store.create()
    except SessionLimit as e:
        raise HTTPException(503, f"{e}; try again in a few minutes")
    return {"map": serialize.map_payload(session.graph, session.proj),
            "state": _state(session)}


@app.delete("/api/sessions/{session_id}", tags=["session"])
def delete_session(session_id: str):
    return {"dropped": store.drop(session_id)}


@app.get("/api/sessions/{session_id}/map", tags=["session"])
def get_map(session_id: str):
    session = _session(session_id)
    return serialize.map_payload(session.graph, session.proj)


@app.get("/api/sessions/{session_id}/state", tags=["session"])
def get_state(session_id: str,
              since: int = Query(0, description="records already seen; -1 for none")):
    """Advance the clock to now and return the current state.

    This is the only thing the browser polls, and the only thing that makes
    simulated time pass.
    """
    session = _session(session_id)
    with session.lock:
        session.advance()
        return _state(session, since)


@app.post("/api/sessions/{session_id}/reset", tags=["session"])
def reset(session_id: str):
    session = _session(session_id)
    with session.lock:
        session.reset()
        return _state(session, -1)


# ---- commands ----------------------------------------------------------
@app.post("/api/sessions/{session_id}/incidents", tags=["command"])
def report_incident(session_id: str, item: IncidentIn):
    """Report one incident now: rules fire, then the CSP allocates."""
    session = _session(session_id)
    with session.lock:
        session.advance()
        args = _incident_args(session, item)
        inc = session.sim.report(**args)
        return {"incident": inc.id, "state": _state(session)}


@app.post("/api/sessions/{session_id}/incidents/batch", tags=["command"])
def report_batch(session_id: str, batch: BatchIn):
    """Report several incidents at the same simulated moment."""
    session = _session(session_id)
    with session.lock:
        session.advance()
        args = [_incident_args(session, item) for item in batch.items]
        incidents = session.sim.report_batch(args)
        session.batch = []
        return {"incidents": [i.id for i in incidents], "state": _state(session)}


@app.put("/api/sessions/{session_id}/batch", tags=["command"])
def stage_batch(session_id: str, batch: BatchIn = Body(None)):
    """Hold incidents on the server so a reconnecting page keeps its staging list."""
    session = _session(session_id)
    with session.lock:
        items = [] if batch is None else [_incident_args(session, i) for i in batch.items]
        session.batch = items
        return {"batch": session.batch}


@app.post("/api/sessions/{session_id}/roads", tags=["command"])
def set_road(session_id: str, item: RoadIn):
    """Close or reopen a road; omit `closed` to toggle it."""
    session = _session(session_id)
    with session.lock:
        session.advance()
        road = _road(session, item.a, item.b)
        closed = (not road.closed) if item.closed is None else item.closed
        session.sim.set_road(road.a, road.b, closed)
        return {"road": sorted(road.key), "closed": road.closed, "state": _state(session)}


@app.post("/api/sessions/{session_id}/vehicles/{name}/breakdown", tags=["command"])
def break_down(session_id: str, name: str):
    """Break a driving vehicle down: its incident goes back to the CSP."""
    session = _session(session_id)
    with session.lock:
        session.advance()
        if session.sim.vehicle(name) is None:
            raise HTTPException(422, f"unknown vehicle: {name}")
        ok = session.sim.break_down(name)
        return {"broken": ok, "state": _state(session)}


@app.post("/api/sessions/{session_id}/control", tags=["command"])
def control(session_id: str, item: ControlIn):
    """Pause or change the speed of the run."""
    session = _session(session_id)
    with session.lock:
        if item.speed is not None:
            session.set_speed(item.speed)
        if item.paused is not None:
            session.set_paused(item.paused)
        return _state(session)


@app.post("/api/sessions/{session_id}/vehicles/{name}/close-ahead", tags=["command"])
def close_ahead(session_id: str, name: str):
    """A road closes under a driving vehicle: it turns around and plans again."""
    session = _session(session_id)
    with session.lock:
        session.advance()
        if session.sim.vehicle(name) is None:
            # Not 404: the page reads 404 as "session expired" and would throw the run away.
            raise HTTPException(422, f"unknown vehicle: {name}")
        session.sim.close_road_ahead(name)
        return _state(session)


@app.post("/api/sessions/{session_id}/demo", tags=["command"])
def demo(session_id: str, item: DemoIn):
    """Queue a scripted scenario from the scenarios file."""
    session = _session(session_id)
    with session.lock:
        session.advance()
        try:
            if item.reset:
                session.reset()
            scenario = session.sim.queue.load_scenario(item.name, path=session.scenarios_path)
        except KeyError:
            raise HTTPException(422, f"unknown scenario: {item.name}")
        session.paused = False
        session.sim.note(f"DEMO: {scenario['description']}")
        return {"scenario": item.name, "state": _state(session, -1 if item.reset else 0)}


@app.get("/api/llm/status", tags=["service"])
def llm_status():
    """Whether the local scenario model is running and installed. Never raises."""
    return local_llm.status()


@app.post("/api/sessions/{session_id}/scenario", tags=["command"])
def scenario(session_id: str, item: ScenarioIn):
    """Interpret a plain-English scenario and, by default, queue its events."""
    session = _session(session_id)
    with session.lock:
        session.advance()
        use_llm = item.use_llm and settings.ENABLE_CLOUD_LLM
        parsed = build_scenario(item.text, session.graph, use_llm=use_llm, reader=item.reader)
        if item.run and parsed["events"]:
            schedule(session.sim, parsed)
            session.sim.note("Prompt engine queued: "
                             + "; ".join(describe(e) for e in parsed["events"]))
        elif item.run:
            session.sim.note("Prompt engine: could not interpret that scenario.")
        for warning in parsed["warnings"]:
            session.sim.note(f"Prompt engine: {warning}")
        return {"scenario": {**parsed, "described": [describe(e) for e in parsed["events"]]},
                "state": _state(session)}


# ---- read-only analysis ------------------------------------------------
@app.get("/api/sessions/{session_id}/compare", tags=["analysis"])
def compare(session_id: str, start: str, goal: str):
    """Every algorithm's route for one trip, on this session's current graph."""
    session = _session(session_id)
    _city(session, start)
    _city(session, goal)
    with session.lock:
        rows = []
        for name, search in ALGORITHMS.items():
            path, cost, expanded, secs = search(session.graph, start, goal)
            rows.append({"algorithm": name, "path": path,
                         "distance_km": round(cost, 1) if path else None,
                         "hours": round(cost / AVG_SPEED_KMH, 2) if path else None,
                         "nodes_expanded": expanded, "search_ms": round(secs * 1000, 3),
                         "reachable": bool(path)})
        return {"start": start, "goal": goal, "rows": rows}


@app.get("/api/sessions/{session_id}/insight", tags=["analysis"])
def insight_view(session_id: str):
    """What each course topic is doing right now, for the 'Under the hood' view."""
    session = _session(session_id)
    with session.lock:
        session.advance()
        return insight(session.sim, fairness=fairness_view())


@app.get("/api/sessions/{session_id}/explain", tags=["analysis"])
def explain_rules(session_id: str, kind: str, city: str, people: int = Query(10, ge=1)):
    """Which knowledge rules fire for an incident, with the backward-chaining proof."""
    session = _session(session_id)
    _city(session, city)
    if kind not in INCIDENT_TYPES:
        raise HTTPException(422, f"unknown incident type: {kind}")
    facts = incident_facts(kind, session.graph.tags[city], people)
    return {"kind": kind, "city": city, "people": people,
            "facts": sorted(facts),
            "rules": [{"name": name, "fires": proof is not None, "proof": proof or []}
                      for name, proof in explain(facts).items()]}


_fairness_result = {}


def fairness_view():
    """Response time per city for one standard incident (computed once per process)."""
    if not _fairness_result:
        rows = fairness_rows(CityGraph.load(DELHI_DATA))
        _fairness_result.update(rows=rows, summary=summary(rows))
    return _fairness_result


@app.get("/api/fairness", tags=["analysis"])
def fairness():
    return fairness_view()


@app.exception_handler(SessionLimit)
def _limit_handler(_request, exc):
    return JSONResponse({"detail": str(exc)}, status_code=503)


# ---- front end ---------------------------------------------------------
# Mounted last and at the root, so every API route above is matched first and
# the browser control centre is served from the same origin as the API it calls
# - no CORS, no second deployment, one URL to hand out.
if WEB_DIR.is_dir():
    app.mount("/", StaticFiles(directory=WEB_DIR, html=True), name="web")
