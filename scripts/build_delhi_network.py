"""Build the Delhi-Gurugram road network from real routing data.

Run once, by hand. The output is committed as aegis/core/data/delhi_network.json, so the
application itself never calls a routing service.

    python scripts/build_delhi_network.py

Each landmark is a node. Each node is joined to its three nearest neighbours, and every
joining road is asked for as a real driving route from OSRM (the open routing engine built on
OpenStreetMap data). The route's distance and its road geometry are stored, so the edge is a
real road, not a straight line.

OSRM's public demo server is for light use only, so the script makes one request per road,
pauses between requests and identifies itself with a User-Agent.
"""
import json
import math
import time
import urllib.request
from pathlib import Path

OUT = Path(__file__).resolve().parent.parent / "aegis" / "core" / "data" / "delhi_network.json"
OSRM = "https://router.project-osrm.org/route/v1/driving/{a};{b}?overview=full&geometries=geojson"
USER_AGENT = "AegisStudentProject/1.0 (course project)"
NEIGHBOURS = 3
PAUSE_S = 1.2
MAX_POINTS = 150            # geometry is thinned to about this many points per road

# name: (lat, lon, tags). The first node is the AEGIS base.
NODES = {
    "Connaught Place": (28.6315, 77.2167, []),
    "ITO": (28.6280, 77.2480, []),
    "India Gate": (28.6129, 77.2295, ["tourist_hub"]),
    "AIIMS": (28.5672, 77.2100, ["hospital"]),
    "Saket Max Hospital": (28.5275, 77.2170, ["hospital"]),
    "Nehru Place": (28.5494, 77.2519, []),
    "Ashram": (28.5795, 77.2600, []),
    "Qutub Minar": (28.5244, 77.1855, ["tourist_hub"]),
    "Dhaula Kuan": (28.5921, 77.1610, []),
    "Rajouri Garden": (28.6417, 77.1210, []),
    "Janakpuri": (28.6219, 77.0850, []),
    "Dwarka Sector 21": (28.5525, 77.0575, []),
    "IGI Airport T3": (28.5562, 77.0999, ["fuel_depot"]),
    "Mahipalpur": (28.5440, 77.1320, []),
    "Cyber City": (28.4944, 77.0884, []),
    "MG Road Gurugram": (28.4796, 77.0823, []),
    "Medanta Gurugram": (28.4388, 77.0403, ["hospital"]),
}
BASE = "Connaught Place"


def haversine_km(a, b):
    (la1, lo1), (la2, lo2) = a, b
    p1, p2 = math.radians(la1), math.radians(la2)
    dp, dl = p2 - p1, math.radians(lo2 - lo1)
    h = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 6371.0 * 2 * math.asin(math.sqrt(h))


def candidate_pairs():
    pairs = set()
    for name, (la, lo, _) in NODES.items():
        others = sorted((haversine_km((la, lo), (b[0], b[1])), other)
                        for other, b in NODES.items() if other != name)
        for _, other in others[:NEIGHBOURS]:
            pairs.add(tuple(sorted((name, other))))
    return sorted(pairs)


def fetch_route(a, b):
    lat1, lon1, _ = NODES[a]
    lat2, lon2, _ = NODES[b]
    url = OSRM.format(a=f"{lon1},{lat1}", b=f"{lon2},{lat2}")
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
    with urllib.request.urlopen(req, timeout=60) as resp:
        data = json.load(resp)
    if data.get("code") != "Ok":
        raise RuntimeError(f"no route {a} -> {b}: {data.get('code')}")
    route = data["routes"][0]
    coords = [[round(lat, 5), round(lon, 5)] for lon, lat in route["geometry"]["coordinates"]]
    return route["distance"] / 1000.0, thin(coords)


def thin(points):
    if len(points) <= MAX_POINTS:
        return points
    step = len(points) / MAX_POINTS
    kept = [points[int(i * step)] for i in range(MAX_POINTS)]
    kept[-1] = points[-1]
    return kept


def connected(pairs):
    adj = {n: set() for n in NODES}
    for a, b in pairs:
        adj[a].add(b)
        adj[b].add(a)
    seen, stack = {BASE}, [BASE]
    while stack:
        for nxt in adj[stack.pop()]:
            if nxt not in seen:
                seen.add(nxt)
                stack.append(nxt)
    return len(seen) == len(NODES)


def main():
    pairs = candidate_pairs()
    if not connected(pairs):
        raise SystemExit("the candidate roads do not connect every landmark; add a neighbour")
    roads = []
    for i, (a, b) in enumerate(pairs, 1):
        km, geometry = fetch_route(a, b)
        straight = haversine_km(NODES[a][:2], NODES[b][:2])
        if km < straight:               # OSRM never beats the straight line; guard anyway
            km = straight
        roads.append([a, b, round(km, 2), geometry])
        print(f"[{i:2}/{len(pairs)}] {a} - {b}: {km:.1f} km, {len(geometry)} points")
        time.sleep(PAUSE_S)
    data = {
        "depot": BASE,
        "cities": {n: {"lat": la, "lon": lo, "tags": tags} for n, (la, lo, tags) in NODES.items()},
        "roads": roads,
        "source": "Road geometry and distances from OSRM (OpenStreetMap data), built by "
                  "scripts/build_delhi_network.py",
    }
    OUT.write_text(json.dumps(data, separators=(",", ":")), encoding="utf-8")
    print("wrote", OUT, f"({len(roads)} roads, {len(NODES)} landmarks)")


if __name__ == "__main__":
    main()
