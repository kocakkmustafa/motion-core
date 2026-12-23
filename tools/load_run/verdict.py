"""What the load run plans, what it accepts, and why (O2-102).

Everything here is arithmetic: no network, no clock. Sources of the limits:
the road map (section 6: 1,000 people for 30 minutes, 2,000 for 2 minutes) and
the measurement of the day's first write (O2-103).
"""
from __future__ import annotations

import math
from dataclasses import dataclass
from typing import Iterable, NamedTuple

READ, WRITE, REPEAT = "read", "write", "write_repeat"
MEMBER, USAGE, SIGN_IN = "membership", "usage_event", "sign_in"


@dataclass(frozen=True)
class Profile:
    """Seconds of each phase. A person makes one progress call every `slot`
    seconds, in the order read, write, read; membership every `member_every`."""
    people: int = 1000
    jump_people: int = 2000
    ramp: int = 300
    steady: int = 1800
    jump: int = 120
    recovery: int = 600
    settle: int = 300  # after the jump, until the normal limits hold again
    slot: int = 20
    member_every: int = 600
    usage_every: int = 600
    usage_max: int = 4
    minute: int = 60  # shorter only in the tests
    repeat_every: int = 20  # every 20th write is sent twice, as after a lost answer

    @property
    def end(self) -> int:
        return self.ramp + self.steady + self.jump + self.recovery

    def phase(self, at: float) -> str:
        for name in ("ramp", "steady", "jump"):
            at -= getattr(self, name)
            if at < 0:
                return name
        return "settling" if at < self.settle else "recovered"

    def stay(self, number: int) -> tuple[float, float]:
        """When person `number` (from 0) comes and goes."""
        if number < self.people:
            return self.ramp * number / self.people, float(self.end)
        # They all come within one slot, not in the same millisecond.
        start = self.ramp + self.steady
        late = self.slot * (number - self.people) / max(1, self.jump_people - self.people)
        return start + late, float(start + self.jump)

    def calls(self) -> int:
        """Upper bound of the calls to functions, for the budget."""
        total = 0
        for number in range(self.jump_people):
            come, go = self.stay(number)
            slots = math.ceil((go - come) / self.slot)
            writes = math.ceil(slots / 3)
            total += (slots + math.ceil(writes / self.repeat_every)
                      + math.ceil((go - come) / self.member_every)
                      + min(self.usage_max, math.ceil((go - come) / self.usage_every)))
        # The last answers that never came are asked for again, at most 3 times.
        return total + 3 * self.jump_people


FULL = Profile()
SHORT = Profile(people=40, jump_people=80, ramp=20, steady=120, jump=30, recovery=80,
                settle=20, member_every=60, usage_every=60)


class Sample(NamedTuple):
    at: float        # seconds since the start, when the call was due
    person: int
    route: str
    status: str      # "ok" or a class of error
    ms: float        # from the start of the connection to the last byte
    connect_ms: float
    sent: int
    received: int
    late_ms: float   # how late this computer sent it


# (route, p95 in ms, reason). They hold in "steady" and in "recovered".
SPEED = (
    (READ, 500, "road map, section 6: reading at normal load"),
    (WRITE, 1000, "road map, section 6: writing at normal load"),
    (MEMBER, 500, "a read; the same limit as O2-101. No store is asked in this run"),
    (USAGE, 1000, "a write that nobody waits for"),
)
ERROR_SHARE = 0.01        # road map: below 1 %, a refusal for the rate counts
SIGN_IN_P95 = 1500        # OST-027: first estimate; signing in is measured alone
DAY_START_MS = 50         # road map; O2-103 measured 4.1 ms, 35.9 ms at every ceiling
JUMP_ERROR_SHARE = 0.05   # in the jump the app may have to repeat; more is an outage
MADE_SHARE = 0.99         # of the planned calls of each phase, else the load was not there
LATE_P95_MS = 250         # later than this the computer is measured, not the server
OVERLOAD_SHARE = 0.20     # in 3 whole minutes one after the other: the run stops
OVERLOAD = "a fifth of all calls failed in three minutes one after the other"


def percentile(values: Iterable[float], share: float) -> float:
    """Nearest rank: the smallest value that `share` of all do not exceed."""
    ordered = sorted(values)
    if not ordered:
        return math.nan
    return ordered[max(0, math.ceil(share * len(ordered)) - 1)]


def table(samples: list[Sample], profile: Profile) -> list[dict]:
    """One line for each phase and route."""
    groups: dict[tuple[str, str], list[Sample]] = {}
    for one in samples:
        groups.setdefault((profile.phase(one.at), one.route), []).append(one)
    lines = []
    seconds = {"ramp": profile.ramp, "steady": profile.steady, "jump": profile.jump,
               "settling": profile.settle, "recovered": profile.recovery - profile.settle}
    for (phase, route), found in sorted(
            groups.items(), key=lambda g: (list(seconds).index(g[0][0]), g[0][1])):
        # A call that failed fast must not make the figures look better.
        good = [s.ms for s in found if s.status == "ok"]
        errors: dict[str, int] = {}
        for s in found:
            if s.status != "ok":
                errors[s.status] = errors.get(s.status, 0) + 1
        lines.append({
            "phase": phase, "route": route, "calls": len(found), "ok": len(good),
            "ok_per_second": round(len(good) / max(1, seconds[phase]), 2),
            **{f"p{p}": round(percentile(good, p / 100), 1) for p in (50, 95, 99)},
            "connect_p95": round(percentile([s.connect_ms for s in found], .95), 1),
            "errors": errors, "sent": sum(s.sent for s in found),
            "received": sum(s.received for s in found),
        })
    return lines


@dataclass
class Facts:
    """What the run found besides the samples."""
    planned: dict[str, int]      # calls that were due in each phase
    stopped: str = ""            # why the load ended early
    failed: str = ""             # what broke in the run itself
    lost: int = 0                # confirmed writes that are not there any more
    mixed: int = 0               # records or answers of another person
    unresolved: int = 0          # writes without an answer after the last repeats
    read_and_wrote: int = 0      # people who asked for both in the steady phase
    sign_in: list[float] | None = None
    sign_in_errors: int = 0
    day_start_ms: list[float] | None = None
    left_behind: dict | None = None


def judge(samples: list[Sample], facts: Facts, profile: Profile) -> tuple[str, list[str]]:
    """GREEN, RED or NOT_A_MEASUREMENT, with every reason.

    Calls that were not sent, or late, make a phase void. Calls that were sent and
    not answered well are the server's fault: red, however bad the rest was."""
    red: list[str] = []
    void: list[str] = []
    certain = bool(facts.lost or facts.mixed or facts.left_behind or facts.stopped == OVERLOAD)
    lines = {(x["phase"], x["route"]): x for x in table(samples, profile)}

    for text, value in (("the load ended early", facts.stopped), ("the run itself failed", facts.failed)):
        if value:
            red.append(f"{text}: {value}")
    for name, count in (("confirmed writes lost", facts.lost), ("records of another person", facts.mixed),
                        ("writes without an answer at the end", facts.unresolved)):
        if count:
            red.append(f"{name}: {count} (allowed 0)")
    if facts.left_behind is None:
        red.append("it was not checked whether test data is left")
    elif facts.left_behind:
        red.append(f"test data is left: {facts.left_behind}")

    for phase, share in (("ramp", ERROR_SHARE), ("steady", ERROR_SHARE), ("jump", JUMP_ERROR_SHARE),
                         ("settling", None), ("recovered", ERROR_SHARE)):
        found = {route: line for (where, route), line in lines.items() if where == phase}
        made, planned = sum(x["calls"] for x in found.values()), facts.planned.get(phase, 0)
        late = percentile([s.late_ms for s in samples if profile.phase(s.at) == phase], .95)
        gaps = []
        if not planned or made < MADE_SHARE * planned:
            gaps.append(f"{phase}: only {made} of {planned} planned calls were made")
        if late > LATE_P95_MS:
            gaps.append(f"{phase}: this computer sent its calls late (p95 {late:.0f} ms, limit {LATE_P95_MS} ms)")
        bad = []
        if share is not None:
            failed = made - sum(x["ok"] for x in found.values())
            for name, calls, errors in [("all routes", made, failed)] + [
                    (route, x["calls"], x["calls"] - x["ok"]) for route, x in found.items()]:
                if calls and errors / calls >= share:
                    bad.append(f"{phase}: {name}: {errors} of {calls} calls failed ({errors / calls:.1%}), "
                               f"limit below {share:.0%}")
        if phase in ("steady", "recovered"):
            for route, limit, _ in SPEED:
                if route in found and found[route]["p95"] > limit:
                    bad.append(f"{phase}: {route} p95 {found[route]['p95']:.0f} ms, limit {limit} ms")
                # The four usage events of a person can be over before the end.
                if route not in found and (route != USAGE or phase == "steady"):
                    gaps.append(f"{phase}: {route} was never asked for")
        certain = certain or bool(bad and not gaps)
        red += bad
        void += gaps

    if facts.sign_in is not None:
        found_ms = percentile(facts.sign_in, .95)
        if facts.sign_in_errors:
            red.append(f"sign-ins that failed: {facts.sign_in_errors}")
        if not found_ms <= SIGN_IN_P95:
            red.append(f"sign-in p95 {found_ms:.0f} ms, limit {SIGN_IN_P95} ms")
    if not facts.day_start_ms:
        void.append("the first write of a day was not measured")
    elif percentile(facts.day_start_ms, .5) > DAY_START_MS:
        red.append(f"first write of a day, median {percentile(facts.day_start_ms, .5):.0f} ms, "
                   f"limit {DAY_START_MS} ms")
    if facts.read_and_wrote < profile.people:
        void.append(f"only {facts.read_and_wrote} of {profile.people} people read and wrote")
    return ("RED" if certain or (red and not void) else
            "NOT_A_MEASUREMENT" if void else "GREEN"), red + void


# ------------------------------------------------------------------- budget
# The provider's free plan, read on its public pages on 2026-12-23. The quota is
# that of the whole ORGANIZATION: what other projects use counts too, and a
# used-up quota would restrict them as well.
FREE_CALLS, FREE_BYTES = 500_000, 5_000_000_000
KEEP_FREE = 0.80  # the run may not take the organization past this share
# A read moves about 20.5 KB (the open answer from the database to the function),
# 2.6 KB (the packed one) and small change; a write 4 KB. Two of three calls read.
NEED_PER_CALL = 17_500


@dataclass(frozen=True)
class Budget:
    calls: int
    received: int


def budget(profile: Profile, used_calls: int, used_mb: int, own_mb: int) -> Budget:
    """The hard end of this run, or ValueError when there is no room for it."""
    if min(used_calls, used_mb) < 0 or own_mb <= 0:
        raise ValueError("the used amounts must be read on the provider's usage page")
    calls = profile.calls()
    if used_calls + calls > KEEP_FREE * FREE_CALLS:
        raise ValueError(f"{calls} calls would take the organization past 80 % of the free plan")
    need = math.ceil(calls * NEED_PER_CALL / 1_000_000)
    if own_mb < need:
        raise ValueError(f"{own_mb} MB would end the run too early: it needs about {need} MB")
    if (used_mb + own_mb) * 1_000_000 > KEEP_FREE * FREE_BYTES:
        raise ValueError(f"{own_mb} MB would take the organization past 80 % of the free plan")
    return Budget(calls, own_mb * 1_000_000)
