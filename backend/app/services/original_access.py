"""原文访问申请与授权服务。

闭环：可发现但无原文权的业务用户发起申请 → 项目 PM/coach 或治理角色审批 → 生成
active access_grant（可过期、可撤销）→ 运行时 `decide()` 原文层统一读取 active grant 放行。

运行时读取入口（`has_active_grant` / `active_grant_asset_ids`）为**纯读 + 时间过滤**
（不变更状态），保证在只读请求上下文也安全；惰性 expired 落库只在写动作 / 列表中进行。

安全：响应 / 审计只含安全枚举 / UUID / 时间 / 安全显示名 / status；绝不含原文 /
storage_ref / source_file_ref / URL / token / WeKnora id / provider 内部标识。
"""

from __future__ import annotations

import logging
import uuid
from collections.abc import Iterable
from datetime import datetime, timedelta, timezone

from sqlalchemy import and_, case, func, or_, select, true
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import selectinload

from app.core.errors import denied as _denied  # noqa: F401
from app.db.utils import utc_now
from app.models.identity import ProjectMember, User, UserCompanyRole
from app.models.knowledge import KnowledgeAsset
from app.models.original_access import AccessGrant, OriginalAccessRequest
from app.models.permission_rule import PermissionRule
from app.schemas.enums import (
    AccessGrantStatus,
    AccessGrantType,
    AccessRequestStatus,
    AssetStatus,
    AuditAction,
    AuditLogType,
    CompanyRole,
    ConfidentialityLevel,
    ProjectRole,
)
from app.schemas.original_access import (
    AccessGrantHistoryOut,
    AccessGrantOut,
    CreateRequestResponse,
    GrantsListResponse,
    OriginalAccessRequestOut,
    RequestsListResponse,
)
from app.schemas.permission import AccessLayer, CallerContext
from app.services import audit as audit_service
from app.services import domain_events
from app.services.permission import build_caller_context, decide, discovery_filter
from app.services.permission_rules import access_request_timeout_hours, load_access_policy
from app.worker.enqueue import enqueue_outbox_delivery

_logger = logging.getLogger(__name__)

_MANAGEMENT_ROLES = {ProjectRole.project_manager.value, ProjectRole.coach.value}
_DEFAULT_GRANT_DAYS = 7


def _as_aware(dt: datetime | None) -> datetime | None:
    if dt is None:
        return None
    return dt if dt.tzinfo is not None else dt.replace(tzinfo=timezone.utc)


def _is_admin(caller: CallerContext) -> bool:
    return CompanyRole.admin.value in caller.active_company_roles


def _is_governance(caller: CallerContext) -> bool:
    return caller.can_discover_l5  # boss / consulting_director


# ---------------------------------------------------------------------------
# 运行时读取（纯读 + 时间过滤；供 decide() 原文层联动）
# ---------------------------------------------------------------------------
def _grant_is_live(g: AccessGrant, *, now: datetime | None = None) -> bool:
    if g.status != AccessGrantStatus.active.value:
        return False
    exp = _as_aware(g.expires_at)
    return exp is None or exp > (now if now is not None else utc_now())


async def has_active_grant(session: AsyncSession, user_id: uuid.UUID, asset_id: uuid.UUID) -> bool:
    """调用人对该资产是否有 active（未过期、未撤销）original_access 授权。纯读。"""
    rows = (
        (
            await session.execute(
                select(AccessGrant).where(
                    AccessGrant.grantee_user_id == user_id,
                    AccessGrant.asset_id == asset_id,
                    AccessGrant.grant_type == AccessGrantType.original_access.value,
                    AccessGrant.status == AccessGrantStatus.active.value,
                )
            )
        )
        .scalars()
        .all()
    )
    return any(_grant_is_live(g) for g in rows)


async def active_grant_asset_ids(
    session: AsyncSession, caller: CallerContext, asset_ids: Iterable[uuid.UUID]
) -> set[uuid.UUID]:
    """批量：调用人在给定资产集合中有 active original_access 授权的子集。纯读。"""
    ids = list({a for a in asset_ids})
    if not ids:
        return set()
    rows = (
        (
            await session.execute(
                select(AccessGrant).where(
                    AccessGrant.grantee_user_id == caller.user_id,
                    AccessGrant.asset_id.in_(ids),
                    AccessGrant.grant_type == AccessGrantType.original_access.value,
                    AccessGrant.status == AccessGrantStatus.active.value,
                )
            )
        )
        .scalars()
        .all()
    )
    return {g.asset_id for g in rows if _grant_is_live(g)}


async def detail_access_state(
    session: AsyncSession, caller: CallerContext, asset_id: uuid.UUID
) -> tuple[bool, datetime | None, bool]:
    """知识详情用：返回 (有 active 原文授权, 授权过期时间, 是否有本人 pending 申请)。纯读。"""
    grants = (
        (
            await session.execute(
                select(AccessGrant).where(
                    AccessGrant.grantee_user_id == caller.user_id,
                    AccessGrant.asset_id == asset_id,
                    AccessGrant.grant_type == AccessGrantType.original_access.value,
                    AccessGrant.status == AccessGrantStatus.active.value,
                )
            )
        )
        .scalars()
        .all()
    )
    live = next((g for g in grants if _grant_is_live(g)), None)
    pending = (
        (
            await session.execute(
                select(OriginalAccessRequest.id).where(
                    OriginalAccessRequest.requester_user_id == caller.user_id,
                    OriginalAccessRequest.asset_id == asset_id,
                    OriginalAccessRequest.status == AccessRequestStatus.pending.value,
                )
            )
        )
        .scalars()
        .first()
    )
    return (live is not None, _as_aware(live.expires_at) if live else None, pending is not None)


async def _grant_duration_days(session: AsyncSession) -> int:
    """默认授权有效期天数，来自 permission_rules.access_grant_duration_days（缺失回退 7）。"""
    val = (
        (
            await session.execute(
                select(PermissionRule.value_number).where(
                    PermissionRule.rule_key == "access_grant_duration_days"
                )
            )
        )
        .scalars()
        .first()
    )
    try:
        days = int(val) if val is not None else _DEFAULT_GRANT_DAYS
    except (TypeError, ValueError):
        days = _DEFAULT_GRANT_DAYS
    return days if days > 0 else _DEFAULT_GRANT_DAYS


async def _ensure_active_grant_for_request(
    session: AsyncSession,
    *,
    req: OriginalAccessRequest,
    asset: KnowledgeAsset,
    granted_by_user_id: uuid.UUID,
    now: datetime,
    days: int,
    nonblocking: bool = False,
) -> AccessGrant:
    """确保 grantee+asset 有一条 live active 原文授权（人工审批 / 超时自动审批共用）。

    部分唯一索引 `uq_grant_one_active(grantee,asset,type) WHERE status='active'` 要求同一
    主体至多一条 active。处理已有授权：
    - **live active** → 直接复用（不新建，request 仍 finalize）。
    - **active 但已过期**（status=active 且 expires_at<=now）→ 先把旧行落 `expired` 并 flush
      （腾出唯一约束位），再建新 active；避免新建撞约束 / 卡住 pending（残留修复）。
    - **无 active** → 新建。

    新 grant 的 `source_request_id` 指向当前 request，`expires_at` 按 `access_grant_duration_days`。
    """
    existing = (
        (
            await session.execute(
                select(AccessGrant)
                .where(
                    AccessGrant.grantee_user_id == req.requester_user_id,
                    AccessGrant.asset_id == asset.id,
                    AccessGrant.grant_type == AccessGrantType.original_access.value,
                    AccessGrant.status == AccessGrantStatus.active.value,
                )
                .with_for_update(nowait=nonblocking)
                .execution_options(populate_existing=True)
            )
        )
        .scalars()
        .first()
    )
    if existing is not None:
        if _grant_is_live(existing):
            return existing
        # 过期但仍 active：落 expired 腾出唯一约束位（读时惰性 expired 的落库口径）。
        existing.status = AccessGrantStatus.expired.value
        await session.flush()
    grant = AccessGrant(
        asset_id=asset.id,
        grantee_user_id=req.requester_user_id,
        grant_type=AccessGrantType.original_access.value,
        source_request_id=req.id,
        granted_by_user_id=granted_by_user_id,
        status=AccessGrantStatus.active.value,
        expires_at=now + timedelta(days=days),
    )
    session.add(grant)
    await session.flush()
    return grant


# ---------------------------------------------------------------------------
# 授权 / 审批权限
# ---------------------------------------------------------------------------
def _can_approve(caller: CallerContext, asset: KnowledgeAsset) -> bool:
    """审批 / 撤销权：治理角色，或资产所属项目的 active project_manager / coach。"""
    if _is_governance(caller):
        return True
    if asset.project_id is not None:
        return caller.active_project_roles.get(asset.project_id) in _MANAGEMENT_ROLES
    return False


def _require_approver(caller: CallerContext, asset: KnowledgeAsset) -> None:
    if _can_approve(caller, asset):
        return
    # 纯 admin 系统身份不获业务审批权。
    if _is_admin(caller) and not caller.is_business_user:
        raise _denied(403, "admin_business_permission_denied", "admin 不可审批业务原文授权")
    raise _denied(403, "original_access_review_forbidden", "无原文授权审批 / 撤销权")


def _can_revoke(caller: CallerContext, asset: KnowledgeAsset, grant: AccessGrant) -> bool:
    return (
        caller.is_active
        and caller.is_business_user
        and (
            grant.grantee_user_id == caller.user_id
            or _can_approve(caller, asset)
            or grant.granted_by_user_id == caller.user_id
        )
    )


# ---------------------------------------------------------------------------
# 安全视图
# ---------------------------------------------------------------------------
async def _name_map(session: AsyncSession, ids: set[uuid.UUID]) -> dict[uuid.UUID, str]:
    ids = {i for i in ids if i}
    if not ids:
        return {}
    rows = (await session.execute(select(User.id, User.name).where(User.id.in_(ids)))).all()
    return {r[0]: r[1] for r in rows}


async def _request_out(
    session: AsyncSession, req: OriginalAccessRequest, *, asset: KnowledgeAsset | None = None
) -> OriginalAccessRequestOut:
    if asset is None:
        asset = (
            await session.execute(select(KnowledgeAsset).where(KnowledgeAsset.id == req.asset_id))
        ).scalar_one_or_none()
    user_ids = {req.requester_user_id}
    if req.reviewer_user_id:
        user_ids.add(req.reviewer_user_id)
    names = await _name_map(session, user_ids)
    grant = (
        (
            await session.execute(
                select(AccessGrant)
                .where(AccessGrant.source_request_id == req.id)
                .order_by(AccessGrant.created_at.desc())
            )
        )
        .scalars()
        .first()
    )
    return _request_view(req, asset, names, grant)


def _request_view(req, asset, names, grant) -> OriginalAccessRequestOut:
    grant_status = grant.status if grant else None
    if grant is not None and grant.status == AccessGrantStatus.active.value:
        expires_at = _as_aware(grant.expires_at)
        if expires_at is not None and expires_at <= utc_now():
            grant_status = AccessGrantStatus.expired.value
    return OriginalAccessRequestOut(
        request_id=req.id,
        asset_id=req.asset_id,
        asset_title=asset.title if asset else None,
        scope=asset.scope if asset else None,
        project_id=req.project_id,
        requester_user_id=req.requester_user_id,
        requester_name=names.get(req.requester_user_id),
        reviewer_user_id=req.reviewer_user_id,
        reviewer_name=names.get(req.reviewer_user_id) if req.reviewer_user_id else None,
        requested_access_layer=req.requested_access_layer,
        status=req.status,
        reason=req.reason,
        review_note=req.review_note,
        created_at=req.created_at,
        reviewed_at=req.reviewed_at,
        grant_status=grant_status,
        grant_expires_at=grant.expires_at if grant else None,
        grant_revoked_at=grant.revoked_at if grant else None,
        can_reapply=(
            req.status in {AccessRequestStatus.rejected.value, AccessRequestStatus.cancelled.value}
            or grant_status in {AccessGrantStatus.expired.value, AccessGrantStatus.revoked.value}
        ),
    )


def _grant_out(grant: AccessGrant) -> AccessGrantOut:
    return AccessGrantOut(
        grant_id=grant.id,
        asset_id=grant.asset_id,
        grantee_user_id=grant.grantee_user_id,
        grant_type=grant.grant_type,
        source_request_id=grant.source_request_id,
        status=grant.status,
        expires_at=grant.expires_at,
        created_at=grant.created_at,
        revoked_at=grant.revoked_at,
    )


# ---------------------------------------------------------------------------
# 申请
# ---------------------------------------------------------------------------
async def create_request(
    session: AsyncSession,
    caller: CallerContext,
    asset_id: uuid.UUID,
    reason: str | None,
    trace_id: str,
) -> CreateRequestResponse:
    if not caller.is_business_user:
        raise _denied(403, "admin_business_permission_denied", "仅业务用户可发起原文访问申请")

    asset = (
        await session.execute(select(KnowledgeAsset).where(KnowledgeAsset.id == asset_id))
    ).scalar_one_or_none()
    not_found = _denied(404, "knowledge_asset_not_found", "知识资产不存在或不可见")
    if asset is None:
        raise not_found
    # 至少要能发现该资产，否则不泄露存在。
    policy = await load_access_policy(session)
    if not decide(caller, asset, AccessLayer.discovery, policy=policy).allowed:
        raise not_found

    # 已有原文权（项目成员 / 公司库直接访问 / 已有 grant）→ 不重复建 pending。
    granted = await has_active_grant(session, caller.user_id, asset.id)
    if decide(
        caller, asset, AccessLayer.original, has_original_grant=granted, policy=policy
    ).allowed:
        return CreateRequestResponse(
            status="already_granted",
            request=None,
            message="你已拥有该资产的原文访问权，无需申请",
        )

    if asset.asset_status != AssetStatus.active.value:
        raise _denied(
            409, "knowledge_asset_not_active", "资料当前不可申请原文，请待资料恢复活跃后再试"
        )

    existing = (
        (
            await session.execute(
                select(OriginalAccessRequest).where(
                    OriginalAccessRequest.requester_user_id == caller.user_id,
                    OriginalAccessRequest.asset_id == asset.id,
                    OriginalAccessRequest.status == AccessRequestStatus.pending.value,
                )
            )
        )
        .scalars()
        .first()
    )
    if existing is not None:
        return CreateRequestResponse(
            status="pending_exists",
            request=await _request_out(session, existing, asset=asset),
            message="已有待审批的原文访问申请",
        )

    req = OriginalAccessRequest(
        asset_id=asset.id,
        requester_user_id=caller.user_id,
        project_id=asset.project_id,
        requested_access_layer=AccessLayer.original.value,
        reason=audit_service.sanitize_text(reason),
        status=AccessRequestStatus.pending.value,
    )
    session.add(req)
    await session.flush()
    await audit_service.record_event(
        session,
        caller=caller,
        log_type=AuditLogType.operation,
        action=AuditAction.access_original_requested.value,
        trace_id=trace_id,
        target_type="original_access_request",
        target_id=req.id,
        after={"status": req.status},
        extra={"asset_id": str(asset.id), "requester_user_id": str(caller.user_id)},
        project_id=asset.project_id,
    )
    await domain_events.publish(
        session,
        domain_events.DomainEvent(
            event_type=domain_events.ORIGINAL_ACCESS_REQUESTED,
            aggregate_type="original_access_request",
            aggregate_id=req.id,
            payload=domain_events.safe_payload(
                request_id=req.id,
                project_id=req.project_id,
                status=req.status,
            ),
            idempotency_key=f"original-access-requested:{req.id}",
        ),
    )
    await session.commit()
    await enqueue_outbox_delivery(session)
    return CreateRequestResponse(
        status="created",
        request=await _request_out(session, req, asset=asset),
        message="原文访问申请已提交，待审批",
    )


# ---------------------------------------------------------------------------
# 列表
# ---------------------------------------------------------------------------
async def list_grants(
    session: AsyncSession,
    caller: CallerContext,
    *,
    status: str | None = None,
    request_id: uuid.UUID | None = None,
    offset: int = 0,
    limit: int = 20,
) -> GrantsListResponse:
    """Current discovery and revocation scope before count/pagination; never load file data."""
    if not caller.is_active or not caller.is_business_user:
        raise _denied(403, "admin_business_permission_denied", "仅业务用户可查看原文授权记录")
    now = utc_now()
    effective_status = case(
        (
            and_(
                AccessGrant.status == AccessGrantStatus.active.value,
                AccessGrant.expires_at.is_not(None),
                AccessGrant.expires_at <= now,
            ),
            AccessGrantStatus.expired.value,
        ),
        else_=AccessGrant.status,
    )
    managed_projects = [
        project_id
        for project_id, role in caller.active_project_roles.items()
        if role in _MANAGEMENT_ROLES
    ]
    conditions = [
        AccessGrant.grant_type == AccessGrantType.original_access.value,
        discovery_filter(caller, include_inactive=True),
        or_(
            AccessGrant.grantee_user_id == caller.user_id,
            AccessGrant.granted_by_user_id == caller.user_id,
            true() if _is_governance(caller) else KnowledgeAsset.project_id.in_(managed_projects),
        ),
    ]
    if request_id is not None:
        conditions.append(AccessGrant.source_request_id == request_id)
    if status is not None:
        conditions.append(effective_status == status)
    base = (
        select(AccessGrant, KnowledgeAsset)
        .join(KnowledgeAsset, KnowledgeAsset.id == AccessGrant.asset_id)
        .where(*conditions)
    )
    total = int(await session.scalar(select(func.count()).select_from(base.subquery())) or 0)
    rows = (
        await session.execute(
            base.order_by(AccessGrant.created_at.desc(), AccessGrant.id.desc())
            .offset(offset)
            .limit(limit)
        )
    ).all()
    names = await _name_map(
        session,
        {
            uid
            for grant, _ in rows
            for uid in (grant.grantee_user_id, grant.granted_by_user_id, grant.revoked_by_user_id)
            if uid is not None
        },
    )
    items = []
    for grant, asset in rows:
        view = _grant_out(grant).model_dump()
        if grant.status == AccessGrantStatus.active.value and not _grant_is_live(grant, now=now):
            view["status"] = AccessGrantStatus.expired.value
        items.append(
            AccessGrantHistoryOut(
                **view,
                asset_title=asset.title,
                scope=asset.scope,
                grantee_name=names.get(grant.grantee_user_id),
                granted_by_name=names.get(grant.granted_by_user_id),
                revoked_by_name=names.get(grant.revoked_by_user_id),
                revoke_reason=audit_service.sanitize_text(grant.revoke_reason),
                can_revoke=_grant_is_live(grant, now=now) and _can_revoke(caller, asset, grant),
            )
        )
    return GrantsListResponse(items=items, total=total, offset=offset, limit=limit)


async def _request_views(
    session: AsyncSession,
    caller: CallerContext,
    rows: list[OriginalAccessRequest],
    assets: dict[uuid.UUID, KnowledgeAsset],
) -> list[OriginalAccessRequestOut]:
    if not rows:
        return []
    # Resolve identities and grant history once for this page of authorized rows.
    user_ids = {uid for r in rows for uid in (r.requester_user_id, r.reviewer_user_id) if uid}
    names = await _name_map(session, user_ids)
    grants: dict[uuid.UUID, AccessGrant] = {}
    for grant in await session.scalars(
        select(AccessGrant)
        .where(AccessGrant.source_request_id.in_([r.id for r in rows]))
        .order_by(AccessGrant.created_at.desc(), AccessGrant.id.desc())
    ):
        if grant.source_request_id is not None:
            grants.setdefault(grant.source_request_id, grant)
    pending = {r.requester_user_id for r in rows if r.status == "pending"}
    contexts = {caller.user_id: caller}
    if others := pending - {caller.user_id}:
        for user in await session.scalars(
            select(User)
            .where(User.id.in_(others))
            .options(selectinload(User.company_roles), selectinload(User.project_members))
        ):
            contexts[user.id] = build_caller_context(user)
    hours = await access_request_timeout_hours(session) if pending else None
    policy = await load_access_policy(session)
    now = utc_now()
    result = []
    for r in rows:
        asset = assets[r.asset_id]
        item = _request_view(r, asset, names, grants.get(r.id))
        result.append(item)
        if r.status != "pending":
            continue
        ctx = contexts.get(r.requester_user_id)
        mine = caller.user_id == r.requester_user_id
        item.can_withdraw = mine
        if ctx and decide(ctx, asset, AccessLayer.original, policy=policy).allowed:
            item.status = "not_required"
            item.waiting_hint = "当前已有原文权限，无需继续审批"
            continue
        if asset.asset_status != AssetStatus.active.value:
            item.waiting_hint = "资料暂不可授权，可等待恢复活跃或撤回申请"
            continue
        if (
            not ctx
            or not ctx.is_active
            or not ctx.is_business_user
            or not decide(
                ctx, asset, AccessLayer.original, policy=policy, has_original_grant=True
            ).allowed
        ):
            item.waiting_hint = "申请条件已变化，暂不能授权"
            continue
        item.can_approve = not mine and _can_approve(caller, asset)
        item.can_remind = mine
        role = "项目经理、教练或治理人员" if asset.project_id else "公司治理人员"
        item.waiting_hint = f"等待{role}审批"
        created_at = _as_aware(r.created_at)
        if hours and created_at and asset.confidentiality_level in _L1_L2_LEVELS:
            timeout_at = created_at + timedelta(hours=hours)
            item.timeout_at = timeout_at
            if now >= timeout_at:
                item.waiting_hint = f"已超过自动审批时限，仍待{role}处理，请核查扫描记录"
        else:
            item.waiting_hint = f"需{role}人工审批"
    return result


async def list_requests(
    session: AsyncSession,
    caller: CallerContext,
    *,
    box: str = "mine",
    status: str | None = None,
    workbench_day: tuple[datetime, datetime] | None = None,
) -> RequestsListResponse:
    """box=mine：本人申请；box=inbox：可审批的 pending 申请（治理角色全部，PM/coach 限本项目）。"""
    if not caller.is_business_user:
        raise _denied(403, "admin_business_permission_denied", "仅业务用户可查看原文访问申请")

    stmt = select(OriginalAccessRequest)
    if workbench_day:
        start, end = workbench_day
        stmt = stmt.where(
            (OriginalAccessRequest.status == "pending")
            | (
                (OriginalAccessRequest.reviewed_at >= start)
                & (OriginalAccessRequest.reviewed_at < end)
            )
        )
    if box == "mine":
        stmt = stmt.where(OriginalAccessRequest.requester_user_id == caller.user_id)
        if status:
            stmt = stmt.where(OriginalAccessRequest.status == status)
        rows = list(
            (
                await session.execute(
                    stmt.order_by(
                        OriginalAccessRequest.created_at.desc(), OriginalAccessRequest.id.desc()
                    )
                )
            )
            .scalars()
            .all()
        )
    else:  # inbox：只看 pending
        stmt = stmt.where(OriginalAccessRequest.status == AccessRequestStatus.pending.value)
        rows = list(
            (
                await session.execute(
                    stmt.order_by(
                        OriginalAccessRequest.created_at.desc(), OriginalAccessRequest.id.desc()
                    )
                )
            )
            .scalars()
            .all()
        )

    asset_ids = {r.asset_id for r in rows}
    assets: dict[uuid.UUID, KnowledgeAsset] = {}
    if asset_ids:
        for a in (
            (await session.execute(select(KnowledgeAsset).where(KnowledgeAsset.id.in_(asset_ids))))
            .scalars()
            .all()
        ):
            assets[a.id] = a

    if box == "mine":
        # 历史申请不能成为资产发现旁路。资产归档、升密、个人归属或调用人
        # 项目/身份变化后，仅保留当前仍可发现的申请；缺失资产同样静默排除。
        policy = await load_access_policy(session)
        rows = [
            r
            for r in rows
            if (
                assets.get(r.asset_id) is not None
                and decide(
                    caller,
                    assets[r.asset_id],
                    AccessLayer.discovery,
                    policy=policy,
                ).allowed
            )
        ]
    else:
        # inbox：仅保留调用人可审批的资产对应申请。
        rows = [
            r
            for r in rows
            if (
                r.requester_user_id != caller.user_id
                and assets.get(r.asset_id) is not None
                and _can_approve(caller, assets[r.asset_id])
            )
        ]

    items = await _request_views(session, caller, rows, assets)
    if box == "inbox" or status == "pending":
        items = [it for it in items if it.status == "pending"]
    return RequestsListResponse(items=items, total=len(items))


async def get_request(
    session: AsyncSession, caller: CallerContext, request_id: uuid.UUID
) -> OriginalAccessRequestOut:
    """Read a notification target without treating a historical approval as pending."""
    if not caller.is_business_user:
        raise _denied(403, "admin_business_permission_denied", "仅业务用户可查看原文访问申请")
    request = await session.get(OriginalAccessRequest, request_id)
    asset = await session.get(KnowledgeAsset, request.asset_id) if request is not None else None
    if request is None or asset is None or not caller.is_active:
        raise _denied(404, "original_access_request_not_found", "申请不存在或当前身份不可访问")
    policy = await load_access_policy(session)
    requester_visible = (
        request.requester_user_id == caller.user_id
        and decide(caller, asset, AccessLayer.discovery, policy=policy).allowed
    )
    if not requester_visible and not _can_approve(caller, asset):
        raise _denied(404, "original_access_request_not_found", "申请不存在或当前身份不可访问")
    return (await _request_views(session, caller, [request], {asset.id: asset}))[0]


# ---------------------------------------------------------------------------
# 审批 / 拒绝
# ---------------------------------------------------------------------------
async def _lock_request(
    session: AsyncSession, request_id: uuid.UUID, *, nonblocking: bool = False
) -> OriginalAccessRequest | None:
    # Match asset deletion/lifecycle writes: asset -> request -> existing grant.
    # request.asset_id is immutable; read just that key before taking locks.
    # Revocation takes only the grant lock and never locks the asset/request.
    # Refresh after waiting, even when this Session cached active/pending rows.
    with session.no_autoflush:
        asset_id = await session.scalar(
            select(OriginalAccessRequest.asset_id).where(OriginalAccessRequest.id == request_id)
        )
        if asset_id is None:
            return None
        asset = await session.scalar(
            select(KnowledgeAsset)
            .where(KnowledgeAsset.id == asset_id)
            .with_for_update(nowait=nonblocking)
            .execution_options(populate_existing=True)
        )
        if asset is None:
            return None
        return (
            await session.execute(
                select(OriginalAccessRequest)
                .where(OriginalAccessRequest.id == request_id)
                .with_for_update(nowait=nonblocking)
                .execution_options(populate_existing=True)
            )
        ).scalar_one_or_none()


async def _load_request(
    session: AsyncSession, request_id: uuid.UUID
) -> tuple[OriginalAccessRequest, KnowledgeAsset]:
    req = await _lock_request(session, request_id)
    if req is None:
        raise _denied(404, "original_access_request_not_found", "原文访问申请不存在")
    asset = (
        await session.execute(
            select(KnowledgeAsset)
            .where(KnowledgeAsset.id == req.asset_id)
            .execution_options(populate_existing=True)
        )
    ).scalar_one_or_none()
    if asset is None:
        raise _denied(404, "knowledge_asset_not_found", "资产不存在")
    return req, asset


async def _publish_original_access_decided(
    session: AsyncSession, request: OriginalAccessRequest
) -> None:
    await domain_events.publish(
        session,
        domain_events.DomainEvent(
            event_type=domain_events.ORIGINAL_ACCESS_DECIDED,
            aggregate_type="original_access_request",
            aggregate_id=request.id,
            payload=domain_events.safe_payload(
                request_id=request.id,
                project_id=request.project_id,
                decision=request.status,
                status=request.status,
            ),
            idempotency_key=f"original-access-decided:{request.id}:{request.status}",
        ),
    )


async def manage_own_request(
    session: AsyncSession,
    caller: CallerContext,
    request_id: uuid.UUID,
    trace_id: str,
    *,
    remind: bool,
) -> CreateRequestResponse:
    req, asset = await _load_request(session, request_id)
    if (
        not caller.is_active
        or not caller.is_business_user
        or caller.user_id != req.requester_user_id
        or not decide(
            caller, asset, AccessLayer.discovery, policy=await load_access_policy(session)
        ).allowed
    ):
        raise _denied(404, "original_access_request_not_found", "申请不存在或当前身份不可访问")
    if req.status != AccessRequestStatus.pending.value:
        raise _denied(409, "request_already_finalized", "申请已处理，请刷新列表")
    if remind:
        view = (await _request_views(session, caller, [req], {asset.id: asset}))[0]
        if not view.can_remind:
            raise _denied(409, "reminder_not_required", "当前申请不需要催办")
        day = utc_now().astimezone(timezone(timedelta(hours=8))).date()
        await domain_events.publish(
            session,
            domain_events.DomainEvent(
                event_type=domain_events.ORIGINAL_ACCESS_REQUESTED,
                aggregate_type="original_access_request",
                aggregate_id=req.id,
                payload=domain_events.safe_payload(
                    request_id=req.id, project_id=req.project_id, status=req.status
                ),
                idempotency_key=f"original-access-reminder:{req.id}:{day}",
            ),
        )
        action = AuditAction.access_original_reminded
    else:
        req.status = AccessRequestStatus.cancelled.value
        req.reviewed_at = utc_now()
        req.review_note = "申请人已撤回"
        action = AuditAction.access_original_cancelled
    await audit_service.record_event(
        session,
        caller=caller,
        log_type=AuditLogType.operation,
        action=action.value,
        trace_id=trace_id,
        target_type="original_access_request",
        target_id=req.id,
        project_id=asset.project_id,
        before={"status": "pending"},
        after={"status": req.status},
        extra={"asset_id": str(asset.id)},
    )
    await session.commit()
    if remind:
        await enqueue_outbox_delivery(session)
    return CreateRequestResponse(
        status="reminded" if remind else "cancelled",
        request=await _request_out(session, req, asset=asset),
        message="已提交催办，同一申请每天只提醒一次" if remind else "已撤回原文访问申请",
    )


async def approve_request(
    session: AsyncSession,
    caller: CallerContext,
    request_id: uuid.UUID,
    note: str | None,
    trace_id: str,
) -> CreateRequestResponse:
    req, asset = await _load_request(session, request_id)
    _require_approver(caller, asset)
    if req.requester_user_id == caller.user_id:
        raise _denied(403, "original_access_self_review", "请由其他有权限的审批人处理本人的申请")
    if req.status != AccessRequestStatus.pending.value:
        raise _denied(409, "request_already_finalized", "申请已处理，不能重复审批")
    if asset.asset_status != AssetStatus.active.value:
        raise _denied(409, "knowledge_asset_not_active", "资产已不可用，不能授予原文访问权限")

    requester = await _load_requester_ctx(session, req.requester_user_id)
    policy = await load_access_policy(session)
    if (
        not requester
        or not requester.is_active
        or not requester.is_business_user
        or not decide(requester, asset, AccessLayer.discovery, policy=policy).allowed
        or not decide(
            requester, asset, AccessLayer.original, has_original_grant=True, policy=policy
        ).allowed
    ):
        raise _denied(409, "requester_ineligible", "申请条件已变化，请刷新列表")
    if decide(requester, asset, AccessLayer.original, policy=policy).allowed:
        raise _denied(409, "original_access_not_required", "申请人已有原文权限，无需再次授权")
    now = utc_now()
    req.status = AccessRequestStatus.approved.value
    req.reviewer_user_id = caller.user_id
    req.reviewed_at = now
    req.review_note = audit_service.sanitize_text(note)

    # 复用 live / 续期过期 / 新建 active grant（共享 helper，避免 expired-active 撞唯一约束）。
    days = await _grant_duration_days(session)
    grant = await _ensure_active_grant_for_request(
        session,
        req=req,
        asset=asset,
        granted_by_user_id=caller.user_id,
        now=now,
        days=days,
    )

    await audit_service.record_event(
        session,
        caller=caller,
        log_type=AuditLogType.operation,
        action=AuditAction.access_original_approved.value,
        trace_id=trace_id,
        target_type="access_grant",
        target_id=grant.id,
        before={"request_status": AccessRequestStatus.pending.value},
        after={
            "request_status": req.status,
            "grant_status": grant.status,
            "expires_at": grant.expires_at.isoformat() if grant.expires_at else None,
        },
        extra={
            "asset_id": str(asset.id),
            "grantee_user_id": str(req.requester_user_id),
            "source_request_id": str(req.id),
        },
        project_id=asset.project_id,
    )
    _logger.info(
        "original_access_approved",
        extra={
            "asset_id": str(asset.id),
            "request_id": str(req.id),
            "grantee_user_id": str(req.requester_user_id),
        },
    )
    await _publish_original_access_decided(session, req)
    await session.commit()
    await enqueue_outbox_delivery(session)
    return CreateRequestResponse(
        status="approved",
        request=await _request_out(session, req, asset=asset),
        grant=_grant_out(grant),
        message="已审批通过并生成原文访问授权",
    )


async def reject_request(
    session: AsyncSession,
    caller: CallerContext,
    request_id: uuid.UUID,
    note: str | None,
    trace_id: str,
) -> CreateRequestResponse:
    req, asset = await _load_request(session, request_id)
    _require_approver(caller, asset)
    if req.requester_user_id == caller.user_id:
        raise _denied(403, "original_access_self_review", "请由其他有权限的审批人处理本人的申请")
    if req.status != AccessRequestStatus.pending.value:
        raise _denied(409, "request_already_finalized", "申请已处理，不能重复审批")

    req.status = AccessRequestStatus.rejected.value
    req.reviewer_user_id = caller.user_id
    req.reviewed_at = utc_now()
    req.review_note = audit_service.sanitize_text(note)
    await session.flush()
    await audit_service.record_event(
        session,
        caller=caller,
        log_type=AuditLogType.operation,
        action=AuditAction.access_original_rejected.value,
        trace_id=trace_id,
        target_type="original_access_request",
        target_id=req.id,
        before={"status": AccessRequestStatus.pending.value},
        after={"status": req.status},
        extra={"asset_id": str(asset.id), "requester_user_id": str(req.requester_user_id)},
        project_id=asset.project_id,
    )
    _logger.info(
        "original_access_rejected",
        extra={"asset_id": str(asset.id), "request_id": str(req.id)},
    )
    await _publish_original_access_decided(session, req)
    await session.commit()
    await enqueue_outbox_delivery(session)
    return CreateRequestResponse(
        status="rejected",
        request=await _request_out(session, req, asset=asset),
        message="已拒绝原文访问申请",
    )


# ---------------------------------------------------------------------------
# 撤销授权
# ---------------------------------------------------------------------------
async def revoke_grant(
    session: AsyncSession,
    caller: CallerContext,
    grant_id: uuid.UUID,
    reason: str | None,
    trace_id: str,
) -> AccessGrantOut:
    grant = (
        await session.execute(
            select(AccessGrant)
            .where(AccessGrant.id == grant_id)
            .with_for_update()
            .execution_options(populate_existing=True)
        )
    ).scalar_one_or_none()
    if grant is None:
        raise _denied(404, "access_grant_not_found", "授权不存在")
    asset = (
        await session.execute(select(KnowledgeAsset).where(KnowledgeAsset.id == grant.asset_id))
    ).scalar_one_or_none()
    if asset is None:
        raise _denied(404, "knowledge_asset_not_found", "资产不存在")

    # 授权人 / 项目 PM·coach / 治理角色可撤销；被授权人可放弃自己的授权（单独审计）。
    self_revoke = grant.grantee_user_id == caller.user_id and caller.is_business_user
    if not _can_revoke(caller, asset, grant):
        if _is_admin(caller) and not caller.is_business_user:
            raise _denied(403, "admin_business_permission_denied", "admin 不可撤销业务原文授权")
        raise _denied(403, "original_access_revoke_forbidden", "无原文授权撤销权")

    if not _grant_is_live(grant):
        raise _denied(409, "grant_not_active", "授权非 active，无需撤销")

    grant.status = AccessGrantStatus.revoked.value
    grant.revoked_at = utc_now()
    grant.revoked_by_user_id = caller.user_id
    grant.revoke_reason = audit_service.sanitize_text(reason)
    await session.flush()
    await audit_service.record_event(
        session,
        caller=caller,
        log_type=AuditLogType.operation,
        action=AuditAction.access_original_grant_revoked.value,
        trace_id=trace_id,
        target_type="access_grant",
        target_id=grant.id,
        before={"status": AccessGrantStatus.active.value},
        after={"status": grant.status},
        extra={
            "asset_id": str(asset.id),
            "grantee_user_id": str(grant.grantee_user_id),
            "self_revoke": self_revoke,
        },
        project_id=asset.project_id,
    )
    _logger.info(
        "original_access_grant_revoked",
        extra={"asset_id": str(asset.id), "grant_id": str(grant.id), "self_revoke": self_revoke},
    )
    await session.commit()
    return _grant_out(grant)


# ---------------------------------------------------------------------------
# 原文访问申请超时自动审批
# ---------------------------------------------------------------------------
_L1_L2_LEVELS = {ConfidentialityLevel.L1.value, ConfidentialityLevel.L2.value}


async def _load_requester_ctx(
    session: AsyncSession, user_id: uuid.UUID, *, nonblocking: bool = False
) -> CallerContext | None:
    if nonblocking:
        # Keep the current identity/role facts stable through this single grant
        # transaction. Conflicting edits defer the request, never wait in a worker.
        for model, predicate in (
            (User, User.id == user_id),
            (UserCompanyRole, UserCompanyRole.user_id == user_id),
            (ProjectMember, ProjectMember.user_id == user_id),
        ):
            await session.execute(
                select(model.id)
                .where(predicate)
                .order_by(model.id)
                .with_for_update(read=True, nowait=True)
            )
    user = (
        await session.execute(
            select(User)
            .where(User.id == user_id)
            .options(
                selectinload(User.company_roles),
                selectinload(User.project_members),
            )
            .execution_options(populate_existing=True)
        )
    ).scalar_one_or_none()
    return build_caller_context(user) if user is not None else None


async def _auto_approve_one(
    session: AsyncSession,
    request_id: uuid.UUID,
    *,
    now: datetime,
    days: int,
    timeout_hours: float,
    policy,
    trace_id: str,
    commit: bool = True,
    nonblocking: bool = False,
) -> str:
    """对一条超时 pending 申请尝试自动审批。返回统计桶名。

    保守跳过：机密资产（非 L1/L2）/ 资产不存在/已删除/归档/废弃 / 申请人 inactive 或非业务用户 /
    资产对申请人不可发现 / 即使授权也拿不到 original（L5、他人 personal 等硬边界）。
    """
    req = await _lock_request(session, request_id, nonblocking=nonblocking)
    if req is None or req.status != AccessRequestStatus.pending.value:
        return "skipped_invalid"
    created_at = _as_aware(req.created_at)
    if created_at is None or created_at >= now - timedelta(hours=timeout_hours):
        return "skipped_invalid"
    asset = (
        await session.execute(
            select(KnowledgeAsset)
            .where(KnowledgeAsset.id == req.asset_id)
            .execution_options(populate_existing=True)
        )
    ).scalar_one_or_none()
    if asset is None or asset.asset_status != AssetStatus.active.value:
        return "skipped_invalid"
    # A historical company request may already have become unnecessary, including L3/L4.
    # Only L1/L2 ever enter the grant-creation branch below.
    confidential = asset.confidentiality_level not in _L1_L2_LEVELS
    if confidential and (
        asset.scope != "company" or asset.confidentiality_level not in {"L3", "L4"}
    ):
        return "skipped_confidential"
    ctx = await _load_requester_ctx(session, req.requester_user_id, nonblocking=nonblocking)
    if ctx is None or not ctx.is_active or not ctx.is_business_user:
        return "skipped_invalid"
    # 资产仍可被申请人发现（移出项目 / 不再可见则不放行）。
    if not decide(ctx, asset, AccessLayer.discovery, policy=policy).allowed:
        return "skipped_invalid"
    if decide(ctx, asset, AccessLayer.original, policy=policy).allowed:
        req.status = AccessRequestStatus.cancelled.value
        req.review_note = "申请人已可直接读取原文，无需另行授权"
        req.reviewed_at = now
        await audit_service.record_system_event(
            session,
            log_type=AuditLogType.operation,
            action=AuditAction.access_original_cancelled.value,
            trace_id=trace_id,
            target_type="original_access_request",
            target_id=req.id,
            after={"status": req.status},
            extra={"auto": True, "reason": "already_accessible"},
        )
        if commit:
            await session.commit()
        return "not_required"
    if confidential:
        return "skipped_confidential"
    # 仅当「授予 grant 后能正常拿到 original」才自动审批——天然排除 L5 / 他人 personal /
    # inactive 资产等硬边界（这些 grant 也放大不了）。
    if not decide(ctx, asset, AccessLayer.original, has_original_grant=True, policy=policy).allowed:
        return "skipped_invalid"

    # ---- 自动审批：finalize request + 确保 active grant ----
    req.status = AccessRequestStatus.approved.value
    req.reviewer_user_id = None  # 系统自动审批，无人工审批人（reviewer 可空）
    req.reviewed_at = now
    req.review_note = "系统按访问申请超时规则自动审批（机密资产除外）"

    # 复用 live / 续期过期（expired-active 不再撞唯一约束、不计 errors）/ 新建 active。
    # granted_by_user_id 为非空 FK 且无系统用户行：记为申请人本人。自动审批的真实审批人是
    # 系统——以 reviewer_user_id=None + 审计 auto=True + review_note 明确标识；不引入 migration。
    grant = await _ensure_active_grant_for_request(
        session,
        req=req,
        asset=asset,
        granted_by_user_id=req.requester_user_id,
        now=now,
        days=days,
        nonblocking=nonblocking,
    )
    await audit_service.record_system_event(
        session,
        log_type=AuditLogType.operation,
        action=AuditAction.access_original_approved.value,
        trace_id=trace_id,
        target_type="access_grant",
        target_id=grant.id,
        after={"request_status": req.status, "grant_status": grant.status},
        extra={
            "asset_id": str(asset.id),
            "grantee_user_id": str(req.requester_user_id),
            "source_request_id": str(req.id),
            "rule_key": "access_request_timeout_hours",
            "timeout_hours": timeout_hours,
            "auto": True,
            "project_id": str(asset.project_id) if asset.project_id else None,
        },
    )
    await _publish_original_access_decided(session, req)
    if commit:
        await session.commit()
        await enqueue_outbox_delivery(session)
    return "approved"


async def auto_approve_timed_out_original_access_requests(
    session: AsyncSession,
    *,
    trace_id: str,
    now: datetime | None = None,
    limit: int = 100,
    resume_only: bool = False,
) -> dict:
    """One fair timeout-scan batch; each decision and cursor commit together."""
    from app.services.jobs.original_access_scan import scan

    return await scan(
        session,
        trace_id=trace_id,
        now=now,
        limit=limit,
        resume_only=resume_only,
        approve_one=_auto_approve_one,
        grant_duration=_grant_duration_days,
        wake_outbox=enqueue_outbox_delivery,
    )
