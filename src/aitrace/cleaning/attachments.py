"""上传附件的通用清洗：文本判定、规范化与"头尾+关键行"截断。

附件清洗产物作为独立证据切片落盘（一个附件一个文件），
原始文件保持完整，不清洗不覆盖。
"""

from __future__ import annotations

import hashlib
import re
from dataclasses import dataclass
from pathlib import Path

MAX_CLEANED_BYTES = 2 * 1024 * 1024
HEAD_KEEP_BYTES = 512 * 1024
TAIL_KEEP_BYTES = 512 * 1024
KEY_CONTEXT_LINES = 3

_IMAGE_SUFFIXES = {".png", ".jpg", ".jpeg"}
_IMAGE_MAGIC = (b"\x89PNG\r\n\x1a\n", b"\xff\xd8\xff")
_ANSI_RE = re.compile(r"\x1b\[[0-9;?]*[ -/]*[@-~]")
_CONTROL_RE = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]")
_KEY_RE = re.compile(
    r"(?i)\b(error|err|fail|failed|failure|fatal|panic|timeout|abort|aborted|"
    r"assert|assertion|reset|oom|warn|warning|exception|traceback|"
    r"nvme|scsi|call trace)\b"
)


@dataclass(frozen=True)
class AttachmentLimits:
    max_cleaned_bytes: int = MAX_CLEANED_BYTES
    head_bytes: int = HEAD_KEEP_BYTES
    tail_bytes: int = TAIL_KEEP_BYTES
    key_context_lines: int = KEY_CONTEXT_LINES


@dataclass(frozen=True)
class AttachmentDoc:
    name: str
    kind: str  # text / image / binary / missing
    source_path: str
    original_size: int
    sha256: str
    text: str | None = None
    truncated: bool = False
    note: str | None = None


def clean_attachments(
    paths: list[str],
    *,
    data_dir: Path,
    limits: AttachmentLimits | None = None,
) -> list[AttachmentDoc]:
    """按会话附件清单产出清洗文档；同一内容（sha256）只保留一份。"""
    resolved_limits = limits or AttachmentLimits()
    docs: list[AttachmentDoc] = []
    seen: set[str] = set()
    for raw in paths:
        doc = _clean_one(Path(str(raw)), data_dir, resolved_limits)
        if doc is None:
            continue
        if doc.sha256 and doc.sha256 in seen:
            continue
        if doc.sha256:
            seen.add(doc.sha256)
        docs.append(doc)
    return docs


def _clean_one(path: Path, data_dir: Path, limits: AttachmentLimits) -> AttachmentDoc | None:
    name = path.name or "attachment"
    resolved = _resolve_inside(path, data_dir)
    if resolved is None:
        return AttachmentDoc(
            name=name,
            kind="missing",
            source_path=str(path),
            original_size=0,
            sha256="",
            note="路径不在数据目录内，已跳过",
        )
    try:
        data = resolved.read_bytes()
    except OSError as exc:
        return AttachmentDoc(
            name=name,
            kind="missing",
            source_path=str(resolved),
            original_size=0,
            sha256="",
            note=f"附件读取失败：{exc}",
        )
    digest = hashlib.sha256(data).hexdigest()
    if resolved.suffix.lower() in _IMAGE_SUFFIXES or data.startswith(_IMAGE_MAGIC):
        return AttachmentDoc(
            name=name,
            kind="image",
            source_path=str(resolved),
            original_size=len(data),
            sha256=digest,
            note="图片附件当前不支持多模态解读，仅登记元数据",
        )
    text, decode_note = _decode_text(data)
    if text is None:
        return AttachmentDoc(
            name=name,
            kind="binary",
            source_path=str(resolved),
            original_size=len(data),
            sha256=digest,
            note=decode_note,
        )
    lines = _normalize_lines(text)
    kept, truncated = _truncate(lines, limits)
    header = (
        f"【附件】{name} | 原大小 {len(data)} 字节 | sha256:{digest[:16]}"
        f" | 截断={'是' if truncated else '否'}"
    )
    body = header if not kept else header + "\n" + "\n".join(kept)
    return AttachmentDoc(
        name=name,
        kind="text",
        source_path=str(resolved),
        original_size=len(data),
        sha256=digest,
        text=body,
        truncated=truncated,
        note=decode_note,
    )


def _resolve_inside(path: Path, data_dir: Path) -> Path | None:
    candidate = path if path.is_absolute() else data_dir / path
    try:
        resolved = candidate.resolve()
        root = data_dir.resolve()
    except OSError:
        return None
    if resolved == root or resolved.is_relative_to(root):
        return resolved
    return None


def _decode_text(data: bytes) -> tuple[str | None, str | None]:
    text: str | None = None
    for encoding in ("utf-8", "gbk"):
        try:
            text = data.decode(encoding)
            break
        except UnicodeDecodeError:
            continue
    if text is None:
        text = data.decode("utf-8", errors="replace")
        if _binary_ratio(text) > 0.3:
            return None, "无法按文本解码，按二进制登记"
    if "\x00" in text[:100_000]:
        return None, "检测到 NUL 字节，按二进制登记"
    if _binary_ratio(text) > 0.3:
        return None, "不可打印字符占比过高，按二进制登记"
    return text, None


def _binary_ratio(text: str) -> float:
    sample = text[:200_000]
    if not sample:
        return 0.0
    bad = sum(1 for ch in sample if (ord(ch) < 32 and ch not in "\n\t\r") or ch == "\ufffd")
    return bad / len(sample)


def _normalize_lines(text: str) -> list[str]:
    cleaned = _ANSI_RE.sub("", text.replace("\r\n", "\n").replace("\r", "\n"))
    cleaned = _CONTROL_RE.sub("", cleaned)
    lines = cleaned.split("\n")
    while lines and lines[-1] == "":
        lines.pop()
    result: list[str] = []
    index = 0
    while index < len(lines):
        end = index + 1
        while end < len(lines) and lines[end] == lines[index]:
            end += 1
        run = end - index
        if run == 1:
            result.append(lines[index])
        else:
            result.append(f"{lines[index]}    （连续重复 {run} 次）")
        index = end
    return result


def _truncate(lines: list[str], limits: AttachmentLimits) -> tuple[list[str], bool]:
    total = sum(_line_bytes(line) for line in lines)
    if total <= limits.max_cleaned_bytes:
        return lines, False
    head = _take_head(lines, limits.head_bytes)
    tail = _take_tail(lines, limits.tail_bytes)
    head_end = len(head)
    tail_start = len(lines) - len(tail)
    if tail_start <= head_end:
        # 单行/极少数超大行：头尾已覆盖全文仍超限，按字节硬裁头部
        return _clip_lines(lines, limits.max_cleaned_bytes), True
    selected_idx: set[int] = set()
    for i in range(head_end, tail_start):
        if _KEY_RE.search(lines[i]):
            selected_idx.update(
                range(
                    max(head_end, i - limits.key_context_lines),
                    min(tail_start, i + limits.key_context_lines + 1),
                )
            )
    budget = (
        limits.max_cleaned_bytes
        - sum(_line_bytes(line) for line in head)
        - sum(_line_bytes(line) for line in tail)
    )
    parts: list[str] = list(head)
    used = 0
    previous = head_end
    for i in range(head_end, tail_start):
        if i not in selected_idx:
            continue
        cost = _line_bytes(lines[i])
        if used + cost > budget:
            continue
        if i > previous:
            parts.append(_gap_marker(i - previous))
        parts.append(lines[i])
        used += cost
        previous = i + 1
    if tail_start > previous:
        parts.append(_gap_marker(tail_start - previous))
    parts.extend(tail)
    return parts, True


def _gap_marker(skipped: int) -> str:
    return f"... [已截断 {skipped} 行] ..."


def _take_head(lines: list[str], limit: int) -> list[str]:
    out: list[str] = []
    used = 0
    for line in lines:
        cost = _line_bytes(line)
        if used + cost > limit:
            break
        out.append(line)
        used += cost
    return out or lines[:1]


def _take_tail(lines: list[str], limit: int) -> list[str]:
    out: list[str] = []
    used = 0
    for line in reversed(lines):
        cost = _line_bytes(line)
        if used + cost > limit:
            break
        out.append(line)
        used += cost
    out.reverse()
    return out or lines[-1:]


def _clip_lines(lines: list[str], limit: int) -> list[str]:
    out: list[str] = []
    used = 0
    for line in lines:
        raw = line.encode("utf-8")
        if used + len(raw) + 1 <= limit:
            out.append(line)
            used += len(raw) + 1
            continue
        remain = limit - used - 1
        if remain > 0:
            out.append(raw[:remain].decode("utf-8", errors="ignore"))
        break
    return out


def _line_bytes(line: str) -> int:
    return len(line.encode("utf-8")) + 1
