import json
import unittest

from aegis.core.environment.city import CityGraph
from aegis.core.prompt_engine import local_llm
from aegis.core.prompt_engine.scenario_generator import build_scenario

GRAPH = CityGraph.load()


def reply(events):
    return {"message": {"content": json.dumps({"events": events})}}


def down(*args):
    raise OSError("connection refused")


class LocalModelTests(unittest.TestCase):
    def test_a_good_reply_becomes_validated_events(self):
        fake = lambda url, payload, timeout: reply([
            {"time": 0, "type": "new_incident", "incident_type": "Fire", "location": "Jaipur",
             "severity": 4, "people": 200},
            {"time": 1, "type": "new_incident", "incident_type": "Fire", "location": "Atlantis",
             "severity": 3, "people": 10},             # unknown city: must be dropped
        ])
        result = local_llm.parse_with_local_llm("fire in Jaipur", GRAPH.nodes, set(GRAPH.roads), post=fake)
        self.assertEqual(result.method, "local-llm")
        self.assertEqual([e["location"] for e in result.events], ["Jaipur"])
        self.assertTrue(result.warnings)

    def test_unreachable_model_gives_none(self):
        self.assertIsNone(local_llm.parse_with_local_llm("x", GRAPH.nodes, set(GRAPH.roads), post=down))

    def test_unusable_reply_gives_none(self):
        fake = lambda url, payload, timeout: {"message": {"content": "I cannot help with that."}}
        self.assertIsNone(local_llm.parse_with_local_llm("x", GRAPH.nodes, set(GRAPH.roads), post=fake))

    def test_reader_falls_back_to_rules_when_the_model_is_down(self):
        scenario = build_scenario("Fire at Jaipur, 50 people", GRAPH, reader="local", local_post=down)
        self.assertEqual(scenario["method"], "rules")
        self.assertTrue(any("Local AI was not available" in w for w in scenario["warnings"]))
        self.assertEqual(scenario["events"][0]["location"], "Jaipur")

    def test_status_reports_when_the_model_is_not_running(self):
        self.assertFalse(local_llm.status(get=down)["available"])

    def test_status_reports_whether_our_model_is_installed(self):
        installed = lambda url, timeout: {"models": [{"name": "aegis-scenario:latest"}]}
        self.assertTrue(local_llm.status(get=installed)["ready"])
        other = lambda url, timeout: {"models": [{"name": "llama3:8b"}]}
        status = local_llm.status(get=other)
        self.assertTrue(status["available"])
        self.assertFalse(status["ready"])


if __name__ == "__main__":
    unittest.main()
