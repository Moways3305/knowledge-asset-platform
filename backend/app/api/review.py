"""审核流 API。

权限/状态判断全部委托 `app.services.review`。不写审计、不通知、不调用 Agent。
"""

from __future__ import annotations

import uuid
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.deps import get_caller_context
from app.core.trace import get_trace_id
from app.db.session import get_db
from app.schemas.bulk_operations import (
    BulkIdsRequest,
    BulkOperationResponse,
    ReviewBulkActionRequest,
)
from app.schemas.enums import AuditAction, ReviewTaskStatus, ReviewType
from app.schemas.naming import NamingPreviewResponse
from app.schemas.permission import CallerContext
from app.schemas.review import (
    AssetizationPreflightRequest,
    AssetizationPreflightResponse,
    AssetizationSubmitItem,
    AssetizationSubmitResponse,
    BulkEvidenceRequest,
    BulkEvidenceResponse,
    CompanyUpgradeRequest,
    EvidenceCreateRequest,
    EvidenceOut,
    ReviewActionRequest,
    ReviewActionResponse,
    ReviewDetail,
    ReviewListItem,
    ReviewListResponse,
    ReviewRejectRequest,
    ReviewWithdrawRequest,
)
from app.services import bulk_operations as bulk_service
from app.services import governance_policy
from app.services import review as review_service
from app.services.storage import LocalFileStorage, get_storage
from app.services.weknora_client import (
    NullWeKnoraClient,
    WeKnoraClient,
    get_weknora_client,
)

router = APIRouter(prefix="/api/v1", tags=["review"])


@router.post(
    "/projects/{project_id}/knowledge/assetization-preflight",
    response_model=AssetizationPreflightResponse,
)
async def assetization_preflight(
    project_id: uuid.UUID,
    body: AssetizationPreflightRequest,
    caller: CallerContext = Depends(get_caller_context),
    session: AsyncSession = Depends(get_db),
) -> AssetizationPreflightResponse:
    return await review_service.preflight_assetization(session, caller, project_id, body.item_ids)


@router.post(
    "/projects/{project_id}/knowledge/assetization-submit",
    response_model=AssetizationSubmitResponse,
)
async def submit_assetization(
    project_id: uuid.UUID,
    body: AssetizationPreflightRequest,
    request: Request,
    caller: CallerContext = Depends(get_caller_context),
    session: AsyncSession = Depends(get_db),
) -> AssetizationSubmitResponse:
    from fastapi import HTTPException

    preflight = await review_service.preflight_assetization(
        session, caller, project_id, body.item_ids
    )
    preflight_by_id = {row.item_id: row for row in preflight.items}
    results: list[AssetizationSubmitItem] = []
    counts = {"created": 0, "existing": 0, "evidence_missing": 0, "ineligible": 0, "failed": 0}
    for asset_id in body.item_ids:
        state = preflight_by_id[asset_id]
        if state.status in {"evidence_missing", "ineligible"}:
            counts[state.status] += 1
            results.append(
                AssetizationSubmitItem(
                    item_id=asset_id,
                    status=state.status,
                    reason_code=state.reason_code,
                    message=state.message,
                )
            )
            continue
        if state.status == "existing":
            counts["existing"] += 1
            results.append(
                AssetizationSubmitItem(item_id=asset_id, status="existing", message=state.message)
            )
            continue
        try:
            review, was_created = await review_service.create_or_get_confirm_asset_with_outcome(
                session, caller, project_id, asset_id, get_trace_id(request)
            )
            domain_status = "created" if was_created else "existing"
            counts[domain_status] += 1
            results.append(
                AssetizationSubmitItem(
                    item_id=asset_id,
                    status=domain_status,
                    review_status=review.status,
                    message=(
                        "审核已创建，等待审核人处理" if was_created else "已有待办，已复用现有审核"
                    ),
                )
            )
        except HTTPException as exc:
            await session.rollback()
            reason = (
                exc.detail.get("denied_reason") if isinstance(exc.detail, dict) else "ineligible"
            )
            domain = (
                "evidence_missing" if reason == "assetization_evidence_required" else "ineligible"
            )
            counts[domain] += 1
            results.append(
                AssetizationSubmitItem(
                    item_id=asset_id,
                    status=domain,
                    reason_code=reason,
                    message=(
                        exc.detail.get("message")
                        if isinstance(exc.detail, dict)
                        else "当前不可发起"
                    ),
                )
            )
        except Exception:
            await session.rollback()
            counts["failed"] += 1
            results.append(
                AssetizationSubmitItem(
                    item_id=asset_id,
                    status="failed",
                    reason_code="request_failed",
                    message="本项提交未完成，可重试",
                )
            )
    return AssetizationSubmitResponse(submitted=len(results), items=results, **counts)


@router.post("/reviews/bulk-evidence", response_model=BulkEvidenceResponse)
async def bulk_review_evidence(
    body: BulkEvidenceRequest,
    request: Request,
    caller: CallerContext = Depends(get_caller_context),
    session: AsyncSession = Depends(get_db),
) -> BulkEvidenceResponse:
    return await review_service.bulk_register_evidence(session, caller, body, get_trace_id(request))


@router.post("/reviews/bulk-action", response_model=BulkOperationResponse)
async def bulk_review_action(
    req: ReviewBulkActionRequest,
    request: Request,
    caller: CallerContext = Depends(get_caller_context),
    session: AsyncSession = Depends(get_db),
    storage: LocalFileStorage = Depends(get_storage),
    weknora: WeKnoraClient | NullWeKnoraClient = Depends(get_weknora_client),
) -> BulkOperationResponse:
    """逐项复用单项审核语义；并发变化只跳过对应项。"""
    from fastapi import HTTPException

    operation_id = uuid.uuid4()
    trace_id = get_trace_id(request)

    async def process_batch(batch):
        batch_results = []
        for review_id in batch:
            try:
                if req.action == "approve":
                    outcome = await review_service.approve(
                        session,
                        caller,
                        review_id,
                        req.review_comment,
                        trace_id,
                        storage=storage,
                        weknora=weknora,
                    )
                else:
                    outcome = await review_service.reject(
                        session,
                        caller,
                        review_id,
                        (req.review_comment or "").strip(),
                        trace_id,
                    )
                if outcome.status == "approval_failed":
                    batch_results.append(
                        bulk_service.BulkItemResult(
                            item_id=review_id,
                            status="failed",
                            reason_code="review_approval_failed",
                            message="入库处理失败，审核尚未完成，请查看任务状态后重试",
                        )
                    )
                else:
                    batch_results.append(
                        bulk_service.BulkItemResult(item_id=review_id, status="succeeded")
                    )
            except HTTPException as exc:
                await session.rollback()
                batch_results.append(bulk_service.skipped_from_http(review_id, exc))
            except Exception:
                await session.rollback()
                batch_results.append(bulk_service.failed_item(review_id))
        return batch_results

    results = await bulk_service.execute_in_controlled_batches(req.item_ids, process_batch)
    response = bulk_service.terminal_response(operation_id, req.item_ids, results)
    await bulk_service.record_terminal_audit(
        session,
        caller=caller,
        action=AuditAction.review_bulk_decided.value,
        trace_id=trace_id,
        response=response,
        operation=req.action,
        target_scope="review_queue",
        client_operation_id=req.client_operation_id,
        request_index=req.request_index,
        request_count=req.request_count,
        total_submitted=req.total_submitted,
    )
    return response


@router.get("/reviews", response_model=ReviewListResponse)
async def list_reviews(
    queue: Literal["open", "completed"] | None = Query(default=None),
    project_id: uuid.UUID | None = None,
    review_type: ReviewType | None = Query(default=None),
    status: ReviewTaskStatus | None = Query(default=None),
    page: int | None = Query(default=None, ge=1),
    page_size: int | None = Query(default=None, ge=1, le=100),
    caller: CallerContext = Depends(get_caller_context),
    session: AsyncSession = Depends(get_db),
) -> ReviewListResponse:
    items, total = await review_service.list_reviews_page(
        session,
        caller,
        queue=queue,
        project_id=project_id,
        review_type=review_type.value if review_type else None,
        status=status.value if status else None,
        page=page or 1,
        page_size=page_size,
    )
    return ReviewListResponse(
        items=items,
        total=total,
        page=page or 1,
        page_size=page_size or total,
    )


@router.post(
    "/projects/{project_id}/knowledge/bulk-upgrade-company",
    response_model=BulkOperationResponse,
)
async def bulk_request_company_upgrade(
    project_id: uuid.UUID,
    body: BulkIdsRequest,
    request: Request,
    caller: CallerContext = Depends(get_caller_context),
    session: AsyncSession = Depends(get_db),
) -> BulkOperationResponse:
    """Do not create empty company-publication reviews from an ID-only bulk request."""
    if not caller.is_business_user:
        raise HTTPException(
            status_code=403,
            detail={
                "denied_reason": "admin_business_permission_denied",
                "message": "admin 不可发起公司资产升格",
            },
        )
    if not governance_policy.is_project_manager(caller, project_id):
        raise HTTPException(
            status_code=403,
            detail={
                "denied_reason": "project_manager_required",
                "message": "仅目标项目经理可发起公司资产升格",
            },
        )

    raise HTTPException(
        status_code=422,
        detail={
            "denied_reason": "publication_naming_required",
            "message": "请逐条核对公司命名与目录后发起升级",
        },
    )


@router.post(
    "/projects/{project_id}/knowledge/bulk-confirm-asset",
    response_model=BulkOperationResponse,
)
async def bulk_request_asset_confirmation(
    project_id: uuid.UUID,
    body: BulkIdsRequest,
    request: Request,
    caller: CallerContext = Depends(get_caller_context),
    session: AsyncSession = Depends(get_db),
) -> BulkOperationResponse:
    """Create material-to-asset reviews with bounded per-item revalidation."""
    from fastapi import HTTPException

    operation_id = uuid.uuid4()
    trace_id = get_trace_id(request)

    async def process_batch(batch):
        batch_results = []
        for asset_id in batch:
            try:
                await review_service.create_or_get_confirm_asset(
                    session,
                    caller,
                    project_id,
                    asset_id,
                    trace_id,
                )
                batch_results.append(
                    bulk_service.BulkItemResult(item_id=asset_id, status="succeeded")
                )
            except HTTPException as exc:
                await session.rollback()
                batch_results.append(bulk_service.skipped_from_http(asset_id, exc))
            except Exception:
                await session.rollback()
                batch_results.append(bulk_service.failed_item(asset_id))
        return batch_results

    results = await bulk_service.execute_in_controlled_batches(body.item_ids, process_batch)
    response = bulk_service.terminal_response(operation_id, body.item_ids, results)
    await bulk_service.record_terminal_audit(
        session,
        caller=caller,
        action=AuditAction.review_bulk_decided.value,
        trace_id=trace_id,
        response=response,
        operation="confirm_asset",
        target_scope="project",
        project_id=project_id,
        client_operation_id=body.client_operation_id,
        request_index=body.request_index,
        request_count=body.request_count,
        total_submitted=body.total_submitted,
    )
    return response


@router.get("/reviews/{review_id}", response_model=ReviewDetail)
async def get_review(
    review_id: uuid.UUID,
    caller: CallerContext = Depends(get_caller_context),
    session: AsyncSession = Depends(get_db),
) -> ReviewDetail:
    return await review_service.get_review(session, caller, review_id)


@router.post("/projects/{project_id}/knowledge/{asset_id}/evidence", response_model=EvidenceOut)
async def register_evidence(
    project_id: uuid.UUID,
    asset_id: uuid.UUID,
    req: EvidenceCreateRequest,
    request: Request,
    caller: CallerContext = Depends(get_caller_context),
    session: AsyncSession = Depends(get_db),
) -> EvidenceOut:
    return await review_service.register_evidence(
        session, caller, project_id, asset_id, req, get_trace_id(request)
    )


@router.post(
    "/projects/{project_id}/knowledge/{asset_id}/confirm-asset",
    response_model=ReviewListItem,
)
async def confirm_asset(
    project_id: uuid.UUID,
    asset_id: uuid.UUID,
    request: Request,
    caller: CallerContext = Depends(get_caller_context),
    session: AsyncSession = Depends(get_db),
) -> ReviewListItem:
    return await review_service.create_or_get_confirm_asset(
        session, caller, project_id, asset_id, get_trace_id(request)
    )


@router.post(
    "/projects/{project_id}/knowledge/{asset_id}/upgrade-company",
    response_model=ReviewListItem,
)
async def request_company_upgrade(
    project_id: uuid.UUID,
    asset_id: uuid.UUID,
    body: CompanyUpgradeRequest,
    request: Request,
    caller: CallerContext = Depends(get_caller_context),
    session: AsyncSession = Depends(get_db),
) -> ReviewListItem:
    return await review_service.create_or_get_company_upgrade(
        session, caller, project_id, asset_id, body, get_trace_id(request)
    )


@router.post(
    "/projects/{project_id}/knowledge/{asset_id}/upgrade-company-preview",
    response_model=NamingPreviewResponse,
)
async def preview_company_upgrade(
    project_id: uuid.UUID,
    asset_id: uuid.UUID,
    body: CompanyUpgradeRequest,
    caller: CallerContext = Depends(get_caller_context),
    session: AsyncSession = Depends(get_db),
) -> NamingPreviewResponse:
    return await review_service.preview_company_upgrade(session, caller, project_id, asset_id, body)


@router.post("/reviews/{review_id}/approve", response_model=ReviewActionResponse)
async def approve_review(
    review_id: uuid.UUID,
    request: Request,
    req: ReviewActionRequest | None = None,
    caller: CallerContext = Depends(get_caller_context),
    session: AsyncSession = Depends(get_db),
    storage: LocalFileStorage = Depends(get_storage),
    weknora: WeKnoraClient | NullWeKnoraClient = Depends(get_weknora_client),
) -> ReviewActionResponse:
    comment = req.review_comment if req else None
    return await review_service.approve(
        session,
        caller,
        review_id,
        comment,
        get_trace_id(request),
        storage=storage,
        weknora=weknora,
    )


@router.post("/reviews/{review_id}/reject", response_model=ReviewActionResponse)
async def reject_review(
    review_id: uuid.UUID,
    req: ReviewRejectRequest,
    request: Request,
    caller: CallerContext = Depends(get_caller_context),
    session: AsyncSession = Depends(get_db),
) -> ReviewActionResponse:
    return await review_service.reject(
        session, caller, review_id, req.review_comment, get_trace_id(request)
    )


@router.post("/reviews/{review_id}/withdraw", response_model=ReviewActionResponse)
async def withdraw_review_confirmation(
    review_id: uuid.UUID,
    req: ReviewWithdrawRequest,
    request: Request,
    caller: CallerContext = Depends(get_caller_context),
    session: AsyncSession = Depends(get_db),
) -> ReviewActionResponse:
    return await review_service.withdraw_review(
        session, caller, review_id, req.review_comment, get_trace_id(request)
    )
