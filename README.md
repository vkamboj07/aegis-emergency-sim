# AEGIS: AI-based emergency response simulation

A multi-agent emergency response simulation for **Delhi and Gurugram**. Fire trucks, ambulances
and police leave a base at Connaught Place, drive **real road routes**, and recover when a road
closes under them. Built for CSE3705 (Artificial Intelligence).

[![Live demo](https://img.shields.io/badge/Live_demo-aegis--emergency--sim.onrender.com-46E3B7?logo=render&logoColor=white)](https://aegis-emergency-sim.onrender.com/)
[![CI](https://github.com/vkamboj07/aegis-emergency-sim/actions/workflows/ci.yml/badge.svg)](https://github.com/vkamboj07/aegis-emergency-sim/actions/workflows/ci.yml)

**Try it live: https://aegis-emergency-sim.onrender.com/**
(free hosting sleeps when idle, so the first visit can take about a minute to wake up)

## Run it

```powershell
pip install -r requirements.txt
python -m aegis.api            # then open http://localhost:8000
```

Set `PORT` to use another port. Map tiles and the Leaflet library load from the internet.
Without a connection the page still works, with a plain backdrop instead of the map.

Desktop window (Pygame, the 14-city model):

```powershell
python run_app.py              # or double-click run_app.bat
```

Command line:

```powershell
python main.py --explain Fire Jaipur 150       # which knowledge rules fire, with the proof
python main.py --fairness                        # response time per city (14-city model)
python main.py --analyze                         # benchmarks and charts for the report
python -m unittest discover -s tests             # all tests
```

## Deploy

The web service ships as a Docker image (only the API dependencies, non-root user, health check):

```powershell
docker build -t aegis .
docker run -p 8000:8000 aegis
```

**Render (free):** `render.yaml` is a Render Blueprint. In the Render dashboard choose
*New → Blueprint*, pick this repository, and apply. Render builds the Dockerfile, checks
`/healthz`, and redeploys on every push to `main`. Free instances sleep after 15 minutes idle,
so the first visit afterwards takes about a minute and open simulations start over.

Any other container host works too (Fly.io, Cloud Run, a VM). Settings are environment variables,
all listed in `.env.example`. The ones that matter:

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `8000` | port to listen on |
| `AEGIS_MAX_SESSIONS` | `50` | live simulations held at once; new ones get 503 past this |
| `AEGIS_SESSION_TTL_S` | `1800` | idle seconds before a simulation is dropped |
| `AEGIS_SESSION_CREATE_PER_MIN` | `10` | new simulations per client IP per minute (429 past this) |
| `AEGIS_FORWARDED_ALLOW_IPS` | `127.0.0.1` (`*` in the image) | proxies trusted for the client IP |
| `AEGIS_ALLOW_ORIGINS` | empty | extra origins allowed to call the API (CORS) |
| `AEGIS_ENABLE_DOCS` | `true` | serve `/docs` and `/openapi.json` |
| `AEGIS_ENABLE_CLOUD_LLM` | `false` | allow the Anthropic fallback; spends your credits per request |

Run **one process per instance**: simulations live in memory, so a second worker would not
know the first one's sessions. Scale by giving the instance more CPU, or run several instances
behind a load balancer with sticky sessions. `GET /healthz` reports status and session count.

The service sends security headers (CSP, `X-Frame-Options`, `nosniff`), gzips responses, logs
every request except routine state polls, and answers unexpected errors with a plain 500
without exposing internals. CI (`.github/workflows/ci.yml`) runs the tests and smoke-tests
the image on every push.

## Under the hood

Press **Under the hood** at the bottom of the map. One tab per course topic shows the technique
working on the live simulation:

- **Search and heuristics:** the four searches on the current trip, nodes searched, and whether
  the straight-line heuristic is admissible on every road.
- **Constraint satisfaction:** the incident-to-vehicle domains, and the assignment the solver chose.
- **Rules and logic:** which knowledge rules fire for the latest incident, with the backward-chaining
  proof, and the same rules as logic clauses.
- **Intelligent agents:** each vehicle's perceive → decide → act stage, and the PEAS description.
- **Planning:** how long each incident has waited and when the planner raises its severity.
- **Fuzzy urgency:** the membership curves, the rules that fire, and the defuzzified score.
- **Fairness:** response time from the base for each place in the network.

## Local AI scenario reader (optional)

The typed-emergency box has two readers: **Rules** (keyword patterns, always available) and
**Local AI**, a small open model running on this computer through [Ollama](https://ollama.com).
Nothing leaves the machine. Set it up once:

```powershell
ollama pull qwen2.5:3b
cd Aegis\aegis\core\prompt_engine
ollama create aegis-scenario -f Modelfile
```

If Ollama is not running, the page says so and the rules reader is used. The model's reply goes
through the same validator as the rules, so unknown places or bad values are dropped.

## What it does

- **Real roads.** The Delhi–Gurugram network has 17 landmarks and 32 roads. Each road is a real
  driving route with its true shape, so vehicles follow the road, not a straight line.
- **Four searches, one winner.** Every trip runs BFS, DFS, uniform-cost and A* on the network.
  The vehicle drives the shortest route; the others run alongside as ghosts.
- **Closures and U-turns.** A road can close while a vehicle is driving on it. The vehicle turns
  around, plans again from the junction it left, and takes the best route that is still open.
  Close the road under any driving vehicle with *Close road ahead*, or right-click a road on the map.
- **Breakdowns.** A broken-down vehicle stops for two hours; its incident goes back to the
  allocator, which sends the next free vehicle.
- **Priority.** Incidents are ranked by urgency (severity × people ÷ hours waiting) and assigned
  by a constraint solver (backtracking, forward checking, branch-and-bound).
- **Rules and escalation.** Knowledge rules (hospitals, fuel depots, tourist hubs) adjust priority;
  incidents left waiting gain severity.
- **Typed emergencies.** Describe an incident in plain English; the engine shows what it understood
  before you run it (`Preview`).

Random disruptions were removed on purpose: incidents, closures and breakdowns happen when you
or a scenario cause them.

## Data and attribution

`aegis/core/data/delhi_network.json` was built once by `scripts/build_delhi_network.py`. It takes
each road's distance and shape from **OSRM** (routing engine on **OpenStreetMap** data). The
application never calls a routing service at run time. Map tiles are © OpenStreetMap contributors.

The 14-city model (`aegis/core/data/cities.json`) is schematic: straight roads with distances
read from a map, used for the algorithm benchmark and the desktop window.

## Layout

```
aegis/core/     simulation: network, search, agents, CSP, rules, logic, fairness, prompt engine
aegis/api/      FastAPI service: sessions, commands, scenario preview, explanations
aegis/web/      browser control centre (map, panel)
aegis/desktop/  Pygame control centre (14-city model)
scripts/        one-off data build
tests/          unit and API tests
docs/           project page (GitHub Pages), PEAS description, responsible-AI note
```

## Limits

- Routing is over the landmarks in the network, not every street in Delhi.
- Travel is at a constant 60 km/h; there is no live traffic.
- The desktop window still shows the 14-city model.
- Generative AI topics (autoencoders, VAEs, GANs, transformers) are not built yet.
