# src/aitrace/knowledge/prescreen.py
from __future__ import annotations

from collections import deque
from dataclasses import dataclass
from datetime import datetime

from sqlalchemy import select
from sqlalchemy.orm import Session

from aitrace.persistence.models import CaseContribution, CaseLibrary

_OBSERVATION_LIMIT = 5

# 同轮同指纹只计一次命中：AI 任务重试会以同一 round_id 重入，需防 use_hits 虚增。
# 进程内去重即可满足口径（use_hits 是软指标，看板口径本身用近似值）。
_SEEN: deque[str] = deque(maxlen=10_000)


@dataclass(frozen=True)
class MemoryHit:
    category: str
    correction: str | None
    conclusion: str
    observing: bool
    hits: int
    confirm_count: int


def prescreen_case_library(
    session: Session,
    *,
    domain_id: str,
    stable_fingerprint: str | None,
    round_id: str,
    now: datetime,
) -> MemoryHit | None:
    if not stable_fingerprint:
        return None
    key = f"{round_id}\u0000{stable_fingerprint}"
    recorded = key in _SEEN
    row = session.execute(
        select(CaseLibrary).where(
            CaseLibrary.domain_id == domain_id,
            CaseLibrary.stable_fingerprint == stable_fingerprint,
        )
    ).scalar_one_or_none()
    if row is None:
        return None
    # 前 5 次命中仍按观察期处理（只作参考、不加分），第 6 次起毕业
    observing = row.entry_status == "observing" and row.observation_hits < _OBSERVATION_LIMIT
    if not recorded:
        row.use_hits += 1
        if observing:
            _advance_observation(session, row, domain_id, stable_fingerprint, now)
        _SEEN.append(key)
        session.flush()
    return MemoryHit(
        category=row.category,
        correction=row.correction,
        conclusion=row.ai_conclusion,
        observing=observing,
        hits=row.use_hits,
        confirm_count=row.confirm_count,
    )


def _advance_observation(
    session: Session,
    row: CaseLibrary,
    domain_id: str,
    stable_fingerprint: str,
    now: datetime,
) -> None:
    """观察计数下沉到最新 active 教训贡献（规格 S23），案例库字段仅做投影。

    新教训贡献写入后从 0 重新进入观察期；此处不可只加库字段，
    否则下一次反馈投影会按贡献行的 0 把进度冲掉。
    """
    lesson = session.execute(
        select(CaseContribution)
        .where(
            CaseContribution.domain_id == domain_id,
            CaseContribution.stable_fingerprint == stable_fingerprint,
            CaseContribution.kind == "lesson",
            CaseContribution.status == "active",
        )
        .order_by(CaseContribution.created_at.desc())
        .limit(1)
    ).scalar_one_or_none()
    if lesson is not None:
        lesson.observation_hits += 1
        lesson.updated_at = now
        row.observation_hits = lesson.observation_hits
    else:
        # 历史数据没有贡献行时退化为库级计数，避免进度停滞
        row.observation_hits += 1
    if row.observation_hits >= _OBSERVATION_LIMIT:
        row.entry_status = "lesson"
