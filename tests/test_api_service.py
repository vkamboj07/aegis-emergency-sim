"""Production behaviour of the web service: health, headers, limits, error shapes."""
import unittest
from unittest import mock

try:
    from fastapi.testclient import TestClient
    from aegis.api import app as app_module
except ImportError:                     # the API extras are optional for the core tests
    app_module = None


@unittest.skipIf(app_module is None, "fastapi not installed")
class ApiServiceTest(unittest.TestCase):
    def setUp(self):
        self.client = TestClient(app_module.app)

    def _session(self):
        return self.client.post("/api/sessions").json()["state"]["session"]

    def test_healthz(self):
        res = self.client.get("/healthz")
        self.assertEqual(res.status_code, 200)
        self.assertEqual(res.json()["status"], "ok")

    def test_security_headers_on_page_and_api(self):
        for path in ("/", "/api/meta"):
            res = self.client.get(path)
            self.assertEqual(res.status_code, 200, path)
            self.assertEqual(res.headers["X-Content-Type-Options"], "nosniff")
            self.assertEqual(res.headers["X-Frame-Options"], "DENY")
            self.assertIn("default-src 'self'", res.headers["Content-Security-Policy"])
        self.assertEqual(self.client.get("/api/meta").headers["Cache-Control"], "no-store")

    def test_unknown_vehicle_is_422_not_404(self):
        # The page treats 404 as "session expired" and would discard the visitor's run.
        sid = self._session()
        for action in ("close-ahead", "breakdown"):
            res = self.client.post(f"/api/sessions/{sid}/vehicles/Nope/{action}")
            self.assertEqual(res.status_code, 422, action)

    def test_unknown_session_is_404(self):
        self.assertEqual(self.client.get("/api/sessions/nope/state").status_code, 404)

    def test_cloud_llm_is_off_unless_enabled(self):
        sid = self._session()
        with mock.patch.object(app_module, "build_scenario",
                               wraps=app_module.build_scenario) as spy:
            self.client.post(f"/api/sessions/{sid}/scenario",
                             json={"text": "nothing to see", "use_llm": True, "run": False})
        self.assertFalse(spy.call_args.kwargs["use_llm"])
        self.assertFalse(self.client.get("/api/meta").json()["cloud_llm"])

    def test_session_creation_is_rate_limited_per_client(self):
        limiter = app_module._RateLimiter(2)
        with mock.patch.object(app_module, "_session_limiter", limiter):
            codes = [self.client.post("/api/sessions").status_code for _ in range(3)]
        self.assertEqual(codes, [201, 201, 429])

    def test_session_cap_answers_503(self):
        store = app_module.SessionStore(max_sessions=0)
        with mock.patch.object(app_module, "store", store):
            self.assertEqual(self.client.post("/api/sessions").status_code, 503)

    def test_unhandled_errors_do_not_leak(self):
        client = TestClient(app_module.app, raise_server_exceptions=False)
        with mock.patch.object(app_module, "fairness_view", side_effect=RuntimeError("secret")):
            res = client.get("/api/fairness")
        self.assertEqual(res.status_code, 500)
        self.assertNotIn("secret", res.text)


if __name__ == "__main__":
    unittest.main()
