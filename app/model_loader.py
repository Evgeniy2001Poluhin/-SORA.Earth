"""Load the champion from one source, whole (#191, roadmap phase 3).

`model_source.py` decides *which* directory. This loads from it, and the rule it
enforces is that the answer applies to the entire set:

    model.pkl + scaler.pkl + best_threshold.pkl + meta.json + metrics.json

all from `active`, or all from `seed`. Never one file from each. A model and a
scaler from different training runs produce predictions that are wrong in a way
nothing downstream can detect: the features are scaled into a space the model
was not fitted on, the probabilities stay in [0, 1], and every check passes.

Presence is not enough to guarantee that. `resolve_model_source` checks the
files exist; a pickle can still be truncated or from an incompatible version, so
the load itself is transactional — everything is read into locals first, and only
a complete set is published. A failure part-way through `active` discards what
was read and falls back to `seed` **as a whole**.

## What the champion is, and is not

The champion is the RandomForest set above, which is what retraining produces.
`xgb_model.pkl`, `stacking_meta.pkl`, `ensemble_model_v2*.pkl`, `scaler_v2.pkl`
and `cat_encodings.json` are **different models**, not parts of this one. They
are not retrained, they have no staged or active copy, and they continue to load
from the seed directory. That is not the mixing this module forbids — mixing is
taking one model's pieces from two places — but it is worth stating, because
"loads from one source" would otherwise sound like a claim about every file in
`models/`.

## When recovery runs

`recover()` resolves an activation interrupted by a crash, and it takes a lock
and may rename directories. It runs **once at process start**, and again before
an explicit reload. It does not run per prediction: a prediction uses the set
already loaded, and doing filesystem repair on a request path would put a lock
acquisition in front of every inference.
"""
import json
import logging
import os
import pickle
from dataclasses import dataclass, field
from typing import Any, Optional

from app.model_source import (
    OPTIONAL_ARTEFACTS,
    REQUIRED_ARTEFACTS,
    ModelSource,
    recover,
    resolve_model_source,
)
from app.paths import active_dir, seed_dir

logger = logging.getLogger(__name__)

#: Read together or not at all. Imported, not restated: two independent lists of
#: "what a model is" drift, and the drift appears as a directory that passes the
#: presence check and then fails to load.
CHAMPION_ARTEFACTS = REQUIRED_ARTEFACTS


@dataclass
class Champion:
    """The serving model, and the provenance that travels with it."""

    model: Any
    scaler: Any
    best_threshold: float
    meta: dict
    metrics: dict
    source: ModelSource
    # Runtime-only. A replacement model/scaler cannot inherit the old tree
    # explainer through dataclasses.replace.
    explainer: Any = field(default=None, init=False, repr=False, compare=False)


def _load_set(directory: str) -> Champion:
    """Read the whole set from one directory, or raise having published nothing."""
    with open(os.path.join(directory, "model.pkl"), "rb") as handle:
        model = pickle.load(handle)
    with open(os.path.join(directory, "scaler.pkl"), "rb") as handle:
        scaler = pickle.load(handle)
    with open(os.path.join(directory, "best_threshold.pkl"), "rb") as handle:
        threshold = pickle.load(handle)["threshold"]
    with open(os.path.join(directory, "meta.json"), encoding="utf-8") as handle:
        meta = json.load(handle)

    # Not in CHAMPION_ARTEFACTS: a run that reports no metrics is still a usable
    # model, and refusing to serve it over a missing report would be the wrong
    # trade. Read from the same directory as the rest, so it cannot describe a
    # different model.
    metrics = {}
    for name in OPTIONAL_ARTEFACTS:
        path = os.path.join(directory, name)
        if os.path.exists(path):
            with open(path, encoding="utf-8") as handle:
                metrics = json.load(handle)

    return Champion(model=model, scaler=scaler, best_threshold=threshold,
                    meta=meta, metrics=metrics,
                    source=ModelSource(source="", version=None))


def load_champion(recover_first: bool = True) -> Champion:
    """The champion, from one source, with the fallback visible.

    `recover_first` defaults to True because the two callers that exist —
    process start and an explicit reload — both want it. A prediction path must
    pass False, or every inference would queue behind a lock.
    """
    if recover_first:
        recover()

    source = resolve_model_source()

    if source.source == "active":
        try:
            champion = _load_set(active_dir())
            champion.source = source
            logger.info("Champion loaded from the active model, run %s, version %s",
                        source.run_id, source.version)
            return champion
        except Exception as exc:
            # Present but unreadable. Falling back is right; falling back
            # silently is not — from outside, a seed model answering looks
            # exactly like a promoted one answering.
            logger.warning(
                "The active model is present but could not be loaded (%s: %s); "
                "serving the seed model instead. Predictions do not come from "
                "the promoted model.", type(exc).__name__, exc,
            )
            source = ModelSource(
                source="seed", version=None, fell_back=True,
                reason_code="active_unreadable",
                reason=f"the active model could not be loaded: {type(exc).__name__}",
            )

    champion = _load_set(seed_dir())
    # The version comes from the meta that was actually read, not from the
    # resolver's earlier answer. After a corrupt `active` the resolver has no
    # seed version to report, and taking it from there left /health saying a
    # fallback happened while losing the version of the model now serving.
    champion.source = ModelSource(
        source="seed",
        version=champion.meta.get("retrained_at"),
        fell_back=source.fell_back,
        reason_code=source.reason_code,
        reason=source.reason,
    )
    if champion.source.fell_back:
        logger.warning("Serving the seed model: %s", champion.source.reason)
    return champion


def health_fields(source: ModelSource) -> dict:
    """What `/health` may say about the model's provenance.

    Never a path. `/health` is reachable without authentication, and the
    filesystem layout of the host is not something an unauthenticated response
    should publish.
    """
    return {
        "source": source.source,
        "run_id": source.run_id,
        "model_version": source.version,
        "fell_back": source.fell_back,
        # A stable code, not the detailed text. The list of missing filenames is
        # a property of the current artefact set and would change whenever that
        # set changes; the detail stays in the server log.
        "reason_code": source.reason_code,
    }


def reload_champion() -> ModelSource:
    """Re-read the champion into the running application (#199 phase 4).

    Called after `activate()`, and only then. Promotion used to happen by
    assignment inside `_do_retrain` — the model became the champion by having
    been trained, before any gate ruled — so this exists to make the sequence
    the other way round: the gate decides, activation moves the files, and this
    picks them up.

    Assigning into `app.main` is not elegant. It is what the module does today,
    and inventing a registry object here would be a second way to find the
    serving model while the first still exists.
    """
    champion = load_champion(recover_first=True)
    try:
        from app import main as running

        # An explanation from the previous champion must not survive a failed
        # rebuild. Invalidate it before publishing any of the new model's parts;
        # /shap reports unavailable until a matching explainer is constructed.
        running.explainer_shap = None
        running.rf_model = champion.model
        running.scaler = champion.scaler
        running.best_threshold = champion.best_threshold
        running.model_meta = champion.meta
        running.model_metrics = champion.metrics
        running.model_source = champion.source
        # Last, so that until it lands `champion.model is rf_model` fails and a
        # probability computed in between is recorded as of unknown provenance.
        running.champion = champion
        try:
            champion.explainer = __import__("shap").TreeExplainer(champion.model)
            if running.champion is champion:
                running.explainer_shap = champion.explainer
        except Exception as exc:
            # SHAP is explanation, not prediction. A failure here must not stop
            # a promoted model from serving; it must not be silent either.
            logger.warning("Promoted model loaded, but SHAP could not be rebuilt: %s: %s",
                           type(exc).__name__, exc)
    except Exception as exc:
        logger.error("Activated model could not be loaded into the running app: %s: %s",
                     type(exc).__name__, exc)
        raise

    logger.info("Now serving the model from run %s (version %s)",
                champion.source.run_id, champion.source.version)
    return champion.source


def activate_promoted_candidate(run_id) -> Optional[str]:
    """Activate the promoted candidate and reload the champion in this process.

    One activation sequence for both gated paths -- `closed_loop_retrain` and
    `POST /mlops/auto-retrain` -- so a promotion means the same on each: the
    gate approved and activation was attempted. `auto-retrain` used to skip this
    entirely, recording `promoted` while the candidate stayed in `staged/`.

    Returns an error string when activation failed, or None on success and when
    there is no run to activate. A failure does not undo the gate's decision:
    the previously active model keeps serving, and the caller reports the error
    rather than claiming a promotion that never reached `active/`.

    This reloads only the process that calls it. A run triggered over HTTP
    reloads the one backend worker that took the request; the scheduled jobs run
    in the scheduler container. The other backend workers keep the champion they
    loaded until they restart -- delivering an activation to the whole fleet is a
    separate, operational step.
    """
    if not run_id:
        return None
    try:
        from app.model_source import activate

        activate(run_id)
        reload_champion()
        return None
    except Exception as exc:
        error = f"{type(exc).__name__}: {exc}"
        logger.error("Promoted run %s could not be activated: %s", run_id, error)
        return error
