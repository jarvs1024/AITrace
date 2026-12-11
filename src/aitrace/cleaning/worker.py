from __future__ import annotations

import json
import logging
from datetime import datetime
from pathlib import Path

from sqlalchemy import select
from sqlalchemy.orm import Session

from aitrace.callback.enqueue import enqueue_result
from aitrace.cleaning.artifacts import ArtifactWriter
from aitrace.cleaning.attachments import clean_attachments
from aitrace.cleaning.pipeline import PipelineOutcome, run_pipeline
from aitrace.cleaning.registry import CleaningRegistry
from aitrace.cleaning.rules import RuleSet
from aitrace.core.enums import QueueState, Stage
from aitrace.core.ids import SystemClock, UuidIdGenerator
from aitrace.ingest.log_client import LogClient, LogFetchError
from aitrace.notify.enqueue import enqueue_case_notify
from aitrace.persistence.models import Report, Round, SessionModel, TaskQueue
from aitrace.persistence.repositories.queue import QueueRepository

logger = logging.getLogger(__name__)


class CleaningWorker:
    def __init__(
        self,
        queue: QueueRepository,
        registry: CleaningRegistry,
        rules: RuleSet,
        *,
        log_client: LogClient | None = None,
    ) -> None:
        self._queue = queue
        self._registry = registry
        self._rules = rules
        self._log_client = log_client

    def claim(
        self,
        session: Session,
        *,
        clock: SystemClock,
        owner: str,
    ) -> TaskQueue | None:
        """领清洗任务并发布 CLEANING 状态：调用方应在 process 之前提交事务，
        让监控台/状态接口在长耗时处理前看到"清洗中"。"""
        task = self._queue.claim_clean(owner, clock.now())
        if task is None:
            return None
        round_row = session.execute(
            select(Round).where(Round.round_id == task.round_id)
        ).scalar_one()
        if round_row.stage == Stage.QUEUED.value:
            round_row.stage = Stage.CLEANING.value
        session.flush()
        return task

    def run_once(
        self,
        session: Session,
        *,
        clock: SystemClock,
        ids: UuidIdGenerator,
        data_dir: Path,
        owner: str,
    ) -> int:
        task = self.claim(session, clock=clock, owner=owner)
        if task is None:
            return 0
        self.process(session, task, clock=clock, ids=ids, data_dir=data_dir)
        return 1

    def process(
        self,
        session: Session,
        task: TaskQueue,
        *,
        clock: SystemClock,
        ids: UuidIdGenerator,
        data_dir: Path,
    ) -> str:
        try:
            return self.process_one(session, task, clock=clock, ids=ids, data_dir=data_dir)
        except Exception as exc:
            # 认领已提交，意外异常必须在这里收敛为可重试/失败状态，
            # 否则任务会滞留在 CLEANING 直到租约回收。
            logger.exception("清洗任务异常 task_id=%s", task.task_id)
            state = self._queue.retry(
                task.task_id,
                task.lease_owner or "",
                task.lease_generation,
                clock.now(),
                error={
                    "code": "CLEAN_INTERNAL",
                    "message": (str(exc) or type(exc).__name__)[:300],
                },
            )
            if state == QueueState.FAILED:
                round_row = session.execute(
                    select(Round).where(Round.round_id == task.round_id)
                ).scalar_one_or_none()
                if round_row is not None:
                    round_row.stage = Stage.FAILED.value
                    round_row.round_status = "FAILED"
                    round_row.finished_at = clock.now()
            session.flush()
            return "error"

    def _pull_missing_logs(self, task: TaskQueue, raw_root: Path) -> None:
        """本地 L2 缺失的声明日志经 aitest 日志接口补拉；单源失败只标注缺口不阻塞清洗。"""
        client = self._log_client
        if client is None:
            return
        # 先浅拷贝再改动：payload 是普通 JSONB，原地改原 dict 对象会让
        # 已提交状态同步变化，等值回赋时 SQLAlchemy 判为 unchanged 而漏写库
        payload = dict(task.payload or {})
        logs = payload.get("logs") or {}
        failures = dict(payload.get("log_pull_errors") or {})
        failed_at_utc = payload.get("failed_at_utc")
        for field_name, path in logs.items():
            if not isinstance(path, str) or (raw_root / path).is_file():
                continue
            try:
                client.download_to(
                    path=path,
                    dest=raw_root / path,
                    failed_at_utc=failed_at_utc if isinstance(failed_at_utc, int) else None,
                )
            except LogFetchError as exc:
                failures[field_name] = {
                    "code": exc.code,
                    "message": exc.message,
                    "path": path,
                }
        if failures:
            payload["log_pull_errors"] = failures
            task.payload = dict(payload)

    def process_one(
        self,
        session: Session,
        task: TaskQueue,
        *,
        clock: SystemClock,
        ids: UuidIdGenerator,
        data_dir: Path,
    ) -> str:
        now = clock.now()
        session_row = session.get(SessionModel, task.session_id)
        if session_row is None:
            raise ValueError(f"会话不存在：{task.session_id}")
        # 守卫通过即说明 session_id 命中了真实会话行；清洗任务行由路由保证非空
        assert task.session_id is not None
        round_row = session.execute(
            select(Round).where(Round.round_id == task.round_id)
        ).scalar_one()
        started = now
        if round_row.stage == Stage.QUEUED.value:
            round_row.stage = Stage.CLEANING.value
        raw_root = data_dir / "rawlogs" / task.batch_id
        self._pull_missing_logs(task, raw_root)
        outcome = run_pipeline(
            payload=task.payload or {},
            authoritative={
                "product_id": task.product_id,
                "batch_id": task.batch_id,
                "case_id": task.case_id,
                "trigger_user_id": task.queue_key,
                "hardware_type": session_row.hardware_type,
                "env_topology": session_row.env_topology,
                "git_context": session_row.git_context,
            },
            raw_root=raw_root,
            profile=None,
            rules=self._rules,
            registry=self._registry,
        )
        duration_ms = int((clock.now() - started).total_seconds() * 1000)
        # 完成时间取流水线结束后的真实时刻：tick 的 now 是派发快照，
        # 补拉日志/切片耗时较长时会让 finished_at 早于实际完成。
        finished = clock.now()
        step = {
            "step": "CLEANING",
            "title": "多源日志脱水与切片",
            "start": started.isoformat(),
            "end": finished.isoformat(),
            "duration_ms": duration_ms,
            "summary": outcome.summary.get("status", ""),
            "status": "SUCCESS" if outcome.status != "failed" else "FAILED",
        }
        if outcome.status == "failed":
            return self._fail(session, task, round_row, outcome, finished)
        session_row.stable_fingerprint = outcome.stable_fp
        round_row.exact_fingerprint = outcome.exact_fp
        attach_docs = clean_attachments(
            [str(p) for p in (task.payload or {}).get("attach_paths") or []],
            data_dir=data_dir,
        )
        writer = ArtifactWriter(data_dir)
        artifacts = writer.write(
            task.session_id,
            round_row.round_no,
            summary=outcome.summary,
            slices=outcome.slices,
            metrics=outcome.metrics,
            now=now,
            attachments=attach_docs,
        )
        # 清洗步骤随 L1 产物落盘：AI 路径的报告由 AI worker 生成，
        # 需要这里提供的分阶段耗时才能合并成完整步骤链。
        step_path = (
            data_dir
            / "evidence"
            / task.session_id
            / f"round_{round_row.round_no}"
            / "cleaning_step.json"
        )
        try:
            step_path.write_text(json.dumps(step, ensure_ascii=False), encoding="utf-8")
        except OSError:
            logger.warning("清洗步骤落盘失败（不影响主链）：%s", step_path)
        if outcome.status == "rule_hit":
            report = Report(
                report_id=ids.new("RP"),
                round_id=round_row.round_id,
                fault_info={
                    "product": task.product_id,
                    "symptom": outcome.rule_hit.line if outcome.rule_hit else "",
                    "env_topology": {
                        "host_ip": (session_row.env_topology or {}).get("host_ip", "-")
                    },
                },
                result={
                    "root_cause": {
                        "category": (
                            outcome.rule_hit.category if outcome.rule_hit else "TEST_ENV_ERROR"
                        ),
                        "detail": outcome.rule_hit.detail if outcome.rule_hit else "",
                        "evidence": [],
                    },
                    "solution": None,
                    "confidence": None,
                    "gap_note": None,
                },
                confidence_breakdown=[],
                evidence=[],
                referenced_logs=artifacts.referenced_logs,
                process_steps=[step],
                citation={"citing_status": "NONE"},
                gap_note=None,
                created_at=finished,
            )
            session.add(report)
            session.flush()
            round_row.report_id = report.report_id
            round_row.stage = Stage.COMPLETED.value
            round_row.round_status = "AWAITING_FEEDBACK"
            round_row.finished_at = finished
            self._queue.finish(
                task.task_id,
                task.lease_owner or "",
                task.lease_generation,
                QueueState.DONE,
                finished,
            )
            enqueue_result(
                session,
                self._queue,
                ids,
                task=task,
                report_payload={
                    "root_cause": {
                        "category": (
                            outcome.rule_hit.category if outcome.rule_hit else "TEST_ENV_ERROR"
                        ),
                        "detail": outcome.rule_hit.detail if outcome.rule_hit else "",
                        "evidence": [],
                    },
                    "solution": None,
                    "confidence": None,
                    "gap_note": None,
                },
                citation={"citing_status": "NONE"},
                now=finished,
            )
            enqueue_case_notify(
                session,
                self._queue,
                ids,
                session_row=session_row,
                round_id=round_row.round_id,
                round_no=round_row.round_no,
                category=(outcome.rule_hit.category if outcome.rule_hit else "TEST_ENV_ERROR"),
                detail=outcome.rule_hit.detail if outcome.rule_hit else "",
                confidence=None,
                now=finished,
            )
            return "rule_hit"
        round_row.finished_at = finished
        self._queue.finish(
            task.task_id,
            task.lease_owner or "",
            task.lease_generation,
            QueueState.READY,
            finished,
        )
        return "ready"

    def _fail(
        self,
        session: Session,
        task: TaskQueue,
        round_row: Round,
        outcome: PipelineOutcome,
        now: datetime,
    ) -> str:
        if task.attempts == 0:
            self._queue.retry(
                task.task_id,
                task.lease_owner or "",
                task.lease_generation,
                now,
                error=outcome.error or {"code": "CLEAN_FAILED", "message": "清洗失败"},
            )
            return "failed"
        round_row.stage = Stage.FAILED.value
        round_row.round_status = "FAILED"
        round_row.finished_at = now
        self._queue.finish(
            task.task_id,
            task.lease_owner or "",
            task.lease_generation,
            QueueState.FAILED,
            now,
            error=outcome.error,
        )
        return "failed"
