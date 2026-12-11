from dataclasses import dataclass, field


@dataclass
class Road:
    a: str
    b: str
    distance: float
    closed: bool = False
    # Real road shape as (lat, lon) points from a to b, when the network has one.
    # Without it the road is drawn, and driven, as a straight line between its ends.
    geometry: list = field(default=None, repr=False, compare=False)

    @property
    def key(self):
        return frozenset((self.a, self.b))

    def other(self, node):
        return self.b if node == self.a else self.a
