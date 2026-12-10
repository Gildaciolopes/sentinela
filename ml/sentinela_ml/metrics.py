"""Clip-level metrics: ROC AUC of the clip score, precision/recall at the device threshold."""

from __future__ import annotations

from dataclasses import asdict, dataclass

from sklearn.metrics import roc_auc_score


@dataclass(frozen=True)
class Metrics:
    auc: float
    precision: float
    recall: float
    f1: float
    tp: int
    fp: int
    tn: int
    fn: int
    threshold: float

    def as_dict(self) -> dict[str, float | int]:
        return asdict(self)


def evaluate(scores: list[float], labels: list[int], threshold: float) -> Metrics:
    """`labels`: 1 = anomaly, 0 = normal. A clip is flagged when `score > threshold`."""
    if len(set(labels)) < 2:
        raise ValueError("need both normal and anomaly clips")
    flagged = [s > threshold for s in scores]
    pairs = list(zip(flagged, labels, strict=True))
    tp = sum(1 for f, y in pairs if f and y == 1)
    fp = sum(1 for f, y in pairs if f and y == 0)
    tn = sum(1 for f, y in pairs if not f and y == 0)
    fn = sum(1 for f, y in pairs if not f and y == 1)
    precision = tp / (tp + fp) if tp + fp else 0.0
    recall = tp / (tp + fn)
    f1 = 2 * precision * recall / (precision + recall) if precision + recall else 0.0
    return Metrics(
        auc=float(roc_auc_score(labels, scores)),
        precision=precision,
        recall=recall,
        f1=f1,
        tp=tp,
        fp=fp,
        tn=tn,
        fn=fn,
        threshold=threshold,
    )
