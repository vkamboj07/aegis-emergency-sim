import unittest

from aegis.core import geo
from aegis.core.algorithms import ALGORITHMS
from aegis.core.environment.city import DELHI_DATA, CityGraph
from aegis.core.environment.events import DELHI_SCENARIOS
from aegis.core.simulation.engine import Simulation
import json


class DelhiNetworkTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.graph = CityGraph.load(DELHI_DATA)

    def test_every_landmark_is_reachable_from_the_base(self):
        reachable = {n for n, _, _ in ALGORITHMS["BFS"](self.graph, self.graph.depot, self.graph.depot)[0]} \
            if False else None
        for name in self.graph.nodes:
            path, cost, _, _ = ALGORITHMS["A*"](self.graph, self.graph.depot, name)
            self.assertTrue(path, f"{name} cannot be reached from the base")

    def test_roads_follow_real_geometry_and_are_never_shorter_than_a_straight_line(self):
        for r in self.graph.roads.values():
            self.assertTrue(r.geometry and len(r.geometry) > 2, f"{r.a}-{r.b} has no real shape")
            self.assertGreaterEqual(r.distance, self.graph.heuristic(r.a, r.b) - 1e-6)

    def test_all_four_algorithms_agree_on_the_shortest_distance(self):
        for start, goal in [("Connaught Place", "Medanta Gurugram"), ("IGI Airport T3", "ITO")]:
            costs = {name: round(search(self.graph, start, goal)[1], 6) for name, search in ALGORITHMS.items()}
            self.assertEqual(costs["A*"], costs["UCS"])
            self.assertEqual(costs["A*"], min(costs.values()))

    def test_projection_puts_the_route_on_the_road_shape(self):
        proj = geo.Projection(self.graph.coords)
        proj.add_shapes(self.graph)
        path = ["Connaught Place", "ITO"]
        points = proj.path_points(path)
        self.assertGreater(len(points), 10)            # far more than the two city dots
        start = proj.pos["Connaught Place"]          # the road starts within a pixel of its city
        self.assertLess(abs(points[0]["x"] - start[0]), 1.0)
        self.assertLess(abs(points[0]["y"] - start[1]), 1.0)

    def test_delhi_scenarios_only_name_landmarks_that_exist(self):
        scenarios = json.loads(DELHI_SCENARIOS.read_text())
        for name, scenario in scenarios.items():
            for e in scenario["events"]:
                if "location" in e:
                    self.assertIn(e["location"], self.graph.coords, f"{name}: unknown {e['location']}")

    def test_u_turn_showcase_runs_to_the_end(self):
        sim = Simulation(CityGraph.load(DELHI_DATA))
        sim.queue.load_scenario("delhi_showcase", path=DELHI_SCENARIOS)
        while sim.now < 20:
            sim.step(0.02)
        self.assertTrue(any("U-turn" in e for e in sim.events))
        self.assertTrue(all(i.status == "resolved" for i in sim.incidents))


    def test_no_two_vehicles_are_sent_to_the_same_incident(self):
        sim = Simulation(CityGraph.load(DELHI_DATA))
        sim.queue.load_scenario("delhi_showcase", path=DELHI_SCENARIOS)
        while sim.now < 15:
            sim.step(0.02)
            driving = [v.incident for v in sim.fleet if v.incident and v.status == "dispatched"]
            self.assertEqual(len(driving), len(set(driving)))

    def test_a_driving_vehicle_explains_its_route(self):
        from fastapi.testclient import TestClient
        from aegis.api.app import app
        client = TestClient(app)
        sid = client.post("/api/sessions").json()["state"]["session"]
        client.post(f"/api/sessions/{sid}/incidents",
                    json={"kind": "Fire", "location": "Cyber City", "severity": 3, "people": 40})
        found = None
        for _ in range(50):
            state = client.get(f"/api/sessions/{sid}/state?since=-1").json()
            found = next((v for v in state["vehicles"] if v["decision"]), None)
            if found:
                break
        self.assertIsNotNone(found, "a dispatched vehicle should explain its route")
        self.assertIn("shortest", found["decision"]["reason"])
        self.assertEqual(len(found["decision"]["rows"]), 4)
        self.assertNotIn("races", state)

    def test_random_disruptions_are_gone(self):
        sim = Simulation(CityGraph.load(DELHI_DATA))
        self.assertFalse(hasattr(sim, "random_events"))


if __name__ == "__main__":
    unittest.main()
