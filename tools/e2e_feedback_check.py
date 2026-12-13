# tools/e2e_feedback_check.py
"""反馈→知识进化闭环的真实端到端验证。

链路：真实 uvicorn 进程 + fake AI → 投递（真实 HTTP）→ 诊断出报告 →
真实 HTTP 反馈 → 校验贡献记账/知识库投影/引用级联/物化任务。

用法：
    TEST_DATABASE_URL=postgresql+psycopg://aitrace:aitrace@127.0.0.1:5432/aitrace_test \
        .venv/bin/python tools/e2e_feedback_check.py
"""

from __future__ import annotations

import os
import socket
import subprocess
import sys
import time
from pathlib import Path

import httpx
from sqlalchemy import create_engine, text

ROOT = Path(__file__).resolve().parents[1]
TEST_DB_URL = os.getenv(
    "TEST_DATABASE_URL",
    "postgresql+psycopg://aitrace:aitrace@127.0.0.1:5432/aitrace_test",
)
TOKEN = "dev-service-token"
BATCH_ID = "BATCH-20261120-0089"  # mock 场景默认批次，日志路径与其预置一致
CASE_ID = "CASE-1021"
LOG_FILES = {
    "test.log": (
        "2026-11-20T10:00:02.000Z CMD nvme power-down @CMD uart_tick=12345\n"
        "2026-11-20T10:53:43.500Z ERROR TimeoutException: uart no response err_code=0x1A\n"
    ),
    "uart.log": "Build ID: X\n@TICK 12345\n",
    "dmesg.log": "2026-11-20T10:00:00.000Z kernel: nvme0n1: probe ok\n",
    "scheduler.log": "2026-11-20T10:00:00Z STATE RUNNING\n2026-11-20T10:55:00Z STATE EXIT\n",
}

_TRUNCATE = """
TRUNCATE TABLE audit_log, attachment, callback_seq, profile, memory_hot_file,
case_contribution, case_library, user_queue, task_queue, batch, report, "round", "session"
RESTART IDENTITY CASCADE
"""


def _free_port() -> int:
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


def _stop(proc: subprocess.Popen[bytes]) -> None:
    if proc.poll() is None:
        proc.terminate()
    try:
        proc.wait(timeout=10)
    except subprocess.TimeoutExpired:
        proc.kill()
        proc.wait(timeout=10)


def _start(command: list[str], url: str, env: dict[str, str], timeout: float = 20.0):
    proc = subprocess.Popen(
        command, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, env=env, cwd=ROOT
    )
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if proc.poll() is not None:
            out = proc.stdout.read().decode(errors="replace") if proc.stdout else ""
            raise RuntimeError(f"服务提前退出 rc={proc.returncode}:\n{out[-3000:]}")
        try:
            if httpx.get(f"{url}/api/v1/health", timeout=0.5, trust_env=False).status_code == 200:
                return proc
        except httpx.HTTPError:
            pass
        time.sleep(0.1)
    _stop(proc)
    raise RuntimeError(f"服务未在 {timeout}s 内就绪：{url}")


def _seed_logs(data_dir: Path) -> None:
    """把四路日志预置到 aitrace 的 rawlogs 根目录，路径与清洗侧解析规则一致。"""
    for name, content in LOG_FILES.items():
        p = data_dir / "rawlogs" / BATCH_ID / "var/log/aitest" / CASE_ID / name
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(content, encoding="utf-8")


def _payload() -> dict[str, object]:
    return {
        "product_id": "ssd_9560",
        "batch_id": BATCH_ID,
        "trigger_user_id": "zhangsan",
        "hardware_type": "SSD",
        "env_topology": {
            "host_ip": "10.12.8.45",
            "host_boot_time_utc": 1795104000,
            "devices": [
                {
                    "device_id": "D1",
                    "pcie_bdf": "0000:3b:00.0",
                    "device_node": "/dev/nvme0n0",
                    "model": "AliFlash V6 3.84T",
                    "sn": "SN-20240315-XXXX",
                    "fw_version": "8.1.2.3",
                    "slot": "SLOT-3",
                }
            ],
        },
        "git_context": {
            "repo_url": "https://gitlab.internal/ssd-qa/nvme-auto.git",
            "commit_id": "a9c4e12f",
        },
        "failed_cases": [
            {
                "case_id": CASE_ID,
                "script_path": "tests/stress/test_io_reset.py::test_hot_reset",
                "failed_at_utc": 1795105200,
                "env_binding": {"device_id": "D1"},
                "logs": {
                    "test_log_path": f"/logs/{BATCH_ID}/var/log/aitest/{CASE_ID}/test.log",
                    "uart_log_path": f"/logs/{BATCH_ID}/var/log/aitest/{CASE_ID}/uart.log",
                    "kernel_log_path": f"/logs/{BATCH_ID}/var/log/aitest/{CASE_ID}/dmesg.log",
                    "scheduler_log_path": (
                        f"/logs/{BATCH_ID}/var/log/aitest/{CASE_ID}/scheduler.log"
                    ),
                },
            }
        ],
        "passed_cases": [{"case_id": "CASE-0987", "script_path": "tests/ok.py"}],
    }


def _wait_report(engine, session_id: str, timeout: float = 180.0):
    deadline = time.monotonic() + timeout
    last = None
    while time.monotonic() < deadline:
        with engine.connect() as conn:
            row = conn.execute(
                text(
                    'SELECT r.round_no, r.round_status, r.report_id FROM "round" r '
                    "WHERE r.session_id = :sid ORDER BY r.round_no DESC LIMIT 1"
                ),
                {"sid": session_id},
            ).fetchone()
            last = row
            if row and row[2]:
                return row
        time.sleep(0.5)
    raise TimeoutError(f"未在 {timeout}s 内拿到报告，最后状态：{last}")


def main() -> int:
    subprocess.run(
        [sys.executable, "-m", "alembic", "-x", f"db_url={TEST_DB_URL}", "upgrade", "head"],
        check=True,
        cwd=ROOT,
    )
    engine = create_engine(TEST_DB_URL)
    with engine.begin() as conn:
        conn.execute(text(_TRUNCATE))

    data_dir = ROOT / "data" / "e2e-feedback"
    _seed_logs(data_dir)
    aitrace_port, mock_port = _free_port(), _free_port()
    aitrace_url = f"http://127.0.0.1:{aitrace_port}"
    mock_url = f"http://127.0.0.1:{mock_port}"

    aitrace_proc = _start(
        [
            sys.executable,
            "-m",
            "uvicorn",
            "aitrace.api.app:create_app",
            "--factory",
            "--port",
            str(aitrace_port),
            "--log-level",
            "warning",
        ],
        aitrace_url,
        env={
            **os.environ,
            "AITRACE_SERVICE_TOKEN": TOKEN,
            "AITRACE_DATABASE__DSN": TEST_DB_URL,
            "AITRACE_AI__EDITION": "fake",
            "AITRACE_AI__FAKE_SCENARIO_FILE": str(ROOT / "tests/fixtures/ai_fake_scenario.json"),
            "AITRACE_STORAGE__DATA_DIR": str(data_dir),
            "AITRACE_STORAGE__L2_QUOTA_BYTES": str(8 * 1024**3),
            "AITRACE_STORAGE__PROFILE_DOMAINS_DIR": str(ROOT / "deploy/config/domains"),
            "AITRACE_STORAGE__CUTOFF_RULES_FILE": str(ROOT / "deploy/config/rules/cutoff.yaml"),
            "AITRACE_AITEST__BASE_URL": f"http://127.0.0.1:{mock_port}",
            "AITRACE_AITEST__READ_TOKEN": "mock-read-token",
        },
    )
    mock_proc = None
    try:
        mock_proc = _start(
            [
                sys.executable,
                "-m",
                "uvicorn",
                "aitest_mock.main:app",
                "--port",
                str(mock_port),
                "--log-level",
                "warning",
            ],
            f"http://127.0.0.1:{mock_port}",
            env={
                **os.environ,
                "AITRACE_BASE_URL": aitrace_url,
                "AITRACE_SERVICE_TOKEN": TOKEN,
                "AITEST_READ_TOKEN": "mock-read-token",
            },
            timeout=10.0,
        )

        headers = {"Authorization": f"Bearer {TOKEN}"}
        print("▶ 1. 投递（经 mock /deliver，真实 HTTP 转发到 aitrace）")
        r = httpx.post(
            f"{mock_url}/api/v1/aitest/deliver",
            json={"batch_id": BATCH_ID},
            headers={"X-Aitest-Read-Token": "mock-read-token"},
            timeout=15,
            trust_env=False,
        )
        print(f"  HTTP {r.status_code} {r.text[:300]}")
        r.raise_for_status()
        body = r.json()
        session_id = body["sessions"][0]["session_id"]
        case_id = body["sessions"][0]["case_id"]
        print(f"  ✔ session_id={session_id} case_id={case_id}")

        print("▶ 2. 等待 fake AI 出诊断报告")
        round_no, round_status, report_id = _wait_report(engine, session_id)
        print(f"  ✔ round_no={round_no} round_status={round_status} report_id={report_id}")

        print("▶ 3. 反馈 VALID（真实 HTTP）")
        r = httpx.post(
            f"{aitrace_url}/api/v1/aitrace/feedback",
            json={
                "session_id": session_id,
                "batch_id": BATCH_ID,
                "case_id": case_id,
                "reviewer": "zhangsan",
                "action": "VALID",
            },
            headers=headers,
            timeout=10,
            trust_env=False,
        )
        print(f"  HTTP {r.status_code} {r.text[:300]}")
        r.raise_for_status()
        fb = r.json()
        assert fb["status"] == "applied", fb
        assert fb["version"] == 1, fb
        print(f"  ✔ feedback_id={fb['feedback_id']} version={fb['version']}")

        print("▶ 4. 重复反馈幂等")
        r2 = httpx.post(
            f"{aitrace_url}/api/v1/aitrace/feedback",
            json={
                "session_id": session_id,
                "batch_id": BATCH_ID,
                "case_id": case_id,
                "reviewer": "zhangsan",
                "action": "VALID",
            },
            headers=headers,
            timeout=10,
            trust_env=False,
        )
        print(f"  HTTP {r2.status_code} {r2.text[:300]}")
        assert r2.json()["status"] == "idempotent", r2.json()
        print("  ✔ 幂等命中")

        print("▶ 5. 校验数据库闭环")
        with engine.connect() as conn:
            contrib = conn.execute(
                text(
                    "SELECT kind, status, category, feedback_version FROM case_contribution "
                    "WHERE session_id = :sid"
                ),
                {"sid": session_id},
            ).fetchall()
            print(f"  case_contribution: {contrib}")
            lib = conn.execute(
                text(
                    "SELECT entry_status, category, confirm_count, version FROM case_library "
                    'WHERE domain_id = (SELECT domain_id FROM "session" WHERE session_id = :sid)'
                ),
                {"sid": session_id},
            ).fetchall()
            print(f"  case_library: {lib}")
            rstat = conn.execute(
                text('SELECT round_status, feedback FROM "round" WHERE session_id = :sid'),
                {"sid": session_id},
            ).fetchall()
            print(f"  round: {rstat}")
            tasks = conn.execute(
                text(
                    "SELECT task_type, queue_state, queue_key FROM task_queue "
                    "WHERE task_type IN ('memory_materialize','notify')"
                )
            ).fetchall()
            print(f"  task_queue: {tasks}")

        assert len(contrib) == 1, contrib
        assert contrib[0][1] == "active", contrib
        assert rstat[0][0] == "VALID", rstat
        assert lib and lib[0][0] == "valid", lib

        print("▶ 6. 反馈 INVALID + 修正 → 撤回旧版并重算投影")
        r3 = httpx.post(
            f"{aitrace_url}/api/v1/aitrace/feedback",
            json={
                "session_id": session_id,
                "batch_id": BATCH_ID,
                "case_id": case_id,
                "reviewer": "lisisi",
                "action": "INVALID",
                "correction": {
                    "root_cause_category": "TEST_ENV_ERROR",
                    "reason": "PCIe 转接卡接触不良，属环境问题",
                },
            },
            headers=headers,
            timeout=10,
            trust_env=False,
        )
        print(f"  HTTP {r3.status_code} {r3.text[:300]}")
        r3.raise_for_status()
        assert r3.json()["version"] == 2, r3.json()

        with engine.connect() as conn:
            contrib = conn.execute(
                text(
                    "SELECT feedback_version, kind, status FROM case_contribution "
                    "WHERE session_id = :sid ORDER BY feedback_version"
                ),
                {"sid": session_id},
            ).fetchall()
            lib = conn.execute(
                text(
                    "SELECT entry_status, category, correction FROM case_library "
                    'WHERE domain_id = (SELECT domain_id FROM "session" WHERE session_id = :sid)'
                ),
                {"sid": session_id},
            ).fetchall()
            print(f"  case_contribution: {contrib}")
            print(f"  case_library: {lib}")
        assert [c[2] for c in contrib] == ["withdrawn", "active"], contrib
        assert lib[0][0] == "observing", lib
        assert lib[0][1] == "TEST_ENV_ERROR", lib

        print("\n✅ 端到端全链路验证通过")
        return 0
    finally:
        if mock_proc:
            _stop(mock_proc)
        _stop(aitrace_proc)
        engine.dispose()


if __name__ == "__main__":
    raise SystemExit(main())
