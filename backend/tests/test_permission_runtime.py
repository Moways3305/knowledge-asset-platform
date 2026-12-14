"""运行时权限规则化测试。

覆盖跨项目摘要与逐资产授权、历史开关对公司原文访问的兼容性、超时自动审批
（仅 L1/L2、机密除外、各跳过条件、不重复 grant、安全审计）；Celery task 包装可调用 service。
"""

from __future__ import annotations

from datetime import datetime, timedelta, timezone

from sqlalchemy import select

from app.models.audit import AuditEvent
from app.models.identity import User
from app.models.knowledge import KnowledgeAsset
from app.models.original_access import AccessGrant, OriginalAccessRequest
from app.models.permission_rule import PermissionRule
from app.schemas.permission import AccessLayer
from app.seed.dev_seed import (
    KA_COMPANY_L2,
    KA_COMPANY_L4,
    KA_PROJECT_ALPHA,
    KA_PROJECT_ALPHA_L5,
    KA_PROJECT_BETA_L3,
    USER_ADMIN_ONLY,
    USER_BOSS,
    USER_CONSULTANT,
)
from app.services import original_access
from app.services.permission import build_caller_context, decide
from app.services.permission_rules import (
    access_request_timeout_hours,
    ensure_default_rules,
    load_access_policy,
)

KN = "/api/v1/knowledge"
COMPANY = "company_l1_l2_original_for_business_user"
TIMEOUT = "access_request_timeout_hours"
GRANT_DAYS = "access_grant_duration_days"


def _hdr(u):
    return {"X-Dev-User-Id": str(u)}


def _now():
    return datetime.now(timezone.utc)


async def _rule(db_session, key) -> PermissionRule:
    await ensure_default_rules(db_session)
    return (
        await db_session.execute(select(PermissionRule).where(PermissionRule.rule_key == key))
    ).scalar_one()


async def _set_numeric(db_session, key, *, value_number=None, enabled=None):
    r = await _rule(db_session, key)
    if value_number is not None:
        r.value_number = value_number
    if enabled is not None:
        r.enabled = enabled
    await db_session.commit()


# ---------------------------------------------------------------------------
# decide() 运行时接入（纯函数 + policy）
# ---------------------------------------------------------------------------
async def _asset(db_session, asset_id):
    return (
        await db_session.execute(select(KnowledgeAsset).where(KnowledgeAsset.id == asset_id))
    ).scalar_one()


async def _ctx(db_session, user_id):
    from sqlalchemy.orm import selectinload

    u = (
        await db_session.execute(
            select(User)
            .where(User.id == user_id)
            .options(selectinload(User.company_roles), selectinload(User.project_members))
        )
    ).scalar_one()
    return build_caller_context(u)


async def test_cross_project_summary_requires_asset_grant_for_original(db_session):
    asset = await _asset(db_session, KA_PROJECT_ALPHA)  # 项目 Alpha L2
    boss = await _ctx(db_session, USER_BOSS)  # 非 Alpha 成员业务用户
    policy = await load_access_policy(db_session)
    assert decide(boss, asset, AccessLayer.discovery, policy=policy).allowed is True
    assert decide(boss, asset, AccessLayer.summary, policy=policy).allowed is True
    original = decide(boss, asset, AccessLayer.original, policy=policy)
    assert original.allowed is False
    assert original.denied_reason.value == "original_requires_request"
    assert (
        decide(boss, asset, AccessLayer.original, has_original_grant=True, policy=policy).allowed
        is True
    )


async def test_legacy_company_toggle_cannot_block_consultant_preview(client, db_session):
    db_session.add(
        PermissionRule(
            rule_key=COMPANY,
            rule_group="access_request",
            rule_type="toggle",
            display_name="旧公司原文开关",
            value_bool=False,
            editable=True,
            enabled=False,
        )
    )
    await db_session.commit()
    response = await client.get(f"{KN}/{KA_COMPANY_L2}", headers=_hdr(USER_CONSULTANT))
    assert response.status_code == 200
    access = response.json()["access_info"]
    assert access["original"] and access["summary"] and not access["can_request_original"]


async def test_admin_still_cannot_discover_business_knowledge(client, db_session):
    r = await client.get(f"{KN}/{KA_COMPANY_L2}", headers=_hdr(USER_ADMIN_ONLY))
    assert r.status_code == 404  # 纯 admin 不发现业务知识


# ---------------------------------------------------------------------------
# 超时自动审批
# ---------------------------------------------------------------------------
async def _make_pending(db_session, asset_id, requester, *, age_hours: float):
    # Exercise grant creation with a cross-project L2 document that still needs a grant.
    if asset_id == KA_PROJECT_BETA_L3:
        asset = await _asset(db_session, asset_id)
        asset.confidentiality_level = "L2"
    req = OriginalAccessRequest(
        asset_id=asset_id,
        requester_user_id=requester,
        requested_access_layer="original",
        status="pending",
        created_at=_now() - timedelta(hours=age_hours),
    )
    db_session.add(req)
    await db_session.commit()
    return req


async def test_auto_approve_l1_l2_timed_out(db_session):
    await _set_numeric(db_session, TIMEOUT, value_number=1, enabled=True)
    req = await _make_pending(db_session, KA_PROJECT_BETA_L3, USER_CONSULTANT, age_hours=2)
    stats = await original_access.auto_approve_timed_out_original_access_requests(
        db_session, trace_id="t-auto"
    )
    assert stats["enabled"] is True
    assert stats["approved"] == 1
    await db_session.refresh(req)
    assert req.status == "approved"
    assert req.reviewer_user_id is None  # 系统自动审批
    grant = (
        (
            await db_session.execute(
                select(AccessGrant).where(
                    AccessGrant.asset_id == KA_PROJECT_BETA_L3,
                    AccessGrant.grantee_user_id == USER_CONSULTANT,
                )
            )
        )
        .scalars()
        .first()
    )
    assert grant is not None and grant.status == "active" and grant.expires_at is not None


async def test_auto_approve_not_timed_out_skipped(db_session):
    await _set_numeric(db_session, TIMEOUT, value_number=24, enabled=True)
    await _make_pending(db_session, KA_PROJECT_BETA_L3, USER_CONSULTANT, age_hours=1)
    stats = await original_access.auto_approve_timed_out_original_access_requests(
        db_session, trace_id="t"
    )
    assert stats["checked"] == 0 and stats["approved"] == 0


async def test_auto_approve_skips_confidential(db_session):
    await _set_numeric(db_session, TIMEOUT, value_number=1, enabled=True)
    await _make_pending(db_session, KA_PROJECT_ALPHA_L5, USER_CONSULTANT, age_hours=5)  # L5
    stats = await original_access.auto_approve_timed_out_original_access_requests(
        db_session, trace_id="t"
    )
    assert stats["skipped_confidential"] == 1 and stats["approved"] == 0


async def test_auto_approve_disabled_rule_no_action(db_session):
    await _set_numeric(db_session, TIMEOUT, enabled=False)
    await _make_pending(db_session, KA_PROJECT_BETA_L3, USER_CONSULTANT, age_hours=5)
    stats = await original_access.auto_approve_timed_out_original_access_requests(
        db_session, trace_id="t"
    )
    assert stats["enabled"] is False and stats["approved"] == 0


async def test_auto_approve_invalid_timeout_no_action(db_session):
    await _set_numeric(db_session, TIMEOUT, value_number=0, enabled=True)  # <=0 → 不启用
    assert await access_request_timeout_hours(db_session) is None
    await _make_pending(db_session, KA_PROJECT_BETA_L3, USER_CONSULTANT, age_hours=5)
    stats = await original_access.auto_approve_timed_out_original_access_requests(
        db_session, trace_id="t"
    )
    assert stats["enabled"] is False


async def test_auto_approve_inactive_requester_skipped(db_session):
    await _set_numeric(db_session, TIMEOUT, value_number=1, enabled=True)
    await _make_pending(db_session, KA_PROJECT_BETA_L3, USER_CONSULTANT, age_hours=5)
    # 申请人停用。
    u = (await db_session.execute(select(User).where(User.id == USER_CONSULTANT))).scalar_one()
    u.status = "inactive"
    await db_session.commit()
    stats = await original_access.auto_approve_timed_out_original_access_requests(
        db_session, trace_id="t"
    )
    assert stats["skipped_invalid"] == 1 and stats["approved"] == 0


async def test_auto_approve_no_duplicate_grant_finalizes_request(db_session):
    await _set_numeric(db_session, TIMEOUT, value_number=1, enabled=True)
    req = await _make_pending(db_session, KA_PROJECT_BETA_L3, USER_CONSULTANT, age_hours=5)
    # 预置一个 live grant。
    db_session.add(
        AccessGrant(
            asset_id=KA_PROJECT_BETA_L3,
            grantee_user_id=USER_CONSULTANT,
            grant_type="original_access",
            granted_by_user_id=USER_CONSULTANT,
            status="active",
            expires_at=_now() + timedelta(days=3),
        )
    )
    await db_session.commit()
    stats = await original_access.auto_approve_timed_out_original_access_requests(
        db_session, trace_id="t"
    )
    assert stats["approved"] == 1
    await db_session.refresh(req)
    assert req.status == "approved"
    grants = (
        (
            await db_session.execute(
                select(AccessGrant).where(
                    AccessGrant.asset_id == KA_PROJECT_BETA_L3,
                    AccessGrant.grantee_user_id == USER_CONSULTANT,
                    AccessGrant.status == "active",
                )
            )
        )
        .scalars()
        .all()
    )
    assert len(grants) == 1  # 不重复建


async def test_auto_approve_renews_expired_active_grant(db_session):
    # 残留修复：已有 status=active 但已过期的 grant 不应阻塞新授权。
    await _set_numeric(db_session, TIMEOUT, value_number=1, enabled=True)
    req = await _make_pending(db_session, KA_PROJECT_BETA_L3, USER_CONSULTANT, age_hours=5)
    old = AccessGrant(
        asset_id=KA_PROJECT_BETA_L3,
        grantee_user_id=USER_CONSULTANT,
        grant_type="original_access",
        granted_by_user_id=USER_CONSULTANT,
        status="active",
        expires_at=_now() - timedelta(days=1),
    )
    db_session.add(old)
    await db_session.commit()
    old_id = old.id

    stats = await original_access.auto_approve_timed_out_original_access_requests(
        db_session, trace_id="t-renew"
    )
    assert stats["approved"] == 1 and stats["errors"] == 0
    await db_session.refresh(req)
    assert req.status == "approved"
    old_after = (
        await db_session.execute(select(AccessGrant).where(AccessGrant.id == old_id))
    ).scalar_one()
    assert old_after.status == "expired"
    actives = (
        (
            await db_session.execute(
                select(AccessGrant).where(
                    AccessGrant.asset_id == KA_PROJECT_BETA_L3,
                    AccessGrant.grantee_user_id == USER_CONSULTANT,
                    AccessGrant.status == "active",
                )
            )
        )
        .scalars()
        .all()
    )
    assert len(actives) == 1
    assert actives[0].id != old_id
    assert actives[0].source_request_id == req.id


async def test_manual_approve_renews_expired_active_grant(db_session):
    req = await _make_pending(db_session, KA_PROJECT_BETA_L3, USER_CONSULTANT, age_hours=1)
    old = AccessGrant(
        asset_id=KA_PROJECT_BETA_L3,
        grantee_user_id=USER_CONSULTANT,
        grant_type="original_access",
        granted_by_user_id=USER_CONSULTANT,
        status="active",
        expires_at=_now() - timedelta(days=1),
    )
    db_session.add(old)
    await db_session.commit()
    old_id = old.id

    boss = await _ctx(db_session, USER_BOSS)  # 治理角色可审批项目资产
    res = await original_access.approve_request(db_session, boss, req.id, "manual ok", "t-manual")
    assert res.status == "approved"
    old_after = (
        await db_session.execute(select(AccessGrant).where(AccessGrant.id == old_id))
    ).scalar_one()
    assert old_after.status == "expired"
    actives = (
        (
            await db_session.execute(
                select(AccessGrant).where(
                    AccessGrant.asset_id == KA_PROJECT_BETA_L3,
                    AccessGrant.grantee_user_id == USER_CONSULTANT,
                    AccessGrant.status == "active",
                )
            )
        )
        .scalars()
        .all()
    )
    assert len(actives) == 1 and actives[0].id != old_id


async def test_auto_approve_audit_safe(db_session):
    await _set_numeric(db_session, TIMEOUT, value_number=1, enabled=True)
    await _make_pending(db_session, KA_PROJECT_BETA_L3, USER_CONSULTANT, age_hours=5)
    await original_access.auto_approve_timed_out_original_access_requests(
        db_session, trace_id="t-audit"
    )
    ev = (
        (
            await db_session.execute(
                select(AuditEvent).where(AuditEvent.action == "access.original_approved")
            )
        )
        .scalars()
        .all()
    )
    assert any((e.extra or {}).get("auto") is True for e in ev)
    blob = str([(e.extra, e.before_snapshot, e.after_snapshot) for e in ev])
    for token in [
        "storage_ref",
        "source_file_ref",
        "download_url",
        "token",
        "cookie",
        "api_key",
        "weknora_kb_id",
        "weknora_doc_id",
        "sk-",
        "wk-kb",
        "wk-doc",
    ]:
        assert token not in blob
    # actor 为系统（无业务发起人）。
    assert any(e.actor_user_id is None for e in ev)


async def test_celery_task_wrapper_returns_safe_stats(db_session):
    import app.worker.tasks.original_access as task_mod

    class _Ctx:
        def __init__(self, s):
            self.s = s

        async def __aenter__(self):
            return self.s

        async def __aexit__(self, *a):
            return False

    class _Maker:
        def __init__(self, s):
            self.s = s

        def __call__(self):
            return _Ctx(self.s)

    await _set_numeric(db_session, TIMEOUT, enabled=False)
    stats = await task_mod._run(_Maker(db_session), "t-task")
    assert set(stats) >= {
        "checked",
        "approved",
        "skipped_confidential",
        "skipped_invalid",
        "errors",
        "enabled",
    }
    assert stats["enabled"] is False


async def test_direct_company_access_closes_obsolete_request_without_grant(db_session):
    await _set_numeric(db_session, TIMEOUT, value_number=1, enabled=True)
    req = await _make_pending(db_session, KA_COMPANY_L2, USER_CONSULTANT, age_hours=5)
    restricted = await _make_pending(db_session, KA_COMPANY_L4, USER_CONSULTANT, age_hours=6)
    owner = await _ctx(db_session, USER_CONSULTANT)
    boss = await _ctx(db_session, USER_BOSS)
    assert (await original_access.list_requests(db_session, owner, box="mine")).items[
        0
    ].status == "not_required"
    assert not (
        await original_access.list_requests(db_session, owner, box="mine", status="pending")
    ).items
    assert not (await original_access.list_requests(db_session, boss, box="inbox")).items
    stats = await original_access.auto_approve_timed_out_original_access_requests(
        db_session, trace_id="test-obsolete"
    )
    await db_session.refresh(req)
    await db_session.refresh(restricted)
    assert stats["not_required"] == 2 and req.status == restricted.status == "cancelled"
    assert stats["approved"] == 0
    assert not await original_access.has_active_grant(db_session, USER_CONSULTANT, KA_COMPANY_L4)
    assert not await original_access.has_active_grant(db_session, USER_CONSULTANT, KA_COMPANY_L2)
