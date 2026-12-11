# src/aitrace/runtime/dispatcher.py
from __future__ import annotations

import json
import logging
from typing import Any

import httpx
from sqlalchemy.orm import Session

from aitrace.ai.qoder import CnSdkAdapter, FakeQoder
from aitrace.ai.worker import AIWorker
from aitrace.callback.worker import CallbackWorker
from aitrace.cleaning.rules import RuleSet
from aitrace.cleaning.worker import CleaningWorker
from aitrace.core.audit import AuditService
from aitrace.core.settings import Settings, SettingsError
from aitrace.ingest.log_client import LogClient
from aitrace.knowledge.materialize import MemoryMaterializeWorker
from aitrace.notify.worker import NotifyWorker, build_notify_config_fetcher, build_notify_poster
from aitrace.observability.metrics import MetricsRegistry
from aitrace.persistence.repositories.queue import QueueRepository
from aitrace.scheduling.batch_close import close_batch_if_done
from aitrace.scheduling.lease_reaper import reap_expired_leases
from aitrace.scheduling.pause import abandon_stalled, recover_paused
from aitrace.scheduling.release import sweep_waiting
from aitrace.scheduling.router import route_ready_cleans

logger = logging.getLogger(__name__)


def build_cutoff_rules(settings: Settings) -> RuleSet:
    return RuleSet.load(settings.storage.cutoff_rules_file)


def build_log_client(settings: Settings) -> LogClient | None:
    """未配置读令牌时返回 None，清洗 worker 跳过补拉（与 AI 派发同门）。"""
    if settings.aitest.read_token is None:
        return None
    return LogClient(
        base_url=settings.aitest.base_url,
        read_token=settings.aitest.read_token.get_secret_value(),
        timeout_seconds=settings.aitest.timeout_seconds,
    )


def build_ai_worker(
    settings: Settings,
    *,
    ids: Any,
    clock: Any | None = None,
    token_transport: httpx.BaseTransport | None = None,
    metrics: MetricsRegistry | None = None,
    audit: AuditService | None = None,
) -> AIWorker:
    adapter: Any
    if settings.ai.edition == "fake":
        scenario = settings.ai.fake_scenario_file
        if scenario is None:
            raise SettingsError("AI edition=fake 时必须配置 ai.fake_scenario_file")
        events = json.loads(scenario.read_text(encoding="utf-8")).get("events", [])
        adapter = FakeQoder(events)
    else:
        adapter = CnSdkAdapter(settings.ai)
    return AIWorker(
        settings=settings.ai,
        aitest=settings.aitest,
        adapter=adapter,
        token_transport=token_transport,
        base_dir=settings.storage.data_dir,
        query_timeout=float(settings.ai.query_timeout_seconds),
        ids=ids,
        clock=clock,
        metrics=metrics,
        audit=audit,
    )


def build_callback_worker(
    settings: Settings, *, metrics: MetricsRegistry | None = None
) -> CallbackWorker:
    read_token = settings.aitest.read_token.get_secret_value() if settings.aitest.read_token else ""
    return CallbackWorker(
        client_factory=lambda: httpx.Client(
            timeout=settings.aitest.timeout_seconds, trust_env=False
        ),
        base_url=settings.aitest.base_url,
        read_token=read_token,
        metrics=metrics,
    )


def build_notify_worker(
    settings: Settings, *, clock: Any | None = None, metrics: MetricsRegistry | None = None
) -> NotifyWorker:
    return NotifyWorker(
        None,
        build_notify_config_fetcher(settings.aitest),
        build_notify_poster(),
        clock=clock,
        metrics=metrics,
    )


def run_tick(session: Session, state: Any, owner: str) -> None:
    """一次调度 tick：回收 → 清洗 → 路由 → AI → 释放 → 放弃/恢复 → 回调 → 关账。

    分阶段提交：长耗时阶段（日志补拉/切片、AI 分析）之前先提交认领后的状态，
    监控台与状态接口才能看到 排队 → 清洗中 → AI 分析中 → 完成 的真实迁移；
    崩溃遗留的 CLEANING/AI_RUNNING 由租约回收器兜底。

    放弃在恢复之前执行：暂停过期已超过上限的队列（调度循环长时间停摆后重启的场景）
    按 TOKEN_REQUIRED 放弃任务；其余到期队列走正常恢复。
    """
    settings: Settings = state.settings
    ids = state.ids
    queue = QueueRepository(session, metrics=getattr(state, "metrics", None))

    reap_expired_leases(session, queue, state.clock.now())
    session.commit()

    cleaner = CleaningWorker(
        queue,
        state.cleaning_registry,
        state.cutoff_rules,
        log_client=getattr(state, "log_client", None),
    )
    clean_task = cleaner.claim(session, clock=state.clock, owner=owner)
    if clean_task is not None:
        session.commit()  # 发布"清洗中"
        cleaner.process(
            session,
            clean_task,
            clock=state.clock,
            ids=ids,
            data_dir=settings.storage.data_dir,
        )
    route_ready_cleans(session, queue, ids, state.clock.now(), settings.ai)
    session.commit()  # 发布清洗结果与路由（AI 排队 / 规则直判终态）

    if settings.aitest.read_token is not None:
        ai_task = state.ai_worker.claim(session, state.clock.now(), owner)
        if ai_task is not None:
            session.commit()  # 发布"AI 分析中"（AI_RUNNING + 轮次 AI_CLASSIFYING）
            state.ai_worker.process(session, ai_task, state.clock.now(), owner)
            session.commit()  # 发布结论、报告与回调入队

    now = state.clock.now()
    sweep_waiting(session, queue, ids, now, settings.ai)
    abandon_stalled(session, queue, ids, now, cap_seconds=settings.ai.pause_abandon_seconds)
    recover_paused(session, queue, ids, now)

    if settings.aitest.read_token is not None:
        state.callback_worker.run_once(session, now, owner)

    close_batch_if_done(session, queue, ids, now)

    # 通知消费者：聚合卡片 → 钉钉 webhook；降级失败只伤本任务，不阻塞主链路
    notify_worker = getattr(state, "notify_worker", None)
    if notify_worker is not None:
        notify_worker.run_once(session, queue, now, owner)

    # 独立队列：反馈闭环入队 MEMORY_MATERIALIZE，材料化热记忆文件（temp+rename 原子替换）
    MemoryMaterializeWorker(queue, metrics=getattr(state, "metrics", None)).run_once(
        session, data_dir=settings.storage.data_dir, owner=owner, now=now
    )
