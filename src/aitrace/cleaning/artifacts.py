from __future__ import annotations

import hashlib
import json
import re
from collections.abc import Sequence
from dataclasses import dataclass, field
from datetime import datetime
from pathlib import Path
from typing import Any

from aitrace.cleaning.attachments import AttachmentDoc
from aitrace.cleaning.slicer import Slice, Slices

_WINDOW_FILES = {
    "baseline": "baseline.txt",
    "error_window": "error_window.txt",
    "tail": "tail.txt",
}
_ATTACHMENTS_DIR = "attachments"


@dataclass
class ArtifactSet:
    paths: dict[str, Path] = field(default_factory=dict)
    referenced_logs: list[dict[str, Any]] = field(default_factory=list)
    metrics: dict[str, Any] = field(default_factory=dict)


class ArtifactWriter:
    def __init__(self, data_dir: Path) -> None:
        self._data_dir = data_dir

    def write(
        self,
        session_id: str,
        round_no: int,
        *,
        summary: dict[str, Any],
        slices: Slices,
        metrics: dict[str, Any],
        now: datetime | None,
        attachments: Sequence[AttachmentDoc] = (),
    ) -> ArtifactSet:
        round_dir = self._data_dir / "evidence" / session_id / f"round_{round_no}"
        round_dir.mkdir(parents=True, exist_ok=True)
        artifacts = ArtifactSet()
        slices_map: dict[str, Slice] = {}
        if slices.baseline:
            slices_map["baseline"] = slices.baseline
        if slices.error_window:
            slices_map["error_window"] = slices.error_window
        if slices.tail:
            slices_map["tail"] = slices.tail
        for window, name in _WINDOW_FILES.items():
            sl = slices_map.get(window)
            if sl is None:
                continue
            path = round_dir / name
            path.write_text("".join(line + "\n" for line in sl.lines), encoding="utf-8")
            digest = hashlib.sha256(path.read_bytes()).hexdigest()
            artifacts.paths[window] = path
            artifacts.referenced_logs.append(
                {
                    "name": name,
                    "source": "delivery",
                    "events_parsed": metrics.get("per_source", {})
                    .get(sl.source, {})
                    .get("events_parsed", 0),
                    "size_bytes": path.stat().st_size,
                    "hash": digest,
                }
            )
        attach_entries = self._write_attachments(round_dir, attachments)
        artifacts.referenced_logs.extend(attach_entries)
        if attach_entries:
            summary = {
                **summary,
                "attachments": [
                    {
                        "name": entry["name"],
                        "kind": entry["kind"],
                        "size_bytes": entry["size_bytes"],
                        "sha256": entry["sha256"],
                        "slice_path": entry.get("slice_path"),
                        "truncated": entry.get("truncated", False),
                    }
                    for entry in attach_entries
                ],
            }
        summary_path = round_dir / "summary.json"
        summary_path.write_text(
            json.dumps(summary, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
        )
        artifacts.paths["summary"] = summary_path
        final_metrics = _with_compression(metrics)
        metrics_path = round_dir / "metrics.json"
        metrics_path.write_text(
            json.dumps(final_metrics, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
        )
        artifacts.paths["metrics"] = metrics_path
        artifacts.metrics = final_metrics
        return artifacts

    def _write_attachments(
        self, round_dir: Path, attachments: Sequence[AttachmentDoc]
    ) -> list[dict[str, Any]]:
        if not attachments:
            return []
        attach_dir = round_dir / _ATTACHMENTS_DIR
        attach_dir.mkdir(parents=True, exist_ok=True)
        entries: list[dict[str, Any]] = []
        for index, doc in enumerate(attachments, start=1):
            entry: dict[str, Any] = {
                "name": doc.name,
                "source": "upload",
                "kind": doc.kind,
                "path": doc.source_path,
                "size_bytes": doc.original_size,
                "sha256": doc.sha256,
                "slice_path": None,
                "truncated": doc.truncated,
                "hash": None,
            }
            if doc.text is not None:
                filename = f"{index:02d}_{_safe_name(doc.name)}.txt"
                slice_path = f"{_ATTACHMENTS_DIR}/{filename}"
                path = attach_dir / filename
                path.write_text(doc.text, encoding="utf-8")
                entry["slice_path"] = slice_path
                entry["size_bytes_slice"] = path.stat().st_size
                entry["hash"] = hashlib.sha256(path.read_bytes()).hexdigest()
            if doc.note:
                entry["note"] = doc.note
            entries.append(entry)
        manifest = round_dir / "attachments.json"
        manifest.write_text(
            json.dumps(entries, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
        )
        return entries


def _safe_name(name: str) -> str:
    cleaned = re.sub(r"[^A-Za-z0-9._-]+", "_", name).strip("._")
    return (cleaned or "attachment")[:64]


def _with_compression(metrics: dict[str, Any]) -> dict[str, Any]:
    per_source: dict[str, Any] = {}
    for source, m in metrics.get("per_source", {}).items():
        original = m.get("original_bytes", 0)
        sliced = m.get("slice_bytes", 0)
        per_source[source] = {
            **m,
            "compression_ratio": round(sliced / original, 4) if original else 0.0,
        }
    return {**metrics, "per_source": per_source}
