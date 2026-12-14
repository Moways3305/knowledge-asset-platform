"""WorkBuddy 只读工作台 agent-gateway 端点测试（PBC-37）。

覆盖：安全字段返回、caller 仅由 token 绑定解析、伪造 user id 不生效、无权项目/资产不泄露
存在性、L5 / 他人 personal / 原文层边界不回归、token 天花板标题收口、no-leak。
"""

from __future__ import annotations

import uuid

from sqlalchemy import select

from app.models.agent_registry import AgentWhitelistRule
from app.models.audit import AuditEvent
from app.models.ingest import IngestTask, IngestTaskAiResult
from app.models.knowledge import KnowledgeAsset, KnowledgeAssetVersion
from app.models.original_access import AccessGrant, OriginalAccessRequest
from app.seed.dev_seed import (
    KA_COMPANY_L2,
    KA_COMPANY_L4,
    KA_COMPANY_L5,
    KA_PERSONAL,
    KA_PROJECT_ALPHA,
    KA_PROJECT_ALPHA_L5,
    KA_PROJECT_BETA_L3,
    PROJECT_ALPHA,
    PROJECT_BETA,
    USER_BOSS,
    USER_CONSULTANT,
    USER_PROJECT_MANAGER,
)
from app.services.agent_registry import hash_token

TODOS = "/api/v1/agent-gateway/todos"
RECENT = "/api/v1/agent-gateway/knowledge/recent"
PROJECTS = "/api/v1/agent-gateway"  # + /projects/{id}/knowledge|brief
REVIEWS = "/api/v1/agent-gateway/reviews/pending"
OAR = "/api/v1/agent-gateway/original-access/requests"

_TOKEN = "kgw_workbench_token"

# response 中绝不应出现的安全红线（响应字段 / 值）。
_LEAK_TOKENS = [
    "storage_ref",
    "source_file_ref",
    "download_url",
    "preview_entry_url",
    "weknora_kb_id",
    "weknora_doc_id",
    "chunk_id",
    "dataset_id",
    "workflow_id",
    "token_hash",
    "api_key",
    "app_secret",
    "access_token",
    "kap_session",
    "wk-kb",
    "wk-doc",
]


async def _insert_rule(
    db_session,
    *,
    token=_TOKEN,
    bound_user_id=USER_CONSULTANT,
    enabled=True,
    capability="qa",
    max_conf="L5",
    max_ai="A4",
    self_service=False,
    allowed_scope=None,
    allowed_project_id=None,
):
    rule = AgentWhitelistRule(
        provider="workbuddy",
        agent_identifier=(
            f"workbuddy:self:{bound_user_id}" if self_service else f"wb-{uuid.uuid4().hex[:8]}"
        ),
        agent_name="WorkBuddy 工作台测试",
        capability=capability,
        allowed_scope=allowed_scope,
        allowed_project_id=allowed_project_id,
        max_confidentiality_level=max_conf,
        max_ai_access_level=max_ai,
        token_hash=hash_token(token),
        enabled=enabled,
        is_self_service=self_service,
        bound_user_id=bound_user_id,
    )
    db_session.add(rule)
    await db_session.commit()
    return rule


def _bearer(token=_TOKEN):
    return {"Authorization": f"Bearer {token}"}


def _no_leak(text: str):
    for t in _LEAK_TOKENS:
        assert t not in text, f"leak token {t!r} present in response"


# ---------------------------------------------------------------------------
# auth / binding
# ---------------------------------------------------------------------------
async def test_todos_missing_bearer_rejected(client, db_session):
    await _insert_rule(db_session)
    r = await client.get(TODOS)
    assert r.status_code == 401


async def test_unbound_token_fails_closed(client, db_session):
    await _insert_rule(db_session, bound_user_id=None)
    r = await client.get(RECENT, headers=_bearer())
    assert r.status_code == 403
    assert r.json()["detail"]["denied_reason"] == "caller_unbound"


async def test_client_supplied_user_id_ignored(client, db_session):
    """带伪造 X-Platform-User-Id / query user_id 都不改变 caller（仍为绑定用户）。"""
    await _insert_rule(db_session, bound_user_id=USER_CONSULTANT)
    r = await client.get(
        RECENT,
        headers={**_bearer(), "X-Platform-User-Id": str(USER_BOSS)},
        params={"scope": "company", "user_id": str(USER_BOSS)},
    )
    assert r.status_code == 200
    ids = {c["asset_id"] for c in r.json()["items"]}
    # 绑定用户是 consultant：可见 company L2，但不可发现 company L5（伪造 boss 身份无效）。
    assert str(KA_COMPANY_L2) in ids
    assert str(KA_COMPANY_L5) not in ids


# ---------------------------------------------------------------------------
# recent knowledge
# ---------------------------------------------------------------------------
async def test_recent_company_safe_fields(client, db_session):
    await _insert_rule(db_session)
    r = await client.get(RECENT, headers=_bearer(), params={"scope": "company"})
    assert r.status_code == 200, r.text
    body = r.json()
    item = next(c for c in body["items"] if c["asset_id"] == str(KA_COMPANY_L2))
    assert not item["can_view_original"]
    assert set(item.keys()) == {
        "asset_id",
        "title",
        "scope",
        "zone",
        "asset_type",
        "confidentiality_level",
        "one_liner",
        "updated_at",
        "project_id",
        "project_name",
        "can_view_original",
    }
    _no_leak(r.text)


async def test_recent_consultant_cannot_see_l5(client, db_session):
    await _insert_rule(db_session)
    r = await client.get(RECENT, headers=_bearer(), params={"scope": "company"})
    ids = {c["asset_id"] for c in r.json()["items"]}
    assert str(KA_COMPANY_L5) not in ids


# ---------------------------------------------------------------------------
# knowledge summary
# ---------------------------------------------------------------------------
async def test_summary_returns_safe_summary(client, db_session):
    await _insert_rule(db_session)
    r = await client.get(
        f"/api/v1/agent-gateway/knowledge/{KA_COMPANY_L2}/summary", headers=_bearer()
    )
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["asset_id"] == str(KA_COMPANY_L2)
    assert body["access_layer"] == "summary" and not body["can_view_original"]
    assert "summary" in body and "key_points" in body
    _no_leak(r.text)


async def test_summary_l5_not_discoverable_returns_404(client, db_session):
    """consultant 对 company L5 不可发现：404，不泄露存在性。"""
    await _insert_rule(db_session)
    r = await client.get(
        f"/api/v1/agent-gateway/knowledge/{KA_COMPANY_L5}/summary", headers=_bearer()
    )
    assert r.status_code == 404


async def test_summary_owner_personal_ok(client, db_session):
    await _insert_rule(db_session, bound_user_id=USER_CONSULTANT)
    r = await client.get(
        f"/api/v1/agent-gateway/knowledge/{KA_PERSONAL}/summary", headers=_bearer()
    )
    assert r.status_code == 200


async def test_self_service_l3_personal_list_detail_and_content_follow_owner(
    client, db_session, monkeypatch
):
    import hashlib
    from unittest.mock import Mock

    from app.services import source_content

    extract = Mock(wraps=source_content.extract_text)
    monkeypatch.setattr(source_content, "extract_text", extract)
    asset = await db_session.get(KnowledgeAsset, KA_PERSONAL)
    asset.confidentiality_level = "L3"
    asset.ai_access_level = "A4"
    source_ref = client._kap_storage.save(
        "个人原文内容仅本人可见".encode(), original_name="personal.txt"
    )
    db_session.add(
        IngestTask(
            source="path_b_upload",
            source_file_ref=source_ref,
            source_file_hash=hashlib.sha256("个人原文内容仅本人可见".encode()).hexdigest(),
            source_file_name="personal.txt",
            source_file_mime_type="text/plain",
            status="completed",
            result_asset_id=asset.id,
            result_version_id=asset.current_version_id,
            created_by=USER_CONSULTANT,
        )
    )
    await _insert_rule(
        db_session,
        bound_user_id=USER_CONSULTANT,
        max_conf="L2",
        self_service=True,
    )

    listed = await client.get(
        "/api/v1/agent-gateway/knowledge/personal",
        headers=_bearer(),
        params={"limit": 10},
    )
    assert listed.status_code == 200, listed.text
    assert str(KA_PERSONAL) in {item["asset_id"] for item in listed.json()["items"]}

    detail = await client.get(f"/api/v1/agent-gateway/knowledge/{KA_PERSONAL}", headers=_bearer())
    assert detail.status_code == 200, detail.text
    assert detail.json()["available_access_layers"] == [
        "discovery",
        "summary",
        "original",
    ]

    first = await client.get(
        f"/api/v1/agent-gateway/knowledge/{KA_PERSONAL}/content",
        headers=_bearer(),
        params={"offset": 0, "max_chars": 5},
    )
    assert first.status_code == 200, first.text
    assert first.json()["content"] == "个人原文内"
    assert first.json()["content_available"] is True
    assert first.json()["content_status"] == "available"
    assert first.json()["has_more"] is True
    assert first.json()["version_id"]
    for stale in ({}, {"version_id": str(KA_PERSONAL)}):
        conflict = await client.get(
            f"/api/v1/agent-gateway/knowledge/{KA_PERSONAL}/content",
            headers=_bearer(),
            params={"offset": first.json()["next_offset"], **stale},
        )
        assert conflict.status_code == 409
        assert conflict.json()["detail"]["denied_reason"] == "knowledge_version_changed"
    second = await client.get(
        f"/api/v1/agent-gateway/knowledge/{KA_PERSONAL}/content",
        headers=_bearer(),
        params={
            "offset": first.json()["next_offset"],
            "version_id": first.json()["version_id"],
            "max_chars": 8000,
        },
    )
    assert second.status_code == 200
    assert second.json()["content"] == "容仅本人可见"
    assert extract.call_count == 1
    client._kap_storage.resolve_path(source_ref).unlink()
    gone = await client.get(
        f"/api/v1/agent-gateway/knowledge/{KA_PERSONAL}/content", headers=_bearer()
    )
    assert not gone.json()["content_available"]

    audits = (
        (
            await db_session.execute(
                select(AuditEvent).where(AuditEvent.action == "agent.knowledge_content_viewed")
            )
        )
        .scalars()
        .all()
    )
    assert len(audits) == 3
    audit_blob = str([event.extra for event in audits])
    assert "个人原文" not in audit_blob
    assert "returned_chars" in audit_blob
    assert all(event.extra["channel"] == "bound_workbuddy" for event in audits)
    assert "content_status" in audit_blob
    assert source_ref not in audit_blob


async def test_content_statuses_are_explicit_and_safe(client, db_session):
    asset = await db_session.get(KnowledgeAsset, KA_PERSONAL)
    version = await db_session.get(KnowledgeAssetVersion, asset.current_version_id)
    await _insert_rule(db_session, bound_user_id=USER_CONSULTANT, self_service=True)
    task = IngestTask(
        source="path_b_upload",
        source_file_ref=client._kap_storage.save(b"   ", original_name="empty.txt"),
        source_file_name="empty.txt",
        source_file_mime_type="text/plain",
        status="completed",
        result_asset_id=asset.id,
        result_version_id=version.id,
        created_by=USER_CONSULTANT,
    )
    db_session.add(task)
    await db_session.commit()
    url = f"/api/v1/agent-gateway/knowledge/{KA_PERSONAL}/content"

    empty = await client.get(url, headers=_bearer())
    assert empty.status_code == 200
    assert empty.json()["content_status"] == "empty"
    assert empty.json()["content_available"] is False
    assert empty.json()["content"] == ""

    task.source_file_ref = client._kap_storage.save(b"legacy", original_name="legacy.ppt")
    task.source_file_name = "legacy.ppt"
    task.source_file_mime_type = "application/octet-stream"
    await db_session.commit()
    unsupported = await client.get(url, headers=_bearer())
    assert unsupported.json()["content_status"] == "extraction_failed"

    task.source_file_ref = client._kap_storage.save(b"not-a-docx", original_name="broken.docx")
    task.source_file_name = "broken.docx"
    task.source_file_mime_type = (
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
    )
    await db_session.commit()
    failed = await client.get(url, headers=_bearer())
    assert failed.json()["content_status"] == "extraction_failed"

    task.source_file_ref = "internal://missing/source.txt"
    task.source_file_name = "source.txt"
    task.source_file_mime_type = "text/plain"
    version.weknora_parse_status = "processing"
    await db_session.commit()
    pending = await client.get(url, headers=_bearer())
    assert pending.json()["content_status"] == "parse_pending"
    for response in (empty, unsupported, failed, pending):
        _no_leak(response.text)
        assert "internal://" not in response.text


async def test_content_reads_only_current_version_source(client, db_session):
    asset = await db_session.get(KnowledgeAsset, KA_PERSONAL)
    current = await db_session.get(KnowledgeAssetVersion, asset.current_version_id)
    old = KnowledgeAssetVersion(
        asset_id=asset.id,
        version_no="v0",
        version_status="superseded",
        created_by=USER_CONSULTANT,
    )
    db_session.add(old)
    await db_session.flush()
    for version, name, text in (
        (old, "old.txt", "旧版本正文"),
        (current, "current.txt", "当前版本正文"),
    ):
        db_session.add(
            IngestTask(
                source="path_b_upload",
                source_file_ref=client._kap_storage.save(text.encode(), original_name=name),
                source_file_name=name,
                source_file_mime_type="text/plain",
                status="completed",
                result_asset_id=asset.id,
                result_version_id=version.id,
                created_by=USER_CONSULTANT,
            )
        )
    await _insert_rule(db_session, bound_user_id=USER_CONSULTANT, self_service=True)

    response = await client.get(
        f"/api/v1/agent-gateway/knowledge/{KA_PERSONAL}/content",
        headers=_bearer(),
    )
    assert response.status_code == 200
    assert response.json()["content"] == "当前版本正文"
    assert "旧版本正文" not in response.text


async def test_company_content_does_not_use_stale_ocr_or_guess_a_legacy_source(client, db_session):
    asset = await db_session.get(KnowledgeAsset, KA_COMPANY_L2)

    def source(name, text, version_id):
        return IngestTask(
            source="path_b_upload",
            source_file_name=name,
            source_file_mime_type="text/plain",
            source_file_ref=client._kap_storage.save(text.encode(), original_name=name),
            result_asset_id=asset.id,
            result_version_id=version_id,
            status="completed",
            created_by=USER_CONSULTANT,
        )

    first = source("company.txt", "当前源文件", asset.current_version_id)
    first.source_file_hash = "0" * 64
    first.ai_result = IngestTaskAiResult(
        extracted_text="旧识别结果", extraction_status="extracted", ocr_status="succeeded"
    )
    db_session.add(first)
    await _insert_rule(db_session, self_service=True)
    endpoint = f"/api/v1/agent-gateway/knowledge/{asset.id}/content"
    page = await client.get(endpoint, headers=_bearer())
    assert page.status_code == 200 and page.json()["content"] == "当前源文件"

    first.result_version_id = None
    db_session.add(source("other.txt", "另一份旧文件", None))
    await db_session.commit()
    page = await client.get(endpoint, headers=_bearer())
    assert page.status_code == 200
    assert page.json()["content"] == "" and not page.json()["content_available"]


async def test_content_denies_hidden_assets_and_missing_original_right(client, db_session):
    await _insert_rule(db_session, bound_user_id=USER_BOSS, self_service=True)
    other_personal = await client.get(
        f"/api/v1/agent-gateway/knowledge/{KA_PERSONAL}/content", headers=_bearer()
    )
    nonmember_project = await client.get(
        f"/api/v1/agent-gateway/knowledge/{KA_PROJECT_ALPHA}/content",
        headers=_bearer(),
    )
    assert other_personal.status_code == 404
    assert nonmember_project.status_code == 403
    assert nonmember_project.json()["detail"]["denied_reason"] == "original_requires_request"

    executive = await client.get(
        f"/api/v1/agent-gateway/knowledge/{KA_COMPANY_L5}/content", headers=_bearer()
    )
    assert executive.status_code == 200
    event = await db_session.scalar(
        select(AuditEvent).where(
            AuditEvent.action == "agent.knowledge_content_viewed",
            AuditEvent.target_id == KA_COMPANY_L5,
        )
    )
    assert event.severity == "warning" and event.extra["risk_level"] == "high"

    consultant_token = "kgw_workbench_consultant_content"
    await _insert_rule(
        db_session,
        token=consultant_token,
        bound_user_id=USER_CONSULTANT,
        self_service=True,
    )
    denied = await client.get(
        f"/api/v1/agent-gateway/knowledge/{KA_COMPANY_L5}/content",
        headers=_bearer(consultant_token),
    )
    assert denied.status_code == 404

    service_token = "kgw_independent_consultant_content"
    await _insert_rule(db_session, token=service_token, bound_user_id=USER_CONSULTANT)
    service = await client.get(
        f"/api/v1/agent-gateway/knowledge/{KA_COMPANY_L2}/content", headers=_bearer(service_token)
    )
    assert service.status_code == 403
    assert service.json()["detail"]["denied_reason"] == "original_requires_request"


async def test_project_locked_rule_limits_cards_detail_and_content(client, db_session):
    await _insert_rule(
        db_session,
        bound_user_id=USER_BOSS,
        allowed_scope="project",
        allowed_project_id=PROJECT_ALPHA,
    )
    base = "/api/v1/agent-gateway/knowledge"
    for path in (base, f"{base}/recent"):
        response = await client.get(path, headers=_bearer(), params={"limit": 20})
        assert response.status_code == 200
        cards = response.json()["items"]
        assert cards and all(card["project_id"] == str(PROJECT_ALPHA) for card in cards)
    for asset_id in (KA_COMPANY_L2, KA_PROJECT_BETA_L3):
        for suffix in ("", "/summary", "/content"):
            response = await client.get(f"{base}/{asset_id}{suffix}", headers=_bearer())
            assert response.status_code == 404


async def test_personal_connector_follows_web_preview_as_project_grant_changes(client, db_session):
    await _insert_rule(db_session, bound_user_id=USER_CONSULTANT, self_service=True, max_conf="L2")
    web_headers = {"X-Dev-User-Id": str(USER_CONSULTANT)}
    asset_id = KA_PROJECT_BETA_L3
    content_url = f"/api/v1/agent-gateway/knowledge/{asset_id}/content"
    preview_url = f"/api/v1/knowledge/{asset_id}/preview"

    async def assert_access(expected):
        preview = await client.post(preview_url, headers=web_headers)
        content = await client.get(content_url, headers=_bearer())
        assert preview.status_code == content.status_code == expected
        detail = await client.get(f"/api/v1/agent-gateway/knowledge/{asset_id}", headers=_bearer())
        assert detail.json()["can_view_original"] is (expected == 200)

    await assert_access(403)
    grant = AccessGrant(
        asset_id=asset_id,
        grantee_user_id=USER_CONSULTANT,
        granted_by_user_id=USER_BOSS,
        status="active",
    )
    db_session.add(grant)
    await db_session.commit()
    await assert_access(200)
    grant.status = "revoked"
    await db_session.commit()
    await assert_access(403)


async def test_summary_others_personal_not_discoverable(client, db_session):
    """绑定到 boss（非 KA_PERSONAL owner）：他人个人知识不可发现 → 404。"""
    await _insert_rule(db_session, bound_user_id=USER_BOSS)
    r = await client.get(
        f"/api/v1/agent-gateway/knowledge/{KA_PERSONAL}/summary", headers=_bearer()
    )
    assert r.status_code == 404


async def test_summary_token_ceiling_hides_high_conf(client, db_session):
    """token 天花板 L2：即便绑定用户 (boss) 可发现 company L4，也被天花板收口为 404。"""
    await _insert_rule(db_session, bound_user_id=USER_BOSS, max_conf="L2")
    r = await client.get(
        f"/api/v1/agent-gateway/knowledge/{KA_COMPANY_L4}/summary", headers=_bearer()
    )
    assert r.status_code == 404


# ---------------------------------------------------------------------------
# project knowledge / brief
# ---------------------------------------------------------------------------
async def test_project_knowledge_member_can_read_own_project_l5(client, db_session):
    await _insert_rule(db_session, bound_user_id=USER_CONSULTANT)
    r = await client.get(
        f"/api/v1/agent-gateway/projects/{PROJECT_ALPHA}/knowledge", headers=_bearer()
    )
    assert r.status_code == 200, r.text
    ids = {c["asset_id"] for c in r.json()["items"]}
    assert str(KA_PROJECT_ALPHA) in ids
    assert str(KA_PROJECT_ALPHA_L5) in ids
    _no_leak(r.text)


async def test_project_knowledge_non_member_gets_only_discoverable_summary(client, db_session):
    await _insert_rule(db_session, bound_user_id=USER_CONSULTANT)
    response = await client.get(
        f"/api/v1/agent-gateway/projects/{PROJECT_BETA}/knowledge", headers=_bearer()
    )
    assert response.status_code == 200, response.text
    assert {item["asset_id"] for item in response.json()["items"]} == {str(KA_PROJECT_BETA_L3)}
    item = response.json()["items"][0]
    assert item["can_view_original"] is False
    assert item["one_liner"].startswith("（脱敏）")
    _no_leak(response.text)


async def test_project_knowledge_governance_without_membership_is_summary_only(client, db_session):
    await _insert_rule(db_session, bound_user_id=USER_BOSS)
    r = await client.get(
        f"/api/v1/agent-gateway/projects/{PROJECT_BETA}/knowledge", headers=_bearer()
    )
    assert r.status_code == 200
    assert {item["asset_id"] for item in r.json()["items"]} == {str(KA_PROJECT_BETA_L3)}


async def test_project_knowledge_unknown_project_404(client, db_session):
    await _insert_rule(db_session)
    r = await client.get(
        f"/api/v1/agent-gateway/projects/{uuid.uuid4()}/knowledge", headers=_bearer()
    )
    assert r.status_code == 404


async def test_project_brief_member(client, db_session):
    await _insert_rule(db_session, bound_user_id=USER_CONSULTANT)
    r = await client.get(f"/api/v1/agent-gateway/projects/{PROJECT_ALPHA}/brief", headers=_bearer())
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["project_id"] == str(PROJECT_ALPHA)
    assert body["my_role"] == "consultant"
    assert set(body.keys()) == {
        "project_id",
        "name",
        "status",
        "access_mode",
        "access_label",
        "phase",
        "my_role",
        "knowledge_count",
        "recent_asset_count",
        "pending_review_count",
        "pending_original_request_count",
    }
    assert body["access_mode"] == "member"
    assert "client_name" not in r.text
    _no_leak(r.text)


async def test_project_brief_non_member_is_minimal_summary_view(client, db_session):
    await _insert_rule(db_session, bound_user_id=USER_CONSULTANT)
    response = await client.get(
        f"/api/v1/agent-gateway/projects/{PROJECT_BETA}/brief", headers=_bearer()
    )
    assert response.status_code == 200
    assert response.json() == {
        "project_id": str(PROJECT_BETA),
        "name": "Beta 项目",
        "status": "active",
        "access_mode": "summary_visible",
        "access_label": "摘要可见",
        "message": "该项目仅摘要可见",
    }
    for leak in ("my_role", "knowledge_count", "pending", "client", "成员"):
        assert leak not in response.text
    _no_leak(response.text)


async def test_project_entry_ceiling_keeps_folder_and_returns_neutral_empty_result(
    client, db_session
):
    await _insert_rule(db_session, bound_user_id=USER_CONSULTANT, max_conf="L2")
    response = await client.get(
        f"/api/v1/agent-gateway/projects/{PROJECT_BETA}/knowledge", headers=_bearer()
    )
    assert response.status_code == 200
    assert response.json() == {
        "items": [],
        "total": 0,
        "limit": 30,
        "offset": 0,
        "next_offset": None,
        "has_more": False,
    }


# ---------------------------------------------------------------------------
# todos / reviews
# ---------------------------------------------------------------------------
async def test_todos_reviewer_sees_pending_review(client, db_session):
    """经理 B 是 seed review 的 reviewer（pending_reviewer）→ todos 含 review 项。"""
    await _insert_rule(db_session, bound_user_id=USER_PROJECT_MANAGER)
    r = await client.get(TODOS, headers=_bearer())
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["counts"]["reviews"] >= 1
    assert any(i["type"] == "review" for i in body["items"])
    _no_leak(r.text)


async def test_reviews_pending_visible_to_submitter(client, db_session):
    """consultant_a 是 seed review 提交人 → reviews/pending 可见该项。"""
    await _insert_rule(db_session, bound_user_id=USER_CONSULTANT)
    r = await client.get(REVIEWS, headers=_bearer())
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["total"] >= 1
    item = body["items"][0]
    assert set(item.keys()) == {
        "review_id",
        "review_type",
        "status",
        "asset_id",
        "asset_title",
        "project_id",
        "project_name",
        "created_at",
        "due_hint",
    }
    _no_leak(r.text)


# ---------------------------------------------------------------------------
# original-access
# ---------------------------------------------------------------------------
async def _seed_request(db_session, *, requester, asset_id, project_id=None, reason="需要原文核对"):
    req = OriginalAccessRequest(
        asset_id=asset_id,
        requester_user_id=requester,
        project_id=project_id,
        requested_access_layer="original",
        reason=reason,
        status="pending",
    )
    db_session.add(req)
    await db_session.commit()
    return req


async def test_original_access_mine_lists_request(client, db_session):
    await _insert_rule(db_session, bound_user_id=USER_CONSULTANT)
    await _seed_request(db_session, requester=USER_CONSULTANT, asset_id=KA_COMPANY_L4)
    r = await client.get(OAR, headers=_bearer(), params={"box": "mine"})
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["total"] >= 1
    item = body["items"][0]
    assert item["box"] == "mine"
    assert set(item.keys()) == {
        "request_id",
        "box",
        "status",
        "asset_id",
        "asset_title",
        "requester_name",
        "reviewer_name",
        "reason",
        "created_at",
        "reviewed_at",
        "expires_at",
        "grant_status",
        "can_view_original",
        "waiting_hint",
        "timeout_at",
    }
    _no_leak(r.text)


async def test_project_locked_workflow_lists_and_counts_follow_project(client, db_session):
    projects = ((PROJECT_ALPHA, KA_PROJECT_ALPHA), (PROJECT_BETA, KA_PROJECT_BETA_L3))
    await _seed_request(db_session, requester=USER_PROJECT_MANAGER, asset_id=KA_COMPANY_L4)
    for project_id, asset_id in projects:
        await _insert_rule(
            db_session,
            token=str(project_id),
            bound_user_id=USER_PROJECT_MANAGER,
            allowed_scope="project",
            allowed_project_id=project_id,
        )
        db_session.add(
            IngestTask(
                source="path_b_upload",
                source_file_ref=client._kap_storage.save(b"test", original_name="document.txt"),
                source_file_name="document.txt",
                status="pending_confirmation",
                target_scope="project",
                target_project_id=project_id,
                created_by=USER_PROJECT_MANAGER,
            )
        )
        await _seed_request(
            db_session, requester=USER_PROJECT_MANAGER, asset_id=asset_id, project_id=project_id
        )

    for project_id, asset_id in projects:
        headers = _bearer(str(project_id))
        todos = await client.get(TODOS, headers=headers, params={"limit": 100})
        reviews = await client.get(REVIEWS, headers=headers)
        requests = await client.get(OAR, headers=headers, params={"box": "mine"})
        assert todos.status_code == reviews.status_code == requests.status_code == 200
        items = todos.json()["items"]
        counts = todos.json()["counts"]
        assert all(it["project_id"] == str(project_id) for it in items)
        # Alpha membership already supplies original access. Keep its history, not a pending task.
        assert counts["original_access_mine"] == int(project_id != PROJECT_ALPHA)
        assert requests.json()["items"][0]["status"] == (
            "not_required" if project_id == PROJECT_ALPHA else "pending"
        )
        assert counts["ingest"] == sum(it["type"] == "ingest" for it in items) >= 1
        assert counts["reviews"] == reviews.json()["total"] == int(project_id == PROJECT_ALPHA)
        assert all(it["project_id"] == str(project_id) for it in reviews.json()["items"])
        assert requests.json()["total"] == 1
        assert requests.json()["items"][0]["asset_id"] == str(asset_id)


async def test_original_access_ceiling_masks_title(client, db_session):
    """L2 天花板 token：mine 申请指向 L4 资产 → 标题被安全占位收口。"""
    await _insert_rule(db_session, bound_user_id=USER_CONSULTANT, max_conf="L2")
    await _seed_request(db_session, requester=USER_CONSULTANT, asset_id=KA_COMPANY_L4)
    r = await client.get(OAR, headers=_bearer(), params={"box": "mine"})
    assert r.status_code == 200
    titles = {it["asset_title"] for it in r.json()["items"]}
    assert "医药集采渠道影响分析" not in titles
    assert "（受限知识）" in titles


async def test_original_access_invalid_box_defaults_mine(client, db_session):
    await _insert_rule(db_session, bound_user_id=USER_CONSULTANT)
    r = await client.get(OAR, headers=_bearer(), params={"box": "garbage"})
    assert r.status_code == 200
    # box 非法 → 回退 mine（不报错、不泄露 inbox）。
    assert all(it["box"] == "mine" for it in r.json()["items"])


async def test_project_page_can_continue_without_duplicate_assets(client, db_session):
    await _insert_rule(db_session, self_service=True)
    path = f"/api/v1/agent-gateway/projects/{PROJECT_ALPHA}/knowledge"
    first = (await client.get(path, headers=_bearer(), params={"limit": 1})).json()
    assert first["total"] > 1 and first["has_more"] and first["next_offset"] == 1
    rest = (await client.get(path, headers=_bearer(), params={"offset": 1})).json()
    assert not rest["has_more"] and rest["next_offset"] is None
    assert len({row["asset_id"] for row in first["items"] + rest["items"]}) == first["total"]


async def test_multiple_tags_and_ingest_actions_have_consistent_meaning(client, db_session):
    for status in ("pending_confirmation", "processing", "waiting_review", "failed"):
        db_session.add(
            IngestTask(
                source="path_b_upload",
                source_file_ref="file.txt",
                source_file_name="file.txt",
                status=status,
                created_by=USER_CONSULTANT,
            )
        )
    await _insert_rule(db_session, self_service=True)
    for path in ("/knowledge", f"/projects/{PROJECT_ALPHA}/knowledge"):
        for tags in (["供应链"], ["供应链", "不存在的标签"]):
            r = await client.get(
                "/api/v1/agent-gateway" + path, headers=_bearer(), params={"tags": tags}
            )
            assert r.status_code == 200
            assert any(row["asset_id"] == str(KA_PROJECT_ALPHA) for row in r.json()["items"]) == (
                len(tags) == 1
            )
    tasks = (await client.get("/api/v1/agent-gateway/todos", headers=_bearer())).json()
    assert tasks["counts"]["ingest_to_confirm"] == 1
    assert len({it["title"] for it in tasks["items"] if it["type"] == "ingest"}) == 4


async def test_connector_reports_expired_grant_separately_from_approval(client, db_session):
    from datetime import timedelta

    from app.db.utils import utc_now
    from app.models.original_access import AccessGrant

    req = await _seed_request(db_session, requester=USER_CONSULTANT, asset_id=KA_PROJECT_BETA_L3)
    req.status = "approved"
    db_session.add(
        AccessGrant(
            asset_id=KA_PROJECT_BETA_L3,
            grantee_user_id=USER_CONSULTANT,
            grant_type="original_access",
            granted_by_user_id=USER_BOSS,
            source_request_id=req.id,
            status="active",
            expires_at=utc_now() - timedelta(hours=1),
        )
    )
    await _insert_rule(db_session, self_service=True)
    entry = (await client.get(OAR, headers=_bearer())).json()["items"][0]
    assert entry["status"] == "approved" and entry["grant_status"] == "expired"
    assert entry["expires_at"] and entry["can_view_original"] is False


async def test_paging_crosses_default_project_review_and_request_caps(client, db_session):
    from app.db.utils import utc_now
    from app.models.review import ReviewTask

    stamp = utc_now()
    for i in range(31):
        asset_id = uuid.uuid4()
        db_session.add(
            KnowledgeAsset(
                id=asset_id,
                title=f"报告{i}",
                scope="project",
                zone="asset",
                asset_type="document",
                project_id=PROJECT_ALPHA,
                owner_user_id=USER_CONSULTANT,
                confidentiality_level="L2",
                asset_status="active",
                updated_at=stamp,
            )
        )
        await db_session.flush()
        if i < 21:
            db_session.add(
                ReviewTask(
                    review_type="material_to_asset",
                    trigger_source="internal_sharing",
                    target_asset_id=asset_id,
                    target_project_id=PROJECT_ALPHA,
                    target_scope="project",
                    status="pending_reviewer",
                    reviewer_user_id=USER_PROJECT_MANAGER,
                    submitted_by=USER_CONSULTANT,
                    created_at=stamp,
                )
            )
            db_session.add(
                OriginalAccessRequest(
                    asset_id=asset_id,
                    requester_user_id=USER_PROJECT_MANAGER,
                    project_id=PROJECT_ALPHA,
                    requested_access_layer="original",
                    status="rejected",
                    created_at=stamp,
                )
            )
    await _insert_rule(db_session, bound_user_id=USER_PROJECT_MANAGER, self_service=True)
    for path, key, cap in [
        (f"{PROJECTS}/projects/{PROJECT_ALPHA}/knowledge", "asset_id", 30),
        (REVIEWS, "review_id", 20),
        (OAR, "request_id", 20),
    ]:
        first = (await client.get(path, headers=_bearer())).json()
        assert first["has_more"] and first["next_offset"] == cap and len(first["items"]) == cap
        second = (await client.get(path, params={"offset": cap}, headers=_bearer())).json()
        assert not second["has_more"] and second["next_offset"] is None
        assert (
            len({item[key] for item in first["items"] + second["items"]})
            == first["total"]
            == second["total"]
        )


async def test_actual_publication_interrupts_connector_continuation(client, db_session):
    asset = await db_session.get(KnowledgeAsset, KA_PERSONAL)
    old = await db_session.get(KnowledgeAssetVersion, asset.current_version_id)

    def add_source(version, text):
        db_session.add(
            IngestTask(
                source="path_b_upload",
                source_file_name="data.txt",
                source_file_mime_type="text/plain",
                source_file_ref=client._kap_storage.save(text.encode(), original_name="data.txt"),
                status="completed",
                result_asset_id=asset.id,
                result_version_id=version.id,
                created_by=USER_CONSULTANT,
            )
        )

    add_source(old, "AAAA1111")
    await _insert_rule(db_session, self_service=True)
    path = f"{PROJECTS}/knowledge/{KA_PERSONAL}/content"
    first = (await client.get(path, headers=_bearer(), params={"max_chars": 4})).json()
    assert first["content"] == "AAAA"
    old.version_status = "superseded"
    new = KnowledgeAssetVersion(
        asset_id=asset.id, version_no="v2", version_status="active", created_by=USER_CONSULTANT
    )
    db_session.add(new)
    await db_session.flush()
    asset.current_version_id = new.id
    add_source(new, "BBBB2222")
    await db_session.commit()
    stale = await client.get(
        path,
        headers=_bearer(),
        params={"version_id": first["version_id"], "offset": first["next_offset"]},
    )
    assert stale.status_code == 409
    assert (await client.get(path, headers=_bearer())).json()["content"] == "BBBB2222"
