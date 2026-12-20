import math

from pydantic import BaseModel, field_validator


def normalize_flat_project(value: object) -> dict:
    """Check both spellings before a model can silently select a conflicting value.

    Leave omitted fields out so each consumer retains its own defaults and
    bounds. Preserve the submitted values for its final type validation.
    """
    if not isinstance(value, dict) or "project" in value or "projects" in value:
        raise ValueError("Expected one flat project")
    fields = value.copy()
    for field, alias in (("region", "country"), ("name", "project_name")):
        if alias in value:
            if field in value and value[field] != value[alias]:
                raise ValueError(f"Conflicting {field}")
            fields[field] = value[alias]

    for field, alias in (
        ("budget", "budget_usd"),
        ("co2_reduction", "co2_reduction_tons_per_year"),
        ("social_impact", "social_impact_score"),
        ("duration_months", "project_duration_months"),
    ):
        number = None
        for key in (field, alias):
            if key not in value:
                continue
            raw = value[key]
            try:
                current = float(raw)
            except (TypeError, ValueError, OverflowError):
                raise ValueError(f"Invalid {field}") from None
            if isinstance(raw, bool) or not math.isfinite(current) or (number is not None and current != number):
                raise ValueError(f"Invalid or conflicting {field}")
            number = current
            fields.setdefault(field, raw)
    return fields


class ProjectInput(BaseModel):
    budget: float
    co2_reduction: float
    social_impact: float
    duration_months: float
    category: str = "Solar Energy"

    @field_validator("budget")
    def budget_positive(cls, v):
        if v < 0:
            raise ValueError("budget must be >= 0")
        if v > 1e12:
            raise ValueError("budget too large")
        return v

    @field_validator("co2_reduction")
    def co2_positive(cls, v):
        if v < 0:
            raise ValueError("co2_reduction must be >= 0")
        return v

    @field_validator("social_impact")
    def social_range(cls, v):
        if not 0 <= v <= 10:
            raise ValueError("social_impact must be 0-10")
        return v

    @field_validator("duration_months")
    def duration_positive(cls, v):
        if v <= 0:
            raise ValueError("duration_months must be > 0")
        if v > 600:
            raise ValueError("duration_months too large")
        return v
