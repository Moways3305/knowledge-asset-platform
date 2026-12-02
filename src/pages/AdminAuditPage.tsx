import { AuditTraceButton, AgentCallButton } from "../components/operations/ReadTools";
import CollectionWorkspace from "../components/CollectionWorkspace";
import { Fragment, useCallback, useEffect, useRef, useState } from "react";
import { Check, ChevronDown, ChevronRight, RefreshCw } from "lucide-react";
import { fetchAudit, markAuditProcessed } from "../api/admin";
import { ApiError } from "../api/http";
import { Link } from "react-router-dom";
import { PageHeader, PageToolbar, ProductPage } from "../components/ProductLayout";
import PagePagination from "../components/PagePagination";
import { LogWindowSelect } from "../components/operations/LogWindowSelect";
import type { LogWindow } from "../types/ops";
import type { AuditEventDTO, AuditListResponseDTO } from "../types/audit";
import { auditActionLabel, auditLoginSummary, auditTargetTypeLabel } from "../utils/auditDisplay";
import { formatBeijingTime } from "../utils/time";

type LogTab = "operation" | "exception" | "login";

const tabLabel: Record<LogTab, string> = { operation: "操作", exception: "异常", login: "登录" };
const stageLabel: Record<string, string> = {
  extraction: "内容提取",
  ocr: "文字识别",
  processing: "文件处理",
  content_generation: "内容生成",
  other: "其他入库失败",
};
const severityLabel: Record<string, string> = {
  critical: "严重",
  error: "错误",
  warning: "警告",
};
const roleLabel: Record<string, string> = {
  boss: "总经理",
  consulting_director: "咨询总监",
  consultant: "顾问",
  admin: "管理员",
  project_manager: "项目经理",
  coach: "辅导老师",
};

function safeRole(event: AuditEventDTO) {
  return roleLabel[event.actor_company_role ?? ""] ?? "未标注";
}

// 事件 → 当前状态入口：审计是历史快照，资产现状请跳到对应工作区查看。
function stateHref(event: AuditEventDTO, view: string): string | null {
  if (!event.target_id) return null;
  if (event.target_type === "knowledge_asset") {
    return view === "governance" ? `/knowledge/${encodeURIComponent(event.target_id)}` : null;
  }
  if (event.target_type === "indexing_operation_job") {
    return `/admin/ingest?target_id=${encodeURIComponent(event.target_id)}`;
  }
  if (event.target_type === "ingest_task") {
    return "/admin/ingest";
  }
  return null;
}

export default function AdminAuditPage() {
  const [activeTab, setActiveTab] = useState<LogTab>("exception");
  const [items, setItems] = useState<AuditEventDTO[]>([]);
  const [failureStage, setFailureStage] = useState("");
  const [failureGroups, setFailureGroups] = useState<
    NonNullable<AuditListResponseDTO["failure_groups"]>
  >([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [view, setView] = useState("");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [filterSeverity, setFilterSeverity] = useState("");
  const [recordWindow, setRecordWindow] = useState<LogWindow>("recent");
  const [filterProcessed, setFilterProcessed] = useState("unprocessed");
  const [processingId, setProcessingId] = useState<string | null>(null);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const PAGE_SIZE = 50;
  const listRequest = useRef(0);
  const loadedScope = useRef("");
  const auditRows = useRef(new Map<string, HTMLTableRowElement>());
  const focusAfterProcessing = useRef<{ id: string; index: number } | null>(null);
  const refreshButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const pending = focusAfterProcessing.current;
    if (!pending || processingId || loading) return;
    focusAfterProcessing.current = null;
    const row = auditRows.current.get(pending.id);
    if (document.activeElement !== document.body && !row?.contains(document.activeElement)) return;
    const next = items[Math.min(pending.index, items.length - 1)];
    const target = row ?? (next && auditRows.current.get(next.id));
    (target?.querySelector<HTMLElement>(".secops-detail-toggle") ?? refreshButton.current)?.focus();
  }, [items, loading, processingId]);

  const loadList = useCallback(
    async (tab: LogTab, pageNum: number) => {
      const request = ++listRequest.current;
      setLoading(true);
      setError(null);
      const exceptionWindow = tab === "exception" ? recordWindow : undefined;
      const scope = JSON.stringify([
        tab,
        pageNum,
        filterSeverity,
        filterProcessed,
        exceptionWindow,
        failureStage,
      ]);
      if (loadedScope.current !== scope) {
        setItems([]);
        setFailureGroups([]);
        setTotal(0);
        setPage(pageNum);
        setExpandedId(null);
      }
      try {
        const response = await fetchAudit({
          logType: tab,
          groupIngest: tab === "exception" && !failureStage,
          failureStage: tab === "exception" ? failureStage || undefined : undefined,
          recordWindow: exceptionWindow,
          severity: tab === "exception" ? filterSeverity || undefined : undefined,
          isProcessed:
            tab === "exception" && filterProcessed ? filterProcessed === "processed" : undefined,
          page: pageNum,
          pageSize: PAGE_SIZE,
        });
        if (request !== listRequest.current) return;
        loadedScope.current = scope;
        const lastPage = Math.max(1, Math.ceil(response.total / PAGE_SIZE));
        if (pageNum > lastPage && response.items.length === 0) {
          void loadList(tab, lastPage);
          return;
        }
        setFailureGroups(response.failure_groups ?? []);
        setItems(response.items);
        setTotal(response.total);
        setPage(response.page);
        setView(response.view);
        setExpandedId((current) =>
          response.items.some((item) => item.id === current) ? current : null,
        );
      } catch (reason) {
        if (request !== listRequest.current) return;
        if (reason instanceof ApiError && [401, 403].includes(reason.status)) {
          loadedScope.current = "";
          setItems([]);
          setFailureGroups([]);
          setTotal(0);
          setExpandedId(null);
        }
        setError(
          reason instanceof ApiError && reason.status === 403
            ? "当前身份没有审计日志查看权限。"
            : "审计日志暂时无法加载，请稍后重试。",
        );
      } finally {
        if (request === listRequest.current) setLoading(false);
      }
    },
    [filterProcessed, filterSeverity, recordWindow, failureStage],
  );

  useEffect(() => {
    void loadList(activeTab, 1);
    return () => {
      listRequest.current += 1;
    };
  }, [activeTab, filterProcessed, filterSeverity, loadList]);

  const canProcess = view === "admin_metadata";

  const handleMarkProcessed = useCallback(
    async (event: AuditEventDTO) => {
      if (!canProcess || event.is_processed || processingId || loading) return;
      setProcessingId(event.id);
      setNotice(null);
      try {
        const currentList = listRequest.current;
        await markAuditProcessed(event.id);
        if (currentList !== listRequest.current) return;
        const row = auditRows.current.get(event.id);
        if (document.activeElement === document.body || row?.contains(document.activeElement)) {
          focusAfterProcessing.current = {
            id: event.id,
            index: items.findIndex((item) => item.id === event.id),
          };
        }
        setItems((current) =>
          current.map((item) => (item.id === event.id ? { ...item, is_processed: true } : item)),
        );
        setNotice("异常记录已标记为已处理。");
        if (window.matchMedia?.("(prefers-reduced-motion: no-preference)").matches) {
          if (filterProcessed === "unprocessed") {
            const exit = row?.animate?.([{ opacity: 1 }, { opacity: 0 }], {
              duration: 150,
              delay: 250,
              fill: "forwards",
            });
            await exit?.finished.catch(() => {});
            exit?.cancel();
          } else {
            row?.querySelector(".secops-pill")?.animate?.([{ opacity: 0.4 }, { opacity: 1 }], 150);
          }
        }
        if (currentList !== listRequest.current) return;
        if (filterProcessed === "unprocessed") {
          setItems((current) => current.filter((item) => item.id !== event.id));
        }
        const lastOnPage = filterProcessed === "unprocessed" && items.length === 1 && page > 1;
        await loadList(activeTab, lastOnPage ? page - 1 : page);
      } catch (reason) {
        if (reason instanceof ApiError && reason.status === 403) setView("governance");
        setError(
          reason instanceof ApiError && reason.status === 403
            ? "当前身份仅可查看审计记录，不能标记处理。"
            : "处理状态保存失败，请稍后重试。",
        );
      } finally {
        setProcessingId(null);
      }
    },
    [canProcess, processingId, loading, loadList, activeTab, page, filterProcessed, items],
  );

  const logs = items;
  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));

  return (
    <ProductPage className="secops-page audit-page admin-control-page">
      <PageHeader title="审计日志" description="查看操作记录，核查异常与处理结果。" />
      <div className="secops-console">
        <main className="secops-main-workspace">
          {view === "governance" && !error && (
            <div className="secops-banner is-readonly">
              当前为只读审计视图，可核查记录但不能标记处理。
            </div>
          )}
          {error && (
            <div className="secops-banner is-error" role="alert">
              {error}
            </div>
          )}
          {notice && (
            <div className="audit-process-announcement" role="status">
              {notice}
            </div>
          )}
          <section className="secops-workspace" aria-label="审计记录">
            <CollectionWorkspace
              filters={
                <PageToolbar
                  className="secops-toolbar"
                  start={
                    <div className="secops-tabs" role="tablist">
                      {(Object.keys(tabLabel) as LogTab[]).map((tab) => (
                        <button
                          key={tab}
                          role="tab"
                          disabled={Boolean(processingId)}
                          aria-selected={activeTab === tab}
                          className={activeTab === tab ? "is-active" : ""}
                          onClick={() => {
                            setFailureStage("");
                            setActiveTab(tab);
                          }}
                        >
                          {tabLabel[tab]}
                        </button>
                      ))}
                    </div>
                  }
                  end={
                    <div className="secops-toolbar-actions">
                      {activeTab === "exception" && (
                        <div className="secops-filters">
                          <LogWindowSelect
                            label="异常记录范围"
                            value={recordWindow}
                            onChange={setRecordWindow}
                            disabled={Boolean(processingId)}
                          />
                          <label>
                            级别
                            <select
                              aria-label="异常级别"
                              disabled={Boolean(processingId)}
                              value={filterSeverity}
                              onChange={(event) => setFilterSeverity(event.target.value)}
                            >
                              <option value="">全部</option>
                              <option value="critical">严重</option>
                              <option value="error">错误</option>
                              <option value="warning">警告</option>
                            </select>
                          </label>
                          <label>
                            状态
                            <select
                              aria-label="处理状态"
                              disabled={Boolean(processingId)}
                              value={filterProcessed}
                              onChange={(event) => setFilterProcessed(event.target.value)}
                            >
                              <option value="">全部</option>
                              <option value="unprocessed">未处理</option>
                              <option value="processed">已处理</option>
                            </select>
                          </label>
                        </div>
                      )}
                      <span className="secops-count">
                        共 {total + failureGroups.reduce((sum, group) => sum + group.count, 0)} 条
                      </span>
                      <button
                        className="btn-small"
                        onClick={() => {
                          void loadList(activeTab, page);
                        }}
                        ref={refreshButton}
                        disabled={loading || Boolean(processingId)}
                      >
                        <RefreshCw size={13} aria-hidden="true" /> {loading ? "刷新中…" : "刷新"}
                      </button>
                    </div>
                  }
                />
              }
            >
              {activeTab === "exception" && failureStage && (
                <div className="audit-group-scope">
                  <strong>{stageLabel[failureStage]} · 逐条记录</strong>
                  <button type="button" className="btn-small" onClick={() => setFailureStage("")}>
                    返回异常汇总
                  </button>
                </div>
              )}
              {activeTab === "exception" && failureGroups.length > 0 && (
                <section className="audit-failure-groups" aria-label="同类入库失败">
                  {failureGroups.map((group) => (
                    <div key={group.stage} className="audit-group-scope">
                      <strong>
                        {stageLabel[group.stage]} · {group.count} 条异常
                      </strong>
                      <span>最近发生于 {formatBeijingTime(group.latest_at)}</span>
                      <button
                        type="button"
                        className="btn-small"
                        onClick={() => setFailureStage(group.stage)}
                      >
                        查看记录
                      </button>
                    </div>
                  ))}
                </section>
              )}
              {(logs.length > 0 || !failureGroups.length) && (
                <div className="secops-table-wrap">
                  <table data-responsive-table className="secops-table">
                    <thead>
                      <tr>
                        <th className="secops-time-heading">时间</th>
                        <th>{activeTab === "login" ? "用户" : "事项"}</th>
                        <th>{activeTab === "login" ? "结果" : "操作人"}</th>
                        <th>{activeTab === "exception" ? "级别" : "角色"}</th>
                        <th>{activeTab === "exception" ? "状态" : "对象"}</th>
                        {activeTab === "exception" && <th>操作</th>}
                      </tr>
                    </thead>
                    <tbody>
                      {logs.map((item) => (
                        <Fragment key={item.id}>
                          <tr
                            ref={(row) => {
                              if (row) auditRows.current.set(item.id, row);
                              else auditRows.current.delete(item.id);
                            }}
                            className={
                              activeTab === "exception" &&
                              !item.is_processed &&
                              (item.severity === "critical" || item.severity === "error")
                                ? "is-actionable"
                                : ""
                            }
                          >
                            <td data-label="时间" className="secops-time">
                              {formatBeijingTime(item.created_at)}
                            </td>
                            <td
                              data-label={activeTab === "login" ? "用户" : "事项"}
                              className="secops-primary"
                            >
                              {activeTab === "login"
                                ? (item.actor_name ?? "未知用户")
                                : auditActionLabel(item.action)}
                              {activeTab !== "exception" && item.trace_id && (
                                <AuditTraceButton traceId={item.trace_id} />
                              )}
                              {item.target_type === "agent_call" &&
                                item.target_id &&
                                view === "governance" && (
                                  <AgentCallButton callId={item.target_id} />
                                )}
                            </td>
                            <td data-label={activeTab === "login" ? "结果" : "操作人"}>
                              {activeTab === "login"
                                ? auditLoginSummary(item)
                                : (item.actor_name ?? "系统操作")}
                            </td>
                            <td data-label={activeTab === "exception" ? "级别" : "角色"}>
                              {activeTab === "exception" ? (
                                <span
                                  className={`secops-pill severity-${item.severity ?? "unknown"}`}
                                >
                                  {severityLabel[item.severity ?? ""] ?? "未分级"}
                                </span>
                              ) : (
                                safeRole(item)
                              )}
                            </td>
                            <td data-label={activeTab === "exception" ? "状态" : "对象"}>
                              {activeTab === "exception" ? (
                                <span
                                  className={`secops-pill ${item.is_processed ? "is-done" : "is-pending"}`}
                                >
                                  {item.is_processed && <Check size={12} aria-hidden="true" />}{" "}
                                  {item.is_processed ? "已处理" : "未处理"}
                                </span>
                              ) : (
                                auditTargetTypeLabel(item.target_type)
                              )}
                            </td>
                            {activeTab === "exception" && (
                              <td data-label="操作">
                                <div className="secops-row-actions">
                                  <button
                                    className="btn-small secops-detail-toggle"
                                    onClick={() =>
                                      setExpandedId(expandedId === item.id ? null : item.id)
                                    }
                                    aria-expanded={expandedId === item.id}
                                    aria-label={expandedId === item.id ? "收起详情" : "展开详情"}
                                    aria-controls={
                                      expandedId === item.id ? `audit-detail-${item.id}` : undefined
                                    }
                                  >
                                    {expandedId === item.id ? (
                                      <ChevronDown size={13} aria-hidden="true" />
                                    ) : (
                                      <ChevronRight size={13} aria-hidden="true" />
                                    )}
                                    详情
                                  </button>
                                  {!item.is_processed && canProcess ? (
                                    <button
                                      className="btn-small"
                                      disabled={Boolean(processingId) || loading}
                                      onClick={() => void handleMarkProcessed(item)}
                                    >
                                      {processingId === item.id ? "保存中…" : "标记已处理"}
                                    </button>
                                  ) : (
                                    <span className="secops-muted">
                                      {item.is_processed ? "已完成" : "只读"}
                                    </span>
                                  )}
                                </div>
                              </td>
                            )}
                          </tr>
                          {activeTab === "exception" && expandedId === item.id && (
                            <tr className="secops-detail-row">
                              <td colSpan={6}>
                                <div id={`audit-detail-${item.id}`} className="secops-detail-grid">
                                  {(item.trace_id || stateHref(item, view)) && (
                                    <div className="audit-detail-actions">
                                      {item.trace_id && (
                                        <AuditTraceButton traceId={item.trace_id} />
                                      )}
                                      {stateHref(item, view) && (
                                        <Link
                                          className="secops-state-link"
                                          to={stateHref(item, view)!}
                                        >
                                          {item.target_type === "ingest_task"
                                            ? "查看入库管理"
                                            : "查看当前状态"}
                                        </Link>
                                      )}
                                    </div>
                                  )}
                                  {item.trace_id && (
                                    <div className="secops-detail-item">
                                      <span className="secops-detail-label">追踪 ID</span>
                                      <code className="secops-detail-value">{item.trace_id}</code>
                                    </div>
                                  )}
                                  {item.denied_reason && (
                                    <div className="secops-detail-item">
                                      <span className="secops-detail-label">拒绝原因</span>
                                      <code className="secops-detail-value">
                                        {item.denied_reason}
                                      </code>
                                    </div>
                                  )}
                                  {item.risk_level && (
                                    <div className="secops-detail-item">
                                      <span className="secops-detail-label">风险等级</span>
                                      <span className="secops-detail-value">{item.risk_level}</span>
                                    </div>
                                  )}
                                  {item.actor_user_id && (
                                    <div className="secops-detail-item">
                                      <span className="secops-detail-label">操作人 ID</span>
                                      <code className="secops-detail-value">
                                        {item.actor_user_id}
                                      </code>
                                    </div>
                                  )}
                                  {item.target_id && (
                                    <div className="secops-detail-item">
                                      <span className="secops-detail-label">目标 ID</span>
                                      <code className="secops-detail-value">{item.target_id}</code>
                                    </div>
                                  )}
                                  {item.processed_at && (
                                    <div className="secops-detail-item">
                                      <span className="secops-detail-label">处理时间</span>
                                      <span className="secops-detail-value">
                                        {formatBeijingTime(item.processed_at)}
                                      </span>
                                    </div>
                                  )}
                                  {item.processed_by && (
                                    <div className="secops-detail-item">
                                      <span className="secops-detail-label">处理人 ID</span>
                                      <code className="secops-detail-value">
                                        {item.processed_by}
                                      </code>
                                    </div>
                                  )}
                                  {item.before_snapshot && (
                                    <div className="secops-detail-item secops-detail-snapshot">
                                      <span className="secops-detail-label">变更前</span>
                                      <pre className="secops-detail-value">
                                        {JSON.stringify(item.before_snapshot, null, 2)}
                                      </pre>
                                    </div>
                                  )}
                                  {item.after_snapshot && (
                                    <div className="secops-detail-item secops-detail-snapshot">
                                      <span className="secops-detail-label">变更后</span>
                                      <pre className="secops-detail-value">
                                        {JSON.stringify(item.after_snapshot, null, 2)}
                                      </pre>
                                    </div>
                                  )}
                                  {item.extra && (
                                    <div className="secops-detail-item secops-detail-snapshot">
                                      <span className="secops-detail-label">附加信息</span>
                                      <pre className="secops-detail-value">
                                        {JSON.stringify(item.extra, null, 2)}
                                      </pre>
                                    </div>
                                  )}
                                </div>
                              </td>
                            </tr>
                          )}
                        </Fragment>
                      ))}
                      {!loading && !error && logs.length === 0 && (
                        <tr>
                          <td colSpan={activeTab === "exception" ? 6 : 5} className="secops-empty">
                            {activeTab === "operation"
                              ? "暂无操作记录"
                              : activeTab === "exception"
                                ? "暂无符合条件的异常记录"
                                : "暂无登录记录"}
                          </td>
                        </tr>
                      )}
                      {loading && logs.length === 0 && (
                        <tr>
                          <td colSpan={activeTab === "exception" ? 6 : 5} className="secops-empty">
                            正在加载审计记录…
                          </td>
                        </tr>
                      )}
                    </tbody>
                  </table>
                </div>
              )}
              {(total > PAGE_SIZE || page > 1) && (
                <PagePagination
                  className="secops-pagination"
                  ariaLabel="审计日志分页"
                  page={page}
                  totalPages={totalPages}
                  disabled={loading || Boolean(processingId)}
                  onPageChange={(nextPage) => void loadList(activeTab, nextPage)}
                  summary={
                    <>
                      第 {page} / {totalPages} 页 · 共 {total} 条
                    </>
                  }
                />
              )}
            </CollectionWorkspace>
          </section>
        </main>
      </div>
    </ProductPage>
  );
}
