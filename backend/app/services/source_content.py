"""受控源文件正文读取。

只在后端按资产版本解析入库任务的 server-only 存储引用，读取字节后复用同源 OCR 正文或集中抽取入口。
返回值只包含正文和有限安全状态；调用方不得记录正文、文件名、存储引用或底层异常。
"""

from __future__ import annotations

import asyncio
import hashlib
import sys
import uuid
from collections import OrderedDict
from dataclasses import dataclass
from typing import Literal, TypeAlias

from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.models.ingest import IngestTask, IngestTaskAiResult
from app.models.knowledge import KnowledgeAssetVersion
from app.services.extraction import extract_text
from app.services.storage import LocalFileStorage, StorageError

ContentStatus: TypeAlias = Literal[
    "available",
    "empty",
    "source_unavailable",
    "extraction_unsupported",
    "extraction_failed",
    "parse_pending",
    "parse_failed",
]

CONTENT_MESSAGES: dict[ContentStatus, str] = {
    "available": "正文可读取。",
    "empty": "源文件存在，但未提取到可读文本。",
    "source_unavailable": "当前版本的受控源文件不可用。",
    "extraction_unsupported": "当前文件格式不支持自动提取。",
    "extraction_failed": "当前文件正文提取失败。",
    "parse_pending": "当前版本仍在解析中，且暂时没有可用源文件。",
    "parse_failed": "上游解析失败，且当前版本源文件不可用。",
}


@dataclass(frozen=True)
class SourceContent:
    text: str
    status: ContentStatus

    @property
    def available(self) -> bool:
        return self.status == "available"

    @property
    def message(self) -> str:
        return CONTENT_MESSAGES[self.status]


def _unavailable_status(parse_status: str | None) -> ContentStatus:
    if parse_status == "failed":
        return "parse_failed"
    if parse_status in {"pending", "processing"}:
        return "parse_pending"
    return "source_unavailable"


async def resolve_version_source_task(
    session: AsyncSession,
    *,
    asset_id: uuid.UUID,
    version_id: uuid.UUID,
) -> IngestTask | None:
    task = (
        (
            await session.execute(
                select(IngestTask)
                .where(
                    IngestTask.result_asset_id == asset_id,
                    IngestTask.result_version_id == version_id,
                    IngestTask.source_file_ref.is_not(None),
                )
                .order_by(IngestTask.created_at.desc())
                .limit(1)
            )
        )
        .scalars()
        .first()
    )
    if task is not None:
        return task

    # 滚动升级/极早期测试数据兼容：仅当该资产确实只有一个版本时，才允许使用尚未
    # 回填 result_version_id 的唯一历史任务。多版本资产绝不按时间“猜”源文件。
    version_count = int(
        (
            await session.execute(
                select(func.count())
                .select_from(KnowledgeAssetVersion)
                .where(KnowledgeAssetVersion.asset_id == asset_id)
            )
        ).scalar()
        or 0
    )
    if version_count != 1:
        return None
    candidates = (
        (
            await session.execute(
                select(IngestTask)
                .where(
                    IngestTask.result_asset_id == asset_id,
                    IngestTask.result_version_id.is_(None),
                    IngestTask.source_file_ref.is_not(None),
                )
                .limit(2)
            )
        )
        .scalars()
        .all()
    )
    return candidates[0] if len(candidates) == 1 else None


# Bounded per-process cache of verified, immutable text. Callers still resolve the
# current version and authorize every page before consulting this cache.
_TEXT_PAGES: OrderedDict[tuple, tuple[SourceContent, asyncio.TimerHandle]] = OrderedDict()
_CACHE_SLOTS = 8
_CACHE_SECONDS = 60
_MAX_ENTRY_BYTES = 2 * 1024 * 1024


def _remember(key: tuple, result: SourceContent) -> None:
    if not result.available or sys.getsizeof(result.text) > _MAX_ENTRY_BYTES:
        return
    existing = _TEXT_PAGES.pop(key, None)
    if existing:
        existing[1].cancel()
    if len(_TEXT_PAGES) >= _CACHE_SLOTS:
        _, (_, handle) = _TEXT_PAGES.popitem(last=False)
        handle.cancel()
    handle = asyncio.get_running_loop().call_later(_CACHE_SECONDS, _TEXT_PAGES.pop, key, None)
    _TEXT_PAGES[key] = (result, handle)


async def extract_current_version_text(
    session: AsyncSession,
    storage: LocalFileStorage,
    *,
    asset_id: uuid.UUID,
    version: KnowledgeAssetVersion | None,
) -> SourceContent:
    """读取指定当前版本的受控源文件并抽取全文，错误仅映射为安全有限状态。"""
    if version is None:
        return SourceContent(text="", status="source_unavailable")
    task = await resolve_version_source_task(session, asset_id=asset_id, version_id=version.id)
    if task is None:
        return SourceContent(text="", status=_unavailable_status(version.weknora_parse_status))
    verified_source = task.result_version_id == version.id and bool(task.source_file_hash)
    ocr_query = select(IngestTaskAiResult).where(
        IngestTaskAiResult.ingest_task_id == task.id,
        IngestTaskAiResult.ocr_status == "succeeded",
        IngestTaskAiResult.extraction_status == "extracted",
    )
    ocr_stamp = (
        await session.scalar(ocr_query.with_only_columns(IngestTaskAiResult.updated_at))
        if verified_source
        else None
    )
    try:
        path = storage.resolve_path(task.source_file_ref)
        stat = path.stat()
        key = (
            asset_id,
            version.id,
            task.id,
            task.updated_at,
            task.source_file_hash,
            ocr_stamp,
            path,
            stat.st_dev,
            stat.st_ino,
            stat.st_size,
            stat.st_mtime_ns,
            stat.st_ctime_ns,
        )
        if verified_source and key in _TEXT_PAGES:
            cached_result, expiry = _TEXT_PAGES[key]
            if expiry.when() > asyncio.get_running_loop().time():
                _TEXT_PAGES.move_to_end(key)
                return cached_result
        content = await asyncio.to_thread(path.read_bytes)
    except (OSError, StorageError, ValueError):
        return SourceContent(text="", status=_unavailable_status(version.weknora_parse_status))

    verified = (
        verified_source
        and (await asyncio.to_thread(hashlib.sha256, content)).hexdigest() == task.source_file_hash
    )
    if verified and ocr_stamp:
        text = await session.scalar(
            ocr_query.where(IngestTaskAiResult.updated_at == ocr_stamp).with_only_columns(
                IngestTaskAiResult.extracted_text
            )
        )
        if text:
            source = SourceContent(text=text, status="available")
            _remember(key, source)
            return source

    result = await asyncio.to_thread(
        extract_text, content, file_name=task.source_file_name, mime=task.source_file_mime_type
    )
    extraction_statuses: dict[str, ContentStatus] = {
        "extracted": "available",
        "empty": "empty",
        "unsupported": "extraction_unsupported",
        "failed": "extraction_failed",
    }
    status = extraction_statuses.get(result.status, "extraction_failed")
    source = SourceContent(text=result.text if status == "available" else "", status=status)
    if verified:
        _remember(key, source)
    return source
