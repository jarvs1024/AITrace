# tests/unit/test_attachments.py
from pathlib import Path

from aitrace.cleaning.attachments import AttachmentLimits, clean_attachments

_LIMITS = AttachmentLimits(
    max_cleaned_bytes=4096,
    head_bytes=1024,
    tail_bytes=1024,
    key_context_lines=2,
)


def _write(tmp_path: Path, name: str, data: bytes) -> Path:
    path = tmp_path / "rawlogs" / "B1" / "uploads" / name
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(data)
    return path


def test_text_attachment_is_sanitized_and_collapsed(tmp_path: Path) -> None:
    content = (
        b"\x1b[31mERROR\x1b[0m nvme timeout\r\n" + b"spam line\n" * 5 + b"tail line\n"
    )
    path = _write(tmp_path, "extra.log", content)
    docs = clean_attachments([str(path)], data_dir=tmp_path)
    assert len(docs) == 1
    doc = docs[0]
    assert doc.kind == "text"
    assert doc.truncated is False
    assert "\x1b" not in (doc.text or "")
    assert "ERROR nvme timeout" in (doc.text or "")
    assert "连续重复 5 次" in (doc.text or "")
    assert doc.text is not None and doc.text.startswith("【附件】extra.log")


def test_gbk_text_is_decoded(tmp_path: Path) -> None:
    path = _write(tmp_path, "gbk.log", "错误日志：超时".encode("gbk"))
    doc = clean_attachments([str(path)], data_dir=tmp_path)[0]
    assert doc.kind == "text"
    assert "错误日志：超时" in (doc.text or "")


def test_large_text_keeps_head_tail_and_key_lines(tmp_path: Path) -> None:
    lines = [f"filler-{i} " + "x" * 80 for i in range(200)]
    lines[100] = "ERROR: device timeout on reset"
    path = _write(tmp_path, "big.log", ("\n".join(lines) + "\n").encode("utf-8"))
    doc = clean_attachments([str(path)], data_dir=tmp_path, limits=_LIMITS)[0]
    assert doc.kind == "text"
    assert doc.truncated is True
    text = doc.text or ""
    assert "filler-0" in text  # 头部保留
    assert "filler-199" in text  # 尾部保留
    assert "ERROR: device timeout on reset" in text  # 关键行保留
    assert "已截断" in text
    assert len(text.encode("utf-8")) <= _LIMITS.max_cleaned_bytes + 512


def test_image_attachment_only_records_metadata(tmp_path: Path) -> None:
    path = _write(tmp_path, "shot.png", b"\x89PNG\r\n\x1a\n" + b"0" * 16)
    doc = clean_attachments([str(path)], data_dir=tmp_path)[0]
    assert doc.kind == "image"
    assert doc.text is None
    assert doc.note and "多模态" in doc.note


def test_binary_attachment_is_not_text_cleaned(tmp_path: Path) -> None:
    path = _write(tmp_path, "blob.bin", b"\x00\x01\x02\x03" * 100)
    doc = clean_attachments([str(path)], data_dir=tmp_path)[0]
    assert doc.kind == "binary"
    assert doc.text is None


def test_identical_attachments_are_deduplicated(tmp_path: Path) -> None:
    path = _write(tmp_path, "dup.log", b"same body\n")
    docs = clean_attachments([str(path), str(path)], data_dir=tmp_path)
    assert len(docs) == 1


def test_path_outside_data_dir_is_skipped_as_missing(tmp_path: Path) -> None:
    outside = tmp_path.parent / "outside-secret.log"
    outside.write_text("secret\n", encoding="utf-8")
    doc = clean_attachments([str(outside)], data_dir=tmp_path)[0]
    assert doc.kind == "missing"
    assert doc.text is None
    assert doc.note and "数据目录" in doc.note
