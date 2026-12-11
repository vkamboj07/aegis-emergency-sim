"""Natural-language text -> structured scenario (JSON) -> simulation event queue."""
import json

from aegis.core.environment.events import DEFAULT_SCENARIOS
from aegis.core.prompt_engine.llm import parse_with_llm
from aegis.core.prompt_engine.local_llm import _post, parse_with_local_llm
from aegis.core.prompt_engine.parser import parse


READERS = ("rules", "local")


def build_scenario(text, graph, use_llm=False, client=None, reader="rules", local_post=None):
    """Interpret `text`. reader="rules" uses the keyword parser; reader="local" asks the
    locally hosted model first and falls back to the rules if it is unavailable.
    The cloud fallback (use_llm) is only tried when nothing else found an event.
    Returns a scenario dict: {description, events, method, warnings}."""
    result = None
    if reader == "local":
        local = parse_with_local_llm(text, graph.nodes, set(graph.roads), post=local_post or _post)
        if local and local.events:
            result = local
    if result is None:
        result = parse(text, graph.nodes, set(graph.roads))
        if reader == "local":
            result.warnings.insert(0, "Local AI was not available, so the rules reader was used.")
    if not result.events and use_llm:
        llm = parse_with_llm(text, graph.nodes, set(graph.roads), client)
        if llm and llm.events:
            result = llm
        else:
            result.warnings.append("LLM fallback unavailable or found nothing.")
    return {"description": text.strip(), "events": result.events,
            "method": result.method, "warnings": result.warnings}


def schedule(sim, scenario, offset=None):
    """Queue a scenario's events on a simulation, starting `offset` hours from
    now (default: right now)."""
    sim.queue.load_events(scenario["events"], sim.now if offset is None else offset)


def save_scenario(name, scenario, path=DEFAULT_SCENARIOS):
    """Add a scenario to the scenarios file so `--analyze` and the runner can use it."""
    data = json.loads(path.read_text())
    data[name] = {"description": scenario["description"], "events": scenario["events"]}
    path.write_text(json.dumps(data, indent=2) + "\n")
