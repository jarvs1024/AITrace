# src/aitrace/scheduling/lease_reaper.py
from __future__ import annotations

from datetime import datetime

from sqlalchemy import select
from sqlalchemy.orm import Session

from aitrace.core.enums import QueueState, Stage
from aitrace.persistence.models import Round, TaskQueue
from aitrace.persistence.repositories.queue import QueueRepository

_STUCK_STATES = [QueueState.CLEANING.value, QueueState.AI_RUNNING.value]


def reap_expired_leases(session: Session, queue: QueueRepository, now: datetime) -> int:
    """回收过期租约：分阶段提交后进程崩溃会把任务留在 CLEANING/AI_RUNNING，
    认领即提交使这些状态对外可见，但没人再负责推进；租约到期后按重试语义回收，
    避免任务永久卡死。重试次数耗尽则同步把轮次置为 FAILED。"""
    rows = (
        session.execute(
            select(TaskQueue)
            .where(
                TaskQueue.queue_state.in_(_STUCK_STATES),
                TaskQueue.lease_until < now,
            )
            .with_for_update(skip_locked=True)
        )
        .scalars()
        .all()
    )
    reaped = 0
    for row in rows:
        was_clean = row.queue_state == QueueState.CLEANING.value
        state = queue.retry(
            row.task_id,
            row.lease_owner or "",
            row.lease_generation,
            now,
            error={
                "code": "LEASE_EXPIRED",
                "message": f"认领租约过期（{row.queue_state}），按重试回收",
            },
        )
        round_row = session.execute(
            select(Round).where(Round.round_id == row.round_id)
        ).scalar_one_or_none()
        if round_row is not None:
            if state == QueueState.FAILED:
                round_row.stage = Stage.FAILED.value
                round_row.round_status = "FAILED"
                round_row.finished_at = now
            elif was_clean:
                # AI 重试保持 AI_CLASSIFYING：下次认领会重新发布该阶段；
                # 清洗重试回到排队状态，避免监控台停留"清洗中"。
                round_row.stage = Stage.QUEUED.value
        reaped += 1
    session.flush()
    return reaped
