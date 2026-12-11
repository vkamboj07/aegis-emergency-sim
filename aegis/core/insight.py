"""What each course topic is doing right now, as plain data for the 'Under the hood' view.

Everything here is read from the live simulation; nothing is pre-written. The web page
draws it: one tab per topic, so a teacher can see the technique working while the
simulation runs.
"""
from aegis.core import geo
from aegis.core.ai.heuristics import INPUTS, fuzzy_urgency, urgency
from aegis.core.ai.logic import RULE_CLAUSES, explain, incident_facts
from aegis.core.algorithms import ALGORITHMS
from aegis.core.ai.routing import PREFERENCE
from aegis.core.ai.planning import ESCALATE_EVERY_H as ESCALATION_H

PEAS = [
    ("Vehicle agent", "reach and resolve incidents quickly; avoid closed roads",
     "drive, switch route, turn back, stop on scene, return to base", "own status, roads on its route, its job"),
    ("Allocator (CSP)", "serve the most urgent incidents first, with least travel",
     "assign a free vehicle to an incident, or leave it waiting", "urgency scores, free vehicles, compatibility"),
    ("Rule engine", "apply domain facts once per incident",
     "raise severity or people affected", "incident fields, facility tags of the city"),
    ("Planner", "keep long-waiting incidents from being forgotten",
     "raise severity by one (up to 5) and re-allocate", "time reported, current time"),
]

STAGES = {"idle": "Idle", "dispatched": "Driving to job", "on_scene": "On scene",
          "returning": "Returning to base", "broken": "Broken down"}


def _curve(fn, lo, hi, steps=60):
    xs = [lo + (hi - lo) * i / steps for i in range(steps + 1)]
    return {"x": [round(x, 3) for x in xs], "y": [round(fn(x), 3) for x in xs]}


def _search(sim):
    """The four searches on the trip the latest vehicle is making, or a sample trip."""
    graph = sim.graph
    race = sim.races[-1] if sim.races else None
    goal = race.destination if race and race.destination else (
        sim.incidents[-1].location if sim.incidents else "Medanta Gurugram")
    start = sim.depot
    rows = []
    for name in PREFERENCE:
        if name not in ALGORITHMS:
            continue
        path, cost, expanded, secs = ALGORITHMS[name](graph, start, goal)
        rows.append({"algorithm": name, "distance_km": round(cost, 1) if path else None,
                     "nodes": expanded, "hops": max(0, len(path) - 1), "reachable": bool(path)})
    ratios = [r.distance / graph.heuristic(r.a, r.b) for r in graph.roads.values()
              if graph.heuristic(r.a, r.b) > 0]
    return {"start": start, "goal": goal, "rows": rows,
            "heuristic": {"roads": len(ratios), "admissible": sum(x >= 1 - 1e-6 for x in ratios),
                          "min_ratio": round(min(ratios), 3) if ratios else None}}


def _csp(sim):
    view = sim.csp_view
    if not view:
        return None
    by_id = {i.id: i for i in sim.incidents}
    incidents = [{"id": iid, "type": by_id[iid].type, "location": by_id[iid].location,
                  "urgency": round(view["weights"][iid], 1)}
                 for iid in view["weights"] if iid in by_id]
    alloc = sim.allocation
    return {"time": round(view["time"], 2), "incidents": incidents,
            "vehicles": [v.name for v in sim.fleet],
            "domains": {str(k): v for k, v in view["domains"].items()},
            "assignment": {str(k): v for k, v in (alloc.assignment.items() if alloc else [])},
            "nodes": alloc.nodes if alloc else 0, "pruned": alloc.pruned if alloc else 0}


def _rules(sim):
    if not sim.incidents:
        return None
    inc = sim.incidents[-1]
    facts = incident_facts(inc.type, sim.graph.tags.get(inc.location, ()), inc.people_affected)
    proofs = explain(facts)
    return {"incident": {"id": inc.id, "type": inc.type, "location": inc.location,
                         "people": inc.people_affected, "severity": inc.severity},
            "facts": sorted(facts),
            "rules": [{"name": n, "fires": p is not None, "proof": p or [],
                       "clause": f"{n} <= {' AND '.join(b) if b else 'true'}"}
                      for (n, b) in RULE_CLAUSES for p in [proofs[n]]],
            "fired_in_engine": sorted(inc.fired),
            "clauses": [f"{head} <= {', '.join(body)}" for head, body in RULE_CLAUSES]}


def _agents(sim):
    out = []
    for v in sim.fleet:
        blocked = any(sim.graph.road(a, b).closed for a, b in zip(v.path[v.seg:], v.path[v.seg + 1:])) \
            if v.moving and v.path else False
        out.append({"name": v.name, "kind": v.kind, "status": v.status,
                    "stage": STAGES.get(v.status, v.status), "moving": v.moving,
                    "algorithm": v.algorithm, "replans": v.replans, "backtrack": v.backtrack,
                    "incident": v.incident, "target": v.target, "location": v.location,
                    "remaining_km": round(geo.remaining_km(sim.graph, v), 1),
                    "perceive_road_closed_ahead": blocked})
    return out


def _planning(sim):
    out = []
    for inc in sim.incidents:
        open_ = inc.status != "resolved"
        waited = (sim.now if open_ else inc.time_resolved) - inc.time_reported
        next_in = None
        if open_ and inc.severity < 5:
            next_in = round(max(0.0, ESCALATION_H - (sim.now - inc.escalated_at)), 2)
        out.append({"id": inc.id, "type": inc.type, "location": inc.location, "status": inc.status,
                    "severity": inc.severity, "waited_h": round(waited, 2),
                    "raised": inc.escalated_at > inc.time_reported, "next_escalation_h": next_in})
    return out


def _fuzzy(sim):
    open_ = sim.ranked()
    inc = open_[0] if open_ else (sim.incidents[-1] if sim.incidents else None)
    curves = {name: {cat: _curve(fn, *RANGE[name]) for cat, fn in cats.items()}
              for name, cats in INPUTS.items()}
    if inc is None:
        return {"curves": curves, "incident": None}
    result = fuzzy_urgency(inc, sim.now)
    return {"curves": curves, "incident": {"id": inc.id, "type": inc.type, "location": inc.location},
            "values": {"severity": inc.severity, "people": inc.people_affected,
                       "wait": round(max(0.0, sim.now - inc.time_reported), 2)},
            "memberships": result.memberships, "firing": [list(f) for f in result.firing],
            "outputs": result.outputs, "score": result.score}


RANGE = {"severity": (1, 5), "people": (0, 600), "wait": (0, 10)}


def insight(sim, fairness=None):
    return {
        "time": round(sim.now, 2),
        "search": _search(sim),
        "csp": _csp(sim),
        "rules": _rules(sim),
        "agents": _agents(sim),
        "peas": [{"agent": a, "performance": p, "actuators": act, "sensors": s} for a, p, act, s in PEAS],
        "planning": _planning(sim),
        "fuzzy": _fuzzy(sim),
        "fairness": fairness,
        "urgency": {i.id: round(urgency(i, sim.now), 1) for i in sim.incidents},
    }
