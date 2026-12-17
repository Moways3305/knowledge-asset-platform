"""Live summary, hybrid recall and separately authorized original pages."""

import asyncio
import hashlib
import uuid

from fastapi import HTTPException
from sqlalchemy import select

from app.core.personal_information import redact_personal_information as redact
from app.models.identity import Project
from app.models.knowledge import KnowledgeAsset, KnowledgeAssetVersion
from app.schemas.enums import AlertSeverity, AuditAction, AuditLogType, AuditRiskLevel
from app.schemas.permission import AccessChannel, AccessLayer
from app.services import audit, knowledge_workspace_tools, retrieval, source_content
from app.services import maintenance_access as access
from app.services.storage import get_storage
from app.services.weknora_client import NullWeKnoraClient, WeKnoraError, get_weknora_client


async def check_context(session, caller, key):
    project_id = access.parse_key(key)
    if (
        not caller
        or not caller.is_active
        or not caller.is_business_user
        or not caller.active_company_role
    ):
        raise access.reject(403)
    if project_id:
        project = await session.get(Project, project_id)
        if (
            project_id not in caller.active_project_ids
            or not project
            or project.status == "archived"
            or key != f"project:{project_id}"
        ):
            raise access.reject()
    return project_id


async def available_contexts(session, caller):
    await check_context(session, caller, "company")
    projects = await session.scalars(
        select(Project)
        .where(Project.id.in_(caller.active_project_ids), Project.status != "archived")
        .order_by(Project.name, Project.id)
    )
    return [{"key": "company", "label": "公司知识库"}] + [
        {"key": f"project:{project.id}", "label": redact(project.name)} for project in projects
    ]


def _projection(detail):
    summary = detail.summary
    text = (summary.detailed or summary.one_liner or "") if summary else ""
    title, text = redact(detail.title), redact(text)
    digest = hashlib.sha256((title + "\n" + text).encode()).hexdigest()
    return title, text, digest


async def search_context(session, caller, key, query):
    project = await check_context(session, caller, key)
    found = await knowledge_workspace_tools.search(session, caller, key, redact(query)[:2000])
    semantic = await hybrid_candidates(session, caller, project, redact(query)[:600])
    rows = []
    seen = set()
    for asset_id in dict.fromkeys(
        [*[item[0] for item in found[:2]], *semantic, *[item[0] for item in found[2:]]]
    ):
        if len(rows) >= 5:
            break
        checked = await knowledge_workspace_tools.inspect(session, caller, key, asset_id)
        if not checked:
            continue
        detail, current, _ = checked
        if detail.id in seen:
            continue
        seen.add(detail.id)
        title, summary, digest = _projection(detail)
        rows.append(
            {
                "asset_id": str(detail.id),
                "version_id": current["version_id"],
                "context_key": key,
                "title": title,
                "summary": summary[:4000],
                "summary_truncated": len(summary) > 4000,
                "source_type": "summary",
                "can_read_original": detail.access_info.original,
                "projection_digest": digest,
                "url": f"/knowledge/{detail.id}",
            }
        )
    return rows


async def sources_available(session, caller, refs):
    """Recheck provenance before replay/export: withdrawn knowledge stays withdrawn.

    Compare the summary projection as well as version identity. A policy change
    can redact a summary without changing its version, and stored model output
    derived from the previous projection must then be withheld.
    """
    for ref in refs:
        try:
            key = ref["context_key"]
            await check_context(session, caller, key)
            checked = await knowledge_workspace_tools.inspect(
                session, caller, key, uuid.UUID(ref["asset_id"])
            )
            if not checked:
                return False
            detail, current, _ = checked
            if (
                (ref.get("source_type") == "original" and not detail.access_info.original)
                or str(detail.id) != ref["asset_id"]
                or current["version_id"] != ref["version_id"]
                or _projection(detail)[2] != ref["projection_digest"]
            ):
                return False
        except (KeyError, TypeError, ValueError):
            return False
        except HTTPException as exc:
            if exc.status_code in {403, 404}:
                return False
            raise
    return True


async def hybrid_candidates(session, caller, project, query):
    """Only accept live, scoped asset IDs. Do not pass upstream chunks to a model."""
    client = get_weknora_client()
    if isinstance(client, NullWeKnoraClient) or not query.strip():
        return []
    kbs = (
        await retrieval.resolve_project_kbs(session, project)
        if project
        else await retrieval.resolve_searchable_kbs(session, caller, "company")
    )

    async def one(kb):
        try:
            return await asyncio.wait_for(
                client.hybrid_search(kb_id=kb, query=query, top_k=12), timeout=5
            )
        except (WeKnoraError, asyncio.TimeoutError):
            return []

    keys = sorted(set(kbs))[:4]
    batches = await asyncio.gather(*(one(k) for k in keys))
    hits = []
    for kb, rows in zip(keys, batches, strict=True):
        docs = list(
            dict.fromkeys(
                row["knowledge_id"]
                for row in rows[:12]
                if isinstance(row, dict) and isinstance(row.get("knowledge_id"), str)
            )
        )
        if not docs:
            continue
        pairs = await session.execute(
            select(KnowledgeAssetVersion.weknora_doc_id, KnowledgeAsset.id)
            .join(KnowledgeAsset, KnowledgeAsset.current_version_id == KnowledgeAssetVersion.id)
            .where(
                KnowledgeAssetVersion.asset_id == KnowledgeAsset.id,
                KnowledgeAssetVersion.weknora_kb_id == kb,
                KnowledgeAssetVersion.weknora_doc_id.in_(docs),
                KnowledgeAssetVersion.version_status == "active",
                access.scope_filter(project),
                access.discovery_filter(caller),
            )
        )
        live = dict(pairs.all())
        hits.extend(live[doc] for doc in docs if doc in live)
    return hits[:12]


async def original_page(session, caller, key, command):
    await check_context(session, caller, key)
    asset_id = uuid.UUID(command["asset_id"])
    checked = await knowledge_workspace_tools.inspect(session, caller, key, asset_id)
    if not checked:
        raise access.reject()
    detail, current, _ = checked
    if detail.id != asset_id or not detail.access_info.original:
        raise access.reject(403)
    if command["version_id"] != current["version_id"]:
        raise access.reject(409)
    asset = await session.get(KnowledgeAsset, asset_id)
    version = await session.get(KnowledgeAssetVersion, uuid.UUID(current["version_id"]))
    if (
        not asset
        or not version
        or version.asset_id != asset_id
        or asset.current_version_id != version.id
        or version.version_status != "active"
    ):
        raise access.reject(409)
    decision = access.decide(
        caller,
        asset,
        AccessLayer.original,
        channel=AccessChannel.human,
        policy=await access.load_access_policy(session),
        has_original_grant=await access.has_active_grant(session, caller.user_id, asset_id),
    )
    if not decision.allowed:
        raise access.reject(403)
    source = await asyncio.wait_for(
        source_content.extract_current_version_text(
            session, get_storage(), asset_id=asset_id, version=version
        ),
        timeout=30,
    )
    offset = command.get("offset", 0)
    # Redact before pagination to avoid splitting sensitive values across page boundaries.
    text = redact(source.text) if source.available else ""
    page = text[offset : offset + 6000]
    end = offset + len(page)
    title, _, digest = _projection(detail)
    ref = {
        "asset_id": str(asset_id),
        "version_id": str(version.id),
        "context_key": key,
        "projection_digest": digest,
        "source_type": "original",
    }
    await audit.record_event(
        session,
        caller=caller,
        log_type=AuditLogType.operation,
        action=AuditAction.agent_knowledge_content_viewed.value,
        trace_id=uuid.uuid4().hex,
        target_type="knowledge_asset",
        target_id=asset_id,
        severity=AlertSeverity.warning if decision.strong_audit_required else None,
        risk_level=AuditRiskLevel.high.value if decision.strong_audit_required else None,
        extra={
            "channel": "ai_workspace",
            "returned_chars": len(page),
            "access_layer": "original",
            "content_status": source.status,
        },
    )
    return {
        "observation": {
            "title": title,
            "url": f"/knowledge/{asset_id}",
            "version_id": str(version.id),
            "offset": offset,
            "content": page,
            "next_offset": end if end < len(text) else None,
            "status": source.status,
        },
        "sources": [ref],
    }


def original_citations(actions):
    """Only committed, still visible reads can produce links. Never trust model URLs."""
    sources = {}
    for action in actions:
        if action.tool != "read_original" or action.status != "completed":
            continue
        page = action.observation or {}
        if not page.get("content") or page.get("status") != "available":
            continue
        asset_id = action.arguments.get("asset_id")
        if not any(
            ref.get("source_type") == "original"
            and ref.get("asset_id") == asset_id
            and ref.get("version_id") == page.get("version_id")
            for ref in action.source_refs
        ):
            continue
        title = redact(str(page.get("title", ""))).translate(
            str.maketrans({"[": "［", "]": "］", "\\": "／", "\n": " ", "\r": " "})
        )
        sources[asset_id] = f"[{title[:100] or '查看资料'}](/knowledge/{uuid.UUID(asset_id)})"
    return (
        ("\n\n已查阅原文\n" + "\n".join(f"- {link}" for link in sources.values()))
        if sources
        else ""
    )
