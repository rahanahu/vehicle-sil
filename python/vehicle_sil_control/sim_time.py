# SPDX-License-Identifier: MIT
"""Type-safe simulation time representation (`SimTime`) for `vehicle_sil_control` (standard library only).

`SimTime` wraps an integer nanosecond timestamp or duration without subclassing `int`, so bare
numbers cannot be silently misinterpreted as nanoseconds (for example, `step(500)` or `now + 10`
fails immediately with `TypeError`). Use `ms(...)`, `s(...)`, `ns(...)`, or `SimTime.from_*`
to construct values explicitly.
"""
from __future__ import annotations

import dataclasses
from fractions import Fraction
import math
from typing import Optional, Tuple, Union, overload

__all__ = ["SimTime", "ms", "ns", "s"]

NS_PER_MS: int = 1_000_000
NS_PER_S: int = 1_000_000_000
_INT64_MIN: int = -(1 << 63)
_INT64_MAX: int = (1 << 63) - 1


def _scale_to_ns(value: object, scale: int, unit: str) -> int:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise TypeError(f"{unit}() expects an int or float (not bool), got {type(value).__name__}")
    if isinstance(value, int):
        return value * scale
    if not math.isfinite(value):
        raise ValueError(f"{unit}() expects a finite number, got {value!r}")
    scaled = value * scale
    if not math.isfinite(scaled):
        raise ValueError(f"{unit}({value!r}) overflows finite nanosecond range")
    return int(round(scaled))


@dataclasses.dataclass(frozen=True, slots=True, order=True)
class SimTime:
    """Immutable simulation timestamp or duration with integer nanosecond precision.

    Not a subclass of `int`: arithmetic and ordering only work against other `SimTime` instances
    (plus explicit scalar multiplication/division), preventing silent unit mismatches.
    """

    ns: int

    def __post_init__(self) -> None:
        if isinstance(self.ns, bool) or not isinstance(self.ns, int):
            raise TypeError(f"SimTime.ns must be an int (not bool), got {type(self.ns).__name__}")

    @classmethod
    def from_ns(cls, value: int) -> "SimTime":
        """Construct a `SimTime` from an exact integer number of nanoseconds."""
        if isinstance(value, bool) or not isinstance(value, int):
            raise TypeError(f"ns() expects an int (not bool), got {type(value).__name__}")
        return cls(value)

    @classmethod
    def from_ms(cls, value: Union[int, float]) -> "SimTime":
        """Construct a `SimTime` from milliseconds (int or finite float, rounded to nearest ns)."""
        return cls(_scale_to_ns(value, NS_PER_MS, "ms"))

    @classmethod
    def from_s(cls, value: Union[int, float]) -> "SimTime":
        """Construct a `SimTime` from seconds (int or finite float, rounded to nearest ns)."""
        return cls(_scale_to_ns(value, NS_PER_S, "s"))

    @property
    def ms(self) -> float:
        """Value in milliseconds as a float."""
        return self.ns / NS_PER_MS

    @property
    def s(self) -> float:
        """Value in seconds as a float."""
        return self.ns / NS_PER_S

    def __bool__(self) -> bool:
        return self.ns != 0

    def __pos__(self) -> "SimTime":
        return self

    def __neg__(self) -> "SimTime":
        return SimTime(-self.ns)

    def __abs__(self) -> "SimTime":
        return SimTime(abs(self.ns))

    def __add__(self, other: object) -> "SimTime":
        if isinstance(other, SimTime):
            return SimTime(self.ns + other.ns)
        return NotImplemented

    def __sub__(self, other: object) -> "SimTime":
        if isinstance(other, SimTime):
            return SimTime(self.ns - other.ns)
        return NotImplemented

    def __mul__(self, factor: object) -> "SimTime":
        if isinstance(factor, bool):
            return NotImplemented
        if isinstance(factor, int):
            return SimTime(self.ns * factor)
        if isinstance(factor, float):
            if not math.isfinite(factor):
                raise ValueError(f"cannot multiply SimTime by non-finite float {factor!r}")
            scaled = self.ns * factor
            if not math.isfinite(scaled):
                raise ValueError(f"SimTime multiplication overflow: {self!r} * {factor!r}")
            return SimTime(int(round(scaled)))
        return NotImplemented

    def __rmul__(self, factor: object) -> "SimTime":
        return self.__mul__(factor)

    @overload
    def __truediv__(self, other: "SimTime") -> float: ...

    @overload
    def __truediv__(self, other: Union[int, float]) -> "SimTime": ...

    def __truediv__(self, other: object) -> Union[float, "SimTime"]:
        if isinstance(other, SimTime):
            if other.ns == 0:
                raise ZeroDivisionError("SimTime division by zero")
            return self.ns / other.ns
        if isinstance(other, bool):
            return NotImplemented
        if isinstance(other, int):
            if other == 0:
                raise ZeroDivisionError("SimTime division by zero")
            return SimTime(round(Fraction(self.ns, other)))
        if isinstance(other, float):
            if not math.isfinite(other):
                raise ValueError(f"cannot divide SimTime by non-finite float {other!r}")
            if other == 0.0:
                raise ZeroDivisionError("SimTime division by zero")
            scaled = self.ns / other
            if not math.isfinite(scaled):
                raise ValueError(f"SimTime division overflow: {self!r} / {other!r}")
            return SimTime(int(round(scaled)))
        return NotImplemented

    @overload
    def __floordiv__(self, other: "SimTime") -> int: ...

    @overload
    def __floordiv__(self, other: int) -> "SimTime": ...

    def __floordiv__(self, other: object) -> Union[int, "SimTime"]:
        if isinstance(other, SimTime):
            if other.ns == 0:
                raise ZeroDivisionError("SimTime integer division by zero")
            return self.ns // other.ns
        if isinstance(other, bool):
            return NotImplemented
        if isinstance(other, int):
            if other == 0:
                raise ZeroDivisionError("SimTime integer division by zero")
            return SimTime(self.ns // other)
        return NotImplemented

    def __mod__(self, other: object) -> "SimTime":
        if isinstance(other, SimTime):
            if other.ns == 0:
                raise ZeroDivisionError("SimTime modulo by zero")
            return SimTime(self.ns % other.ns)
        return NotImplemented

    def __divmod__(self, other: object) -> Tuple[int, "SimTime"]:
        if isinstance(other, SimTime):
            if other.ns == 0:
                raise ZeroDivisionError("SimTime divmod by zero")
            q, r = divmod(self.ns, other.ns)
            return q, SimTime(r)
        return NotImplemented

    def __str__(self) -> str:
        if self.ns == 0:
            return "0 ms"
        if self.ns % NS_PER_MS == 0:
            return f"{self.ns // NS_PER_MS} ms"
        if abs(self.ns) < NS_PER_MS:
            return f"{self.ns} ns"
        sign = "-" if self.ns < 0 else ""
        whole, frac = divmod(abs(self.ns), NS_PER_MS)
        frac_str = f"{frac:06d}".rstrip("0")
        return f"{sign}{whole}.{frac_str} ms"

    def __repr__(self) -> str:
        return f"SimTime({self})"


def ns(value: int) -> SimTime:
    """Nanoseconds of simulation time as a `SimTime`."""
    return SimTime.from_ns(value)


def ms(value: Union[int, float]) -> SimTime:
    """Milliseconds of simulation time as a `SimTime`."""
    return SimTime.from_ms(value)


def s(value: Union[int, float]) -> SimTime:
    """Seconds of simulation time as a `SimTime`."""
    return SimTime.from_s(value)


def require_sim_time(
    value: object,
    *,
    name: str = "time",
    allow_none: bool = False,
) -> Optional[SimTime]:
    """Validate that `value` is a `SimTime` (or `None` when `allow_none=True`), raising a helpful `TypeError`."""
    if value is None and allow_none:
        return None
    if not isinstance(value, SimTime):
        raise TypeError(
            f"{name} must be a SimTime (use ms(500), s(0.5), or ns(...)), "
            f"got {type(value).__name__} ({value!r})"
        )
    if not (_INT64_MIN <= value.ns <= _INT64_MAX):
        raise ValueError(f"{name} is out of signed 64-bit nanosecond range: {value.ns}")
    return value
