"""Base classes for time series forecasting models."""

import math
from abc import ABC, abstractmethod
from datetime import date, timedelta
from numbers import Real
from typing import List, Dict, Optional
from dataclasses import dataclass
import pandas as pd


# Shared with the status widget and direct forecasts, without importing torch.
LSTM_MIN_ROWS = 33  # sequence (14) + maximum lag (14) + buffer (5)


def observed_sample_count(df: pd.DataFrame) -> int:
    """Count recorded days. Legacy frames without provenance retain their row count."""
    return int(df["is_observed"].sum()) if "is_observed" in df.columns else len(df)


def observed_series(df: pd.DataFrame, target_col: str = "y") -> pd.DataFrame:
    """Keep actual timestamps for models which can use irregular observations."""
    columns = ["ds", target_col]
    return df.loc[df["is_observed"], columns] if "is_observed" in df.columns else df[columns]


@dataclass
class ForecastResult:
    """Standardized forecast output with uncertainty quantification."""
    dates: List[str]           # ISO format dates (YYYY-MM-DD)
    yhat: List[float]          # Point predictions
    yhat_lower: List[float]    # Lower bound of the model's nominal interval
    yhat_upper: List[float]    # Upper bound of the model's nominal interval; level in metadata.interval_level
    model_name: str            # Model identifier
    model_version: str         # Model version
    confidence: str            # "high" | "medium" | "low"
    metadata: Dict             # Additional model-specific info; metadata["interval_level"] is the nominal level (0.90, 0.95) or None


def verify_prediction(result: ForecastResult, model: str, last_day: date, horizon: int) -> None:
    """Check each series before aggregation, clipping or storage."""
    if not isinstance(result.model_name, str) or result.model_name.lower() != model.lower():
        raise ValueError("Unexpected forecast model")
    if result.confidence not in ("low", "medium", "high") or not isinstance(result.metadata, dict):
        raise ValueError("Invalid forecast metadata")
    series = (result.dates, result.yhat, result.yhat_lower, result.yhat_upper)
    if any(len(values) != horizon for values in series):
        raise ValueError("Incomplete forecast horizon")
    for day, (ds, y, lower, upper) in enumerate(zip(*series), 1):
        if not isinstance(ds, str) or ds != (last_day + timedelta(days=day)).isoformat():
            raise ValueError("Unexpected forecast date")
        if not all(isinstance(v, Real) and not isinstance(v, bool) and math.isfinite(v)
                   for v in (y, lower, upper)) or lower > upper:
            raise ValueError("Invalid forecast estimate or interval")


class BaseForecastModel(ABC):
    """Abstract base class for all forecast models.

    Standardizes the interface for LSTM, Prophet, Ensemble, and future models.
    All concrete implementations must provide fit(), predict(), and validate().
    """

    def __init__(self, model_name: str, version: str = "1.0"):
        self.model_name = model_name
        self.version = version

    @abstractmethod
    def fit(self, df: pd.DataFrame, target_col: str, **kwargs) -> None:
        """Train the model on historical time series data.

        Args:
            df: DataFrame with 'ds' (date) column and target column
            target_col: Name of the target column to forecast
            **kwargs: Model-specific options (e.g., country for external regressors)

        Raises:
            ValueError: If insufficient data or invalid format
        """
        pass

    @abstractmethod
    def predict(self, horizon: int) -> ForecastResult:
        """Generate forecast for the specified horizon with uncertainty.

        Args:
            horizon: Number of periods (days) to forecast ahead

        Returns:
            ForecastResult with predictions and the model's nominal interval

        Raises:
            ValueError: If model not fitted or horizon invalid
        """
        pass

    @abstractmethod
    def validate(self, df: pd.DataFrame, target_col: str) -> Dict[str, float]:
        """Compute validation metrics on holdout set (last 20% of data).

        Args:
            df: Full dataset to split into train/test
            target_col: Target column name

        Returns:
            Dict with keys: 'mae', 'rmse', 'mape'
        """
        pass
