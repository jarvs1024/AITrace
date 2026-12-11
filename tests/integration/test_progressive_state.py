# tests/integration/test_progressive_state.py
from __future__ import annotations

from datetime import timedelta
from pathlib import Path

import httpx
from pydantic import SecretStr
from sqlalchemy import select, update
from sqlalchemy.orm import Session, sessionmaker

from aitrace.ai.worker import AIWorker
from aitrace.api.schemas import DeliveryPayload
from aitrace.cleaning.registry import CleaningRegistry
from aitrace.cleaning.rules import RuleSet
from aitrace.cleaning.worker import CleaningWorker
from aitrace.core.enums import QueueState, Stage, TaskType
from aitrace.core.ids import SystemClock, UuidIdGenerator
from aitrace.core.settings import AISettings, AitestSettings, Settings
from aitrace.ingest.service import IngestService
from aitrace.persistence.models import Round, TaskQueue, UserQueue
from aitrace.persistence.repositories.queue import QueueRepository
from aitrace.profiles.loader import load_profiles
from aitrace.profiles.resolver import ProfileResolver
from aitrace.runtime.dispatcher import build_ai_worker
from aitrace.scheduling.lease_reaper import reap_expired_leases
from tests.conftest import requires_db

pytestmark = requires_db


def _deliver(session: Session, data_dir: Path) -> str:
    payload = DeliveryPayload.model_validate(
        {
            "product_id": "ssd_9560",
            "batch_id": "BATCH-STATE-0001",
            "trigger_user_id": "wangwu",
            "hardware_type": "SSD",
            "env_topology": {
                "host_ip": "10.20.68.114",
                "host_boot_time_utc": 1768874400,
                "devices": [
                    {
                        "device_id": "nvme0n1",
                        "pcie_bdf": "01:00.0",
                        "device_node": "/dev/nvme0n1",
                        "model": "M9560",
                        "sn": "SN-9560-001",
                        "fw_version": "FW-2.4.1",
                        "slot": "3",
                    }
                ],
            },
            "git_context": {"repo_url": "git@x:y.git", "commit_id": "abc123"},
            "failed_cases": [
                {
                    "case_id": "CASE-state",
                    "script_path": "/cases/x.py",
                    "failed_at_utc": 1768877624000,
                    "env_binding": {"device_id": "nvme0n1"},
                    "logs": {
                        "test_log_path": str(data_dir / "test.txt"),
                        "uart_log_path": str(data_dir / "uart.txt"),
                        "kernel_log_path": str(data_dir / "dmesg.txt"),
                        "scheduler_log_path": str(data_dir / "scheduler.txt"),
                    },
                }
            ],
            "passed_cases": [],
        }
    )
    registry = load_profiles(Path("deploy/config/domains"))
    resolver = ProfileResolver(registry)
    outcome = IngestService(session, resolver, SystemClock(), UuidIdGenerator()).deliver(payload)
    session.flush()
    return outcome.response.sessions[0].session_id


def _fresh_session(db_engine) -> Session:
    return sessionmaker(bind=db_engine)()  # 模拟监控台/状态接口的独立读连接


def _round(session: Session, session_id: str) -> Round:
    return session.execute(select(Round).where(Round.session_id == session_id)).scalar_one()


def _task(session: Session, session_id: str) -> TaskQueue:
    return session.execute(
        select(TaskQueue).where(
            TaskQueue.session_id == session_id,
            TaskQueue.task_type.in_([TaskType.CASE_CLEAN.value, TaskType.CASE_AI.value]),
        )
    ).scalar_one()


def _clean_worker(session: Session) -> CleaningWorker:
    queue = QueueRepository(session)
    return CleaningWorker(
        queue,
        CleaningRegistry(),
        RuleSet.load(Path("deploy/config/rules/cutoff.yaml")),
    )


def _ai_worker(tmp_path: Path, test_settings: Settings) -> AIWorker:
    fake_file = tmp_path / "scenario.json"
    fake_file.write_text('{"events": []}', encoding="utf-8")
    settings = test_settings.model_copy(
        update={
            "ai": AISettings(edition="fake", fake_scenario_file=fake_file),
            "aitest": AitestSettings(base_url="http://mock", read_token=SecretStr("read-t")),
        }
    )
    return build_ai_worker(
        settings,
        ids=UuidIdGenerator(),
        token_transport=httpx.MockTransport(lambda request: httpx.Response(200, json={"ok": True})),
    )


def test_clean_claim_is_visible_before_processing(
    db_session: Session, db_engine, tmp_path: Path
) -> None:
    # 分阶段提交契约：认领清洗任务并提交后，另一个连接必须能看到
    # 任务 CLEANING 与轮次 CLEANING（监控台"清洗中"计数依赖此可见性）。
    session_id = _deliver(db_session, tmp_path)
    worker = _clean_worker(db_session)
    claimed = worker.claim(db_session, clock=SystemClock(), owner="w1")
    assert claimed is not None
    db_session.commit()

    with _fresh_session(db_engine) as other:
        task = _task(other, session_id)
        assert task.queue_state == QueueState.CLEANING.value
        assert task.lease_owner == "w1"
        assert _round(other, session_id).stage == Stage.CLEANING.value


def test_ai_claim_is_visible_before_analysis(
    db_session: Session, db_engine, tmp_path: Path, test_settings: Settings
) -> None:
    # 认领 AI 任务并提交后，独立连接应看到 AI_RUNNING、轮次 AI_CLASSIFYING、
    # 用户队列 in_flight=1（"AI 分析中"与并发占用计数依赖此可见性）。
    session_id = _deliver(db_session, tmp_path)
    db_session.execute(
        update(TaskQueue)
        .where(TaskQueue.session_id == session_id)
        .values(task_type=TaskType.CASE_AI.value, queue_state=QueueState.READY.value)
    )
    db_session.commit()

    worker = _ai_worker(tmp_path, test_settings)
    claimed = worker.claim(db_session, SystemClock().now(), "w1")
    assert claimed is not None
    db_session.commit()

    with _fresh_session(db_engine) as other:
        task = _task(other, session_id)
        assert task.queue_state == QueueState.AI_RUNNING.value
        assert _round(other, session_id).stage == Stage.AI_CLASSIFYING.value
        user_queue = other.execute(
            select(UserQueue).where(UserQueue.queue_key == "wangwu")
        ).scalar_one()
        assert user_queue.in_flight == 1


def test_expired_clean_lease_is_reaped_back_to_pending(
    db_session: Session, db_engine, tmp_path: Path
) -> None:
    # 分阶段提交后进程崩溃会把任务留在 CLEANING；租约到期必须回收为 PENDING，
    # 轮次回到 QUEUED，等待下一次派发而不是永久卡死。
    session_id = _deliver(db_session, tmp_path)
    queue = QueueRepository(db_session)
    claimed = queue.claim_clean("w1", SystemClock().now())
    assert claimed is not None
    db_session.commit()

    later = SystemClock().now() + timedelta(seconds=601)
    db_session.execute(
        update(TaskQueue)
        .where(TaskQueue.session_id == session_id)
        .values(lease_until=SystemClock().now() - timedelta(seconds=1))
    )
    db_session.commit()

    reaped = reap_expired_leases(db_session, queue, later)
    db_session.commit()
    assert reaped == 1

    with _fresh_session(db_engine) as other:
        task = _task(other, session_id)
        assert task.queue_state == QueueState.PENDING.value
        assert task.attempts == 1
        assert task.error["code"] == "LEASE_EXPIRED"
        assert _round(other, session_id).stage == Stage.QUEUED.value


def test_expired_ai_lease_exhausted_marks_round_failed(
    db_session: Session, db_engine, tmp_path: Path, test_settings: Settings
) -> None:
    # AI 认领崩溃且重试耗尽：任务 FAILED 之外，轮次必须同步 FAILED，
    # 否则会话永远停在"分析中"。
    session_id = _deliver(db_session, tmp_path)
    db_session.execute(
        update(TaskQueue)
        .where(TaskQueue.session_id == session_id)
        .values(
            task_type=TaskType.CASE_AI.value,
            queue_state=QueueState.READY.value,
            max_attempts=1,
        )
    )
    db_session.commit()

    worker = _ai_worker(tmp_path, test_settings)
    claimed = worker.claim(db_session, SystemClock().now(), "w1")
    assert claimed is not None
    db_session.commit()

    later = SystemClock().now() + timedelta(seconds=601)
    db_session.execute(
        update(TaskQueue)
        .where(TaskQueue.session_id == session_id)
        .values(lease_until=SystemClock().now() - timedelta(seconds=1))
    )
    db_session.commit()

    reaped = reap_expired_leases(db_session, QueueRepository(db_session), later)
    db_session.commit()
    assert reaped == 1

    with _fresh_session(db_engine) as other:
        task = _task(other, session_id)
        assert task.queue_state == QueueState.FAILED.value
        round_row = _round(other, session_id)
        assert round_row.stage == Stage.FAILED.value
        assert round_row.round_status == "FAILED"
