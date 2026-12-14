import DetailDrawer from "../components/DetailDrawer";
import { useCallback, useEffect, useRef, useState } from "react";
import { Link, useLocation, useSearchParams } from "react-router-dom";
import { ControlledBulkRequestError } from "../api/bulk";
import { ApiError } from "../api/http";
import {
  approveOriginalAccess,
  manageOwnOriginalAccess,
  bulkOriginalAccessAction,
  fetchOriginalAccessRequests,
  fetchOriginalAccessRequest,
  rejectOriginalAccess,
} from "../api/knowledge";
import DataTable, { type Column } from "../components/DataTable";
import ConfirmDialog from "../components/ConfirmDialog";
import { BulkSelectionRail, SelectionCheckbox } from "../components/BulkSelection";
import GovernanceWorkspace from "../components/GovernanceWorkspace";
import type { OriginalAccessRequestDTO } from "../types/originalAccess";
import { formatBeijingTime } from "../utils/time";

const SAFE_FALLBACK = "信息待确认";

const statusLabel: Record<string, string> = {
  pending: "待审批",
  not_required: "无需审批",
  approved: "已通过",
  rejected: "已拒绝",
  cancelled: "已取消",
};
const grantLabel: Record<string, string> = {
  active: "授权有效",
  expired: "授权已到期",
  revoked: "授权已撤销",
};

const statusTone: Record<string, string> = {
  pending: "is-pending",
  approved: "is-success",
  rejected: "is-danger",
  cancelled: "is-neutral",
};

const scopeLabel: Record<string, string> = {
  personal: "个人知识",
  project: "项目知识",
  company: "公司知识",
};

type Box = "inbox" | "mine";
type Feedback = { tone: "success" | "error" | "info"; text: string } | null;

function isForbidden(error: unknown) {
  return error instanceof ApiError && error.status === 403;
}

function safeTitle(item: OriginalAccessRequestDTO) {
  return item.asset_title?.trim() || "待确认资产";
}

export default function OriginalAccessPage() {
  const [detailId, setDetailState] = useState<string | null>(null);
  const [searchParams, setSearchParams] = useSearchParams();
  const noticeTargetId = searchParams.get("target_id");
  const locationKey = useLocation().key;
  useEffect(() => setDetailState(noticeTargetId), [noticeTargetId, locationKey]);
  const setDetailId = (id: string | null) => {
    setDetailState(id);
    setSearchParams(
      (previous) => {
        const next = new URLSearchParams(previous);
        if (id) next.set("target_id", id);
        else next.delete("target_id");
        return next;
      },
      { replace: id === null },
    );
  };
  const detailReturnPath = (id: string) => {
    const next = new URLSearchParams(searchParams);
    next.set("target_id", id);
    return `/original-access?${next}`;
  };
  const [targetDetail, setTargetDetail] = useState<OriginalAccessRequestDTO | null>(null);
  const [targetError, setTargetError] = useState<string | null>(null);
  const [targetLoading, setTargetLoading] = useState(false);
  useEffect(() => {
    let current = true;
    setTargetDetail(null);
    setTargetError(null);
    setTargetLoading(Boolean(noticeTargetId));
    if (!noticeTargetId) return;
    void fetchOriginalAccessRequest(noticeTargetId)
      .then(
        (request) => {
          if (current) setTargetDetail(request);
        },
        (error) => {
          if (!current) return;
          setTargetError(
            error instanceof ApiError && [403, 404].includes(error.status)
              ? "该申请已不可用或不在当前身份的可见范围，请查看当前申请列表。"
              : "暂时无法打开该申请，请重新打开通知或刷新后重试。",
          );
        },
      )
      .finally(() => {
        if (current) setTargetLoading(false);
      });
    return () => {
      current = false;
    };
  }, [noticeTargetId, locationKey]);
  const box: Box = searchParams.get("box") === "inbox" ? "inbox" : "mine";
  const [availableItems, setItems] = useState<OriginalAccessRequestDTO[]>([]);
  const projectId = searchParams.get("project_id");
  const items = availableItems.filter((item) => !projectId || item.project_id === projectId);
  const [loading, setLoading] = useState(true);
  const [forbidden, setForbidden] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [feedback, setFeedback] = useState<Feedback>(null);
  const [ownAction, setOwnAction] = useState<{
    item: OriginalAccessRequestDTO;
    action: "withdraw" | "remind";
  } | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [bulkAction, setBulkAction] = useState<"approve" | "reject" | null>(null);
  const [bulkBusy, setBulkBusy] = useState(false);
  const requestRef = useRef(0);
  const loadedScope = useRef<string | null>(null);
  const bulkRunRef = useRef(false);

  const changeBox = (nextBox: Box) => {
    setDetailState(null);
    setSelectedIds([]);
    setSearchParams((previous) => {
      const next = new URLSearchParams(previous);
      next.set("box", nextBox);
      next.delete("target_id");
      return next;
    });
  };

  const load = useCallback(async () => {
    const requestId = ++requestRef.current;
    const scope = box;
    const background = loadedScope.current === scope;
    setLoading(true);
    setForbidden(false);
    setLoadFailed(false);
    setFeedback(null);
    if (!background) {
      loadedScope.current = null;
      setSelectedIds([]);
      setItems([]);
    }
    try {
      const next = await fetchOriginalAccessRequests(box);
      if (requestId !== requestRef.current) return;
      loadedScope.current = scope;
      setSelectedIds((current) =>
        current.filter((id) => next.items.some((item) => item.request_id === id)),
      );
      setItems(next.items);
      return true;
    } catch (error) {
      if (requestId !== requestRef.current) return;
      if (isForbidden(error) || (error instanceof ApiError && error.status === 401)) {
        loadedScope.current = null;
        setItems([]);
        setDetailState(null);
        setSelectedIds([]);
      }
      setForbidden(isForbidden(error));
      setLoadFailed(!isForbidden(error));
      return false;
    } finally {
      if (requestId === requestRef.current) setLoading(false);
    }
  }, [box]);

  useEffect(() => {
    void load();
    return () => {
      requestRef.current += 1;
    };
  }, [load]);

  const manage = async () => {
    if (!ownAction || busyId) return;
    const { item, action } = ownAction;
    setBusyId(item.request_id);
    try {
      const result = await manageOwnOriginalAccess(item.request_id, action);
      setDetailId(null);
      const refreshed = await load();
      setFeedback({
        tone: refreshed ? "success" : "info",
        text: result.message + (refreshed ? "" : "，请刷新核对最新状态"),
      });
    } catch {
      setFeedback({ tone: "error", text: "申请可能已处理，请刷新后查看。" });
    } finally {
      setBusyId(null);
      setOwnAction(null);
    }
  };
  const ownActions = (item: OriginalAccessRequestDTO) =>
    box === "mine" && !loadFailed && item.status === "pending" && item.can_withdraw ? (
      <div className="gw-actions">
        {item.can_remind && (
          <button
            type="button"
            className="gw-action"
            disabled={!!busyId}
            onClick={() => setOwnAction({ item, action: "remind" })}
          >
            催办
          </button>
        )}
        <button
          type="button"
          className="gw-action"
          disabled={!!busyId}
          onClick={() => setOwnAction({ item, action: "withdraw" })}
        >
          撤回申请
        </button>
      </div>
    ) : null;

  const act = async (item: OriginalAccessRequestDTO, kind: "approve" | "reject") => {
    if (
      box !== "inbox" ||
      item.status !== "pending" ||
      (kind === "approve" && item.can_approve === false)
    )
      return;
    setBusyId(item.request_id);
    setFeedback(null);
    try {
      const result =
        kind === "approve"
          ? await approveOriginalAccess(item.request_id)
          : await rejectOriginalAccess(item.request_id);
      const updatedRequest = result.request;
      if (updatedRequest)
        setTargetDetail((current) =>
          current?.request_id === updatedRequest.request_id ? updatedRequest : current,
        );
      const refreshed = await load();
      if (refreshed === undefined) return;
      setFeedback({
        tone: refreshed ? "success" : "info",
        text: `已${kind === "approve" ? "通过" : "拒绝"}${item.requester_name?.trim() || "申请人"}对《${safeTitle(item)}》的原文访问申请。${refreshed ? "" : "列表刷新失败，请刷新列表核对，无需重复审批。"}`,
      });
    } catch {
      setFeedback({ tone: "error", text: "操作未完成，请稍后重试。" });
    } finally {
      setBusyId(null);
    }
  };

  const eligibleItems = items.filter(
    (item) =>
      !loadFailed && box === "inbox" && item.status === "pending" && item.can_approve !== false,
  );
  const selectedEligible = eligibleItems.filter((item) => selectedIds.includes(item.request_id));
  const pageAllSelected =
    eligibleItems.length > 0 && selectedEligible.length === eligibleItems.length;
  const pageIndeterminate = selectedEligible.length > 0 && !pageAllSelected;

  const runBulk = async () => {
    if (!bulkAction || selectedEligible.length === 0 || bulkRunRef.current) return;
    const selectionSnapshot = selectedEligible.map((item) => item.request_id);
    const selectionRequest = requestRef.current;
    bulkRunRef.current = true;
    setBulkBusy(true);
    try {
      const result = await bulkOriginalAccessAction({
        itemIds: selectionSnapshot,
        action: bulkAction,
      });
      setBulkAction(null);
      await load();
      setFeedback({
        tone: result.failed > 0 || result.skipped > 0 ? "error" : "success",
        text: `已提交 ${result.submitted} 项：成功 ${result.succeeded}，跳过 ${result.skipped}，失败 ${result.failed}。`,
      });
    } catch (error) {
      const retryIds =
        error instanceof ControlledBulkRequestError
          ? (error.retryItems as string[])
          : selectionSnapshot;
      const partial = error instanceof ControlledBulkRequestError ? error.partialResult : null;
      const selectionScopeUnchanged = requestRef.current === selectionRequest;
      await load();
      if (selectionScopeUnchanged && requestRef.current === selectionRequest + 1) {
        setSelectedIds(retryIds);
      }
      setBulkAction(null);
      setFeedback({
        tone: "error",
        text: partial
          ? `批量操作中断：已完成提交 ${partial.submitted} 项（成功 ${partial.succeeded}，跳过 ${partial.skipped}，失败 ${partial.failed}），剩余 ${retryIds.length} 项可重试。`
          : `批量操作未开始，${retryIds.length} 项仍保留选择，可重试。`,
      });
    } finally {
      bulkRunRef.current = false;
      setBulkBusy(false);
    }
  };

  const columns: Column<OriginalAccessRequestDTO>[] = [
    {
      key: "select",
      header: (
        <SelectionCheckbox
          checked={pageAllSelected}
          indeterminate={pageIndeterminate}
          disabled={eligibleItems.length === 0 || bulkBusy}
          label="全选当前页可审批申请"
          onChange={() =>
            setSelectedIds(pageAllSelected ? [] : eligibleItems.map((item) => item.request_id))
          }
        />
      ),
      headerClassName: "gw-col-access-select",
      className: "gw-col-access-select",
      render: (item) => (
        <SelectionCheckbox
          checked={selectedIds.includes(item.request_id)}
          disabled={
            box !== "inbox" || item.status !== "pending" || item.can_approve === false || bulkBusy
          }
          label={`选择原文访问申请 ${safeTitle(item)}`}
          onChange={() =>
            setSelectedIds((current) =>
              current.includes(item.request_id)
                ? current.filter((id) => id !== item.request_id)
                : [...current, item.request_id],
            )
          }
        />
      ),
    },
    {
      key: "asset",
      header: "资产标题",
      className: "gw-title-cell",
      headerClassName: "gw-col-access-title",
      render: (item) => (
        <button
          type="button"
          className="workspace-object-link"
          onClick={() => setDetailId(item.request_id)}
        >
          {safeTitle(item)}
        </button>
      ),
    },
    {
      key: "scope",
      header: "范围",
      headerClassName: "gw-col-access-scope",
      render: (item) => (
        <span className="gw-scope-tag">{scopeLabel[item.scope ?? ""] ?? SAFE_FALLBACK}</span>
      ),
    },
    {
      key: "requester",
      header: "申请人",
      headerClassName: "gw-col-access-requester",
      render: (item) => item.requester_name?.trim() || "未提供",
    },
    {
      key: "reason",
      header: "申请理由",
      className: "gw-reason",
      headerClassName: "gw-col-access-reason",
      render: (item) => (
        <span className="gw-reason-text" title={item.reason?.trim() || undefined}>
          {item.reason?.trim() || "未填写"}
        </span>
      ),
    },
    {
      key: "status",
      header: "状态",
      headerClassName: "gw-col-access-status",
      render: (item) => (
        <span className={`gw-status ${statusTone[item.status] ?? "is-neutral"}`}>
          {statusLabel[item.status] ?? SAFE_FALLBACK}
        </span>
      ),
    },
    {
      key: "created",
      header: "提交时间",
      className: "gw-time",
      headerClassName: "gw-col-access-time",
      render: (item) => formatBeijingTime(item.created_at),
    },
    box === "inbox"
      ? {
          key: "actions",
          header: "操作",
          headerClassName: "gw-col-access-actions",
          render: (item) => (
            <div className="gw-actions">
              {item.status === "pending" && !loadFailed ? (
                <>
                  <button
                    className="gw-action is-primary"
                    type="button"
                    disabled={Boolean(busyId) || item.can_approve === false}
                    onClick={() => void act(item, "approve")}
                  >
                    通过
                  </button>
                  <button
                    className="gw-action is-danger"
                    type="button"
                    disabled={Boolean(busyId)}
                    onClick={() => void act(item, "reject")}
                  >
                    拒绝
                  </button>
                </>
              ) : (
                <span className="gw-muted">—</span>
              )}
            </div>
          ),
        }
      : {
          key: "reviewed",
          header: "处理结果与授权",
          headerClassName: "gw-col-access-reviewed",
          render: (item) => (
            <div className="gw-request-result">
              <span className="gw-muted">
                {item.reviewer_name?.trim()
                  ? `${item.reviewer_name} · ${formatBeijingTime(item.reviewed_at)}`
                  : item.status === "not_required"
                    ? "当前权限已满足"
                    : item.status === "cancelled"
                      ? "申请已结束"
                      : item.status === "pending"
                        ? item.waiting_hint || "等待审批"
                        : "未提供审批人"}
              </span>
              {item.status === "not_required" && <small>{item.waiting_hint}</small>}
              {ownActions(item)}
              {item.review_note?.trim() && <small>审批意见：{item.review_note}</small>}
              {item.grant_status && (
                <small>
                  {grantLabel[item.grant_status] ?? "授权状态已变化"}
                  {item.grant_status === "active" && item.grant_expires_at
                    ? ` · 至 ${formatBeijingTime(item.grant_expires_at)}`
                    : ""}
                </small>
              )}
              {item.can_reapply && (
                <Link
                  className="gw-reapply-note"
                  to={`/knowledge/${encodeURIComponent(item.asset_id)}`}
                  state={{
                    backTo: detailReturnPath(item.request_id),
                    backLabel: "返回我的原文申请",
                    source: "original-access",
                  }}
                >
                  返回资料重新申请
                </Link>
              )}
            </div>
          ),
        },
  ];

  const detail =
    items.find((item) => item.request_id === detailId) ??
    (targetDetail?.request_id === detailId ? targetDetail : null);

  const state = forbidden
    ? { title: "无原文访问权限", description: "当前账号无法查看原文访问申请。" }
    : loadFailed
      ? { title: "原文访问申请加载失败", description: "请稍后重试。" }
      : box === "inbox"
        ? { title: "暂无待审批申请", description: "当前没有需要处理的原文访问申请。" }
        : { title: "暂无申请记录", description: "当前没有原文访问申请记录。" };

  return (
    <GovernanceWorkspace active="original-access" loading={loading} onRefresh={() => void load()}>
      {projectId && (
        <div className="gw-feedback is-info" role="status">
          正在查看当前项目的原文申请。
          <button
            type="button"
            onClick={() =>
              setSearchParams((previous) => {
                const next = new URLSearchParams(previous);
                next.delete("project_id");
                return next;
              })
            }
          >
            查看全部申请
          </button>
        </div>
      )}
      {noticeTargetId &&
        !loading &&
        !forbidden &&
        !loadFailed &&
        !targetLoading &&
        targetError &&
        !items.some((item) => item.request_id === noticeTargetId) && (
          <div className="gw-feedback is-info" role="status">
            {targetError}
          </div>
        )}
      <div className="gw-toolbar" aria-label="原文访问队列">
        <div className="gw-box-switch" role="group" aria-label="申请范围">
          <button
            className={box === "inbox" ? "is-active" : ""}
            type="button"
            disabled={loading || Boolean(busyId)}
            aria-pressed={box === "inbox"}
            onClick={() => {
              changeBox("inbox");
            }}
          >
            待我审批
          </button>
          <button
            className={box === "mine" ? "is-active" : ""}
            type="button"
            disabled={loading || Boolean(busyId)}
            aria-pressed={box === "mine"}
            onClick={() => {
              changeBox("mine");
            }}
          >
            我的申请
          </button>
        </div>
        <div className="gw-toolbar-actions">
          <span className="gw-total">共 {items.length} 条</span>
        </div>
      </div>

      {feedback && (
        <div className={`gw-feedback is-${feedback.tone}`} role="status">
          {feedback.text}
        </div>
      )}

      <BulkSelectionRail
        selectedCount={selectedEligible.length}
        pageSelectedCount={selectedEligible.length}
        matchingCount={eligibleItems.length}
        allMatchingSelected={pageAllSelected}
        busy={bulkBusy}
        onClear={() => setSelectedIds([])}
      >
        <button
          className="gw-action is-primary"
          disabled={bulkBusy}
          onClick={() => setBulkAction("approve")}
          type="button"
        >
          批量批准（{selectedEligible.length}）
        </button>
        <button
          className="gw-action is-danger"
          disabled={bulkBusy}
          onClick={() => setBulkAction("reject")}
          type="button"
        >
          批量拒绝（{selectedEligible.length}）
        </button>
      </BulkSelectionRail>

      {loadFailed && items.length > 0 && (
        <p role="alert">原文访问申请加载失败，保留上次结果，请刷新核对。</p>
      )}
      <DataTable
        columns={box === "inbox" ? columns : columns.filter((c) => c.key !== "select")}
        rows={items}
        rowKey={(item) => item.request_id}
        loading={loading}
        loadingText="正在加载原文访问申请…"
        emptyText={
          <div className="gw-state">
            <strong>{state.title}</strong>
            <p>{state.description}</p>
            {loadFailed && (
              <button className="gw-action" type="button" onClick={() => void load()}>
                重试
              </button>
            )}
          </div>
        }
        wrapClassName="gw-table-wrap"
        tableClassName="gw-table gw-access-table"
        ariaLabel={box === "inbox" ? "待我审批的原文访问申请" : "我的原文访问申请"}
      />
      <ConfirmDialog
        open={bulkAction !== null}
        title={bulkAction === "approve" ? "批量批准原文访问" : "批量拒绝原文访问"}
        description={`将处理选中的 ${selectedEligible.length} 项申请；状态或权限已变化的申请会被安全跳过。`}
        confirmText={bulkAction === "approve" ? "确认批量批准" : "确认批量拒绝"}
        busy={bulkBusy}
        danger={bulkAction === "reject"}
        onConfirm={() => void runBulk()}
        onCancel={() => {
          if (!bulkBusy) setBulkAction(null);
        }}
      />
      <DetailDrawer
        portal
        open={Boolean(detail)}
        title={detail ? safeTitle(detail) : "原文访问申请"}
        description="原文访问申请"
        className="approval-detail-drawer"
        onClose={() => setDetailId(null)}
        busy={Boolean(busyId)}
        footer={
          detail && !loadFailed && box === "inbox" && detail.status === "pending" ? (
            <div className="gw-actions">
              <button
                className="gw-action is-danger"
                disabled={Boolean(busyId)}
                onClick={() => void act(detail, "reject")}
              >
                拒绝
              </button>
              <button
                className="gw-action is-primary"
                disabled={Boolean(busyId) || detail.can_approve === false}
                onClick={() => void act(detail, "approve")}
              >
                通过
              </button>
            </div>
          ) : detail ? (
            ownActions(detail)
          ) : undefined
        }
      >
        {detail && (
          <div className="approval-detail-layout">
            <section className="approval-detail-material">
              <h3>申请信息</h3>
              <dl>
                <div>
                  <dt>申请人</dt>
                  <dd>{detail.requester_name?.trim() || "未提供"}</dd>
                </div>
                <div>
                  <dt>资料范围</dt>
                  <dd>{scopeLabel[detail.scope ?? ""] ?? SAFE_FALLBACK}</dd>
                </div>
                <div>
                  <dt>提交时间</dt>
                  <dd>{formatBeijingTime(detail.created_at)}</dd>
                </div>
              </dl>
              <h3>申请理由</h3>
              <p>{detail.reason?.trim() || "未填写"}</p>
              <Link
                className="product-button is-secondary"
                to={`/knowledge/${encodeURIComponent(detail.asset_id)}`}
                state={{
                  backTo: detailReturnPath(detail.request_id),
                  backLabel: "返回原文访问申请",
                  source: "original-access",
                }}
              >
                查看资料与摘要
              </Link>
            </section>
            <aside className="approval-detail-progress">
              <h3>审批进度</h3>
              <span className={`gw-status ${statusTone[detail.status] ?? "is-neutral"}`}>
                {statusLabel[detail.status] ?? SAFE_FALLBACK}
              </span>
              {detail.waiting_hint && <p>{detail.waiting_hint}</p>}
              {detail.timeout_at && <p>自动审批检查时间 {formatBeijingTime(detail.timeout_at)}</p>}
              {detail.reviewer_name && <p>审批人：{detail.reviewer_name}</p>}
              {detail.reviewed_at && <p>处理于 {formatBeijingTime(detail.reviewed_at)}</p>}
              {detail.review_note && <p>审批意见：{detail.review_note}</p>}
              {detail.status === "approved" && detail.grant_status && (
                <Link
                  to={`/original-access/grants?request_id=${encodeURIComponent(detail.request_id)}`}
                >
                  查看这条授权记录
                </Link>
              )}
              {detail.grant_status && <p>{grantLabel[detail.grant_status] ?? "授权状态已变化"}</p>}
              {detail.grant_status === "active" && detail.grant_expires_at && (
                <p>有效期至 {formatBeijingTime(detail.grant_expires_at)}</p>
              )}
            </aside>
            {feedback && (
              <p className={`gw-feedback is-${feedback.tone}`} role="status">
                {feedback.text}
              </p>
            )}
          </div>
        )}
      </DetailDrawer>
      <ConfirmDialog
        open={!!ownAction}
        title={ownAction?.action === "withdraw" ? "撤回申请" : "提醒审批人"}
        description={
          ownAction?.action === "withdraw"
            ? "撤回后本次申请结束，需要时可重新申请。"
            : "将向审批人发送站内提醒，同一申请每天只提醒一次。"
        }
        confirmText={ownAction?.action === "withdraw" ? "确认撤回" : "确认催办"}
        busy={!!busyId}
        danger={ownAction?.action === "withdraw"}
        onConfirm={() => void manage()}
        onCancel={() => {
          if (!busyId) setOwnAction(null);
        }}
      />
    </GovernanceWorkspace>
  );
}
