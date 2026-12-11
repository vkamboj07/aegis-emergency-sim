"""Incident prioritisation with a fuzzy urgency score.

Urgency is reasoned about the way a dispatcher talks: "a high-severity fire with a
large crowd, waiting for an hour, is very urgent". Each input becomes a degree of
membership in vague categories (low / medium / high severity, few / some / many
people, fresh / waiting / long wait). A small rule base (Mamdani style: AND is
min, rules are combined with max) gives how strongly each output category fires,
and the centre of gravity of the result is the score, from 0 (ignore) to 100
(send everything now).

Nothing here is learned: the membership shapes and the rules are written down, so
the reasoning can be read, explained and changed.
"""
from dataclasses import dataclass

UNIVERSE = [i * 1.0 for i in range(0, 101)]     # the output scale, 0..100


def tri(x, a, b, c):
    """Triangle: 0 at a, 1 at b, 0 at c."""
    if x <= a or x >= c:
        return 0.0
    if x <= b:
        return (x - a) / (b - a) if b > a else 1.0
    return (c - x) / (c - b) if c > b else 1.0


def trap(x, a, b, c, d):
    """Trapezoid: rises from a to b, flat to c, falls to d. A shoulder (d == c) stays at 1."""
    if x < a or x > d:
        return 0.0
    if x < b:
        return (x - a) / (b - a) if b > a else 1.0
    if x <= c:
        return 1.0
    return (d - x) / (d - c) if d > c else 1.0


# The input categories and their membership functions: each takes a raw value
# (severity 1..5, people, hours waiting) and returns a degree in 0..1.
INPUTS = {
    "severity": {
        "low": lambda x: trap(x, 0, 1, 1, 2.5),
        "medium": lambda x: tri(x, 2, 3, 4),
        "high": lambda x: trap(x, 3.5, 4, 5, 5),
    },
    "people": {
        "few": lambda x: trap(x, 0, 0, 20, 60),
        "some": lambda x: tri(x, 30, 100, 220),
        "many": lambda x: trap(x, 120, 250, 1000, 1000),
    },
    "wait": {
        "fresh": lambda x: trap(x, 0, 0, 0.5, 1.5),
        "waiting": lambda x: tri(x, 1, 3, 6),
        "long": lambda x: trap(x, 4, 7, 100, 100),
    },
}


def fuzzify(incident, now):
    """Degrees of membership of one incident in each input category."""
    values = {"severity": incident.severity, "people": incident.people_affected,
              "wait": max(0.0, now - incident.time_reported)}
    return {name: {cat: fn(values[name]) for cat, fn in cats.items()} for name, cats in INPUTS.items()}


# (name, conditions, output category). Conditions are (input, category) pairs joined by AND.
RULES = [
    ("serious and crowded", [("severity", "high"), ("people", "many")], "urgent"),
    ("serious and crowd of some size", [("severity", "high"), ("people", "some")], "urgent"),
    ("moderate and crowded", [("severity", "medium"), ("people", "many")], "urgent"),
    ("serious and waiting long", [("severity", "high"), ("wait", "long")], "urgent"),
    ("moderate, waiting long", [("severity", "medium"), ("wait", "long")], "high"),
    ("moderate, some people", [("severity", "medium"), ("people", "some")], "medium"),
    ("minor and few people", [("severity", "low"), ("people", "few")], "low"),
    ("few people, fresh report", [("people", "few"), ("wait", "fresh")], "low"),
    ("waiting, few people", [("people", "few"), ("wait", "waiting")], "medium"),
]

OUTPUT = {
    "low": lambda x: trap(x, -1, 0, 15, 40),
    "medium": lambda x: tri(x, 25, 50, 75),
    "high": lambda x: tri(x, 60, 75, 90),
    "urgent": lambda x: trap(x, 75, 85, 100, 101),
}


@dataclass
class FuzzyResult:
    score: float
    memberships: dict
    firing: list        # [(rule name, strength, output category)] for rules that fired at all
    outputs: dict       # category -> strength of its clipped output set


def fuzzy_urgency(incident, now):
    m = fuzzify(incident, now)
    firing, strengths = [], {}
    for name, conditions, out in RULES:
        strength = min(m[inp][cat] for inp, cat in conditions)
        if strength > 0:
            firing.append((name, round(strength, 3), out))
            strengths[out] = max(strengths.get(out, 0.0), strength)
    if not strengths:
        return FuzzyResult(50.0, m, firing, {})
    num = den = 0.0
    for x in UNIVERSE:            # centre of gravity of the clipped output sets
        mu = max(min(strength, OUTPUT[out](x)) for out, strength in strengths.items())
        num += x * mu
        den += mu
    score = num / den if den else 50.0
    return FuzzyResult(round(score, 1), m, firing, {k: round(v, 3) for k, v in strengths.items()})


def urgency(incident, now):
    """The urgency score used everywhere: fuzzy, 0 to 100."""
    return fuzzy_urgency(incident, now).score


def rank(incidents, now):
    """Most urgent first; ties keep report order."""
    return sorted(incidents, key=lambda i: urgency(i, now), reverse=True)
