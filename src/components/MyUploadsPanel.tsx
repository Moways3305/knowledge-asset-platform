import PagePagination from "./PagePagination";
import { RefreshParseButton } from "./operations/AssetTools";
import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { fetchMyUploads } from "../api/ingest";
import { ApiError } from "../api/http";
import {
  queryChoice,
  queryDate,
  queryPage,
  useKnowledgeQueryState,
} from "../pages/controllers/knowledgeQueryState";
import type { MyUploadItemDTO } from "../types/ingest";

const statusLabels: Record<MyUploadItemDTO["final_status"], string> = {
  processing: "处理中",
  awaiting_confirmation: "待确认",
  waiting_review: "等待审核",
  rejected: "审核已拒绝",
  completed: "已完成",
  failed: "处理失败",
  duplicate_skipped: "跳过重复",
  cancelled: "已取消",
};

const processingLabels: Record<string, string> = {
  pending: "等待处理",
  processing: "处理中",
  pending_confirmation: "待确认",
  waiting_review: "等待审核",
  rejected: "审核已拒绝",
  completed: "处理完成",
  failed: "处理失败",
  duplicate_skipped: "已跳过重复",
  cancelled: "已取消",
};

export default function MyUploadsPanel({
  onClose,
  onReupload,
}: {
  onClose: () => void;
  onReupload?: () => void;
}) {
  const [items, setItems] = useState<MyUploadItemDTO[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const { query, updateQuery } = useKnowledgeQueryState();
  const requestedTask = query.get("task_id") ?? "";
  const page = requestedTask ? 1 : queryPage(query);
  const pageSize = 50;
  const [total, setTotal] = useState(0);
  const scope = queryChoice(query, "upload_scope", ["", "personal", "project", "company"], "");
  const status = queryChoice(query, "upload_status", ["", ...Object.keys(statusLabels)], "");
  const duplicate = queryChoice(
    query,
    "upload_duplicate",
    ["", "skipped", "independent", "none"],
    "",
  );
  const since = queryDate(query, "upload_since");
  const until = queryDate(query, "upload_until");
  const setFilter = (key: string, value: string) =>
    updateQuery({ [key]: value, task_id: null, target_id: null });
  const historyQuery = new URLSearchParams(query);
  historyQuery.set("view", "history");
  const historyPath = `/upload?${historyQuery}`;
  const uploadQuery = new URLSearchParams({ source: "local" });
  const projectId = query.get("project_id");
  if (projectId) uploadQuery.set("project_id", projectId);
  const reuploadPath = `/upload?${uploadQuery}`;

  useEffect(() => {
    let live = true;
    setLoading(true);
    setError(null);
    void fetchMyUploads(
      requestedTask
        ? { taskId: requestedTask }
        : {
            page,
            pageSize,
            scope: scope || undefined,
            finalStatus: status || undefined,
            duplicateResult: duplicate || undefined,
            since: since ? new Date(`${since}T00:00:00`).toISOString() : undefined,
            until: until ? new Date(`${until}T23:59:59`).toISOString() : undefined,
          },
    )
      .then((value) => {
        if (!live) return;
        const last = Math.max(1, Math.ceil(value.total / pageSize));
        if (page > last) {
          updateQuery({ page: last }, { replace: true });
          return;
        }
        setItems(value.items);
        setTotal(value.total);
      })
      .catch((reason) => {
        if (live) setError(reason instanceof ApiError ? reason.message : "上传记录加载失败");
      })
      .finally(() => {
        if (live) setLoading(false);
      });
    return () => {
      live = false;
    };
  }, [duplicate, scope, since, status, until, requestedTask, page, updateQuery]);

  const [filtersOpen, setFiltersOpen] = useState(false);
  const filterCount = [scope, status, duplicate, since, until].filter(Boolean).length;
  const filtered = Boolean(scope || status || duplicate || since || until);
  return (
    <section className="my-uploads" aria-labelledby="my-uploads-title">
      <header>
        <div>
          <span className="upload77-kicker">仅本人可见</span>
          <h2 id="my-uploads-title">我上传的资料</h2>
        </div>
        <button className="btn-secondary" type="button" onClick={onClose}>
          返回上传
        </button>
      </header>
      {requestedTask && (
        <p role="status">
          正在查看这条上传记录。
          <button
            type="button"
            className="btn-secondary"
            onClick={() => updateQuery({ task_id: null, target_id: null })}
          >
            查看全部上传记录
          </button>
        </p>
      )}
      <button
        className="btn-secondary my-uploads-filter-toggle"
        type="button"
        aria-controls="my-upload-filters"
        aria-expanded={filtersOpen}
        onClick={() => setFiltersOpen(!filtersOpen)}
      >
        {filtersOpen ? "收起筛选" : "筛选记录"}
        {filterCount > 0 && `（${filterCount}）`}
      </button>
      <div
        id="my-upload-filters"
        className={`my-uploads-filters${filtersOpen ? " is-open" : ""}`}
        aria-label="上传记录筛选"
      >
        <label>
          <span>目标范围</span>
          <select value={scope} onChange={(e) => setFilter("upload_scope", e.target.value)}>
            <option value="">全部</option>
            <option value="personal">个人库</option>
            <option value="project">项目库</option>
            <option value="company">公司库</option>
          </select>
        </label>
        <label>
          <span>最终状态</span>
          <select value={status} onChange={(e) => setFilter("upload_status", e.target.value)}>
            <option value="">全部</option>
            <option value="processing">处理中</option>
            <option value="awaiting_confirmation">待确认</option>
            <option value="waiting_review">等待审核</option>
            <option value="rejected">审核已拒绝</option>
            <option value="completed">已完成</option>
            <option value="failed">失败</option>
            <option value="duplicate_skipped">跳过重复</option>
            <option value="cancelled">已取消</option>
          </select>
        </label>
        <label>
          <span>重复结果</span>
          <select value={duplicate} onChange={(e) => setFilter("upload_duplicate", e.target.value)}>
            <option value="">全部</option>
            <option value="skipped">本次不入库</option>
            <option value="independent">独立入库</option>
            <option value="none">未处理重复</option>
          </select>
        </label>
        <label>
          <span>开始日期</span>
          <input
            type="date"
            value={since}
            onChange={(e) => setFilter("upload_since", e.target.value)}
          />
        </label>
        <label>
          <span>结束日期</span>
          <input
            type="date"
            value={until}
            onChange={(e) => setFilter("upload_until", e.target.value)}
          />
        </label>
      </div>
      {loading ? (
        <p role="status">正在加载上传记录…</p>
      ) : error ? (
        <p role="alert">{error}</p>
      ) : items.length === 0 ? (
        <p className="my-uploads-empty">
          {requestedTask
            ? "该上传记录不存在或当前账号无权查看。"
            : filtered
              ? "当前筛选无结果"
              : "尚未上传资料"}
        </p>
      ) : (
        <div className="my-uploads-list">
          {items.map((item) => (
            <article key={item.task_id}>
              <div>
                <strong>{item.source_file_name}</strong>
                <span>{new Date(item.uploaded_at).toLocaleString()}</span>
              </div>
              <p className="my-upload-final-status">{statusLabels[item.final_status]}</p>
              <details open={requestedTask === item.task_id}>
                <summary>处理详情</summary>
                <dl>
                  <div>
                    <dt>目标</dt>
                    <dd>
                      {item.target_scope === "personal"
                        ? "个人库"
                        : item.target_scope === "project"
                          ? item.target_project_name
                            ? `项目库 · ${item.target_project_name}`
                            : "项目库"
                          : item.target_scope === "company"
                            ? "公司库"
                            : "待选择"}
                    </dd>
                  </div>
                  <div>
                    <dt>处理状态</dt>
                    <dd>{processingLabels[item.processing_status] ?? "状态更新中"}</dd>
                  </div>
                  <div>
                    <dt>重复处理</dt>
                    <dd>
                      {item.duplicate_result === "skipped"
                        ? "本次不入库"
                        : item.duplicate_result === "independent"
                          ? "作为独立资料入库"
                          : "无"}
                    </dd>
                  </div>
                </dl>
                {item.result_asset_id && <RefreshParseButton taskId={item.task_id} />}
              </details>
              {item.final_status === "rejected" && (
                <>
                  <p>审核意见：{item.review_comment || "请根据审核要求修改资料后重新上传。"}</p>
                  <Link
                    to={reuploadPath}
                    onClick={(event) => {
                      if (
                        event.button === 0 &&
                        !event.ctrlKey &&
                        !event.metaKey &&
                        !event.shiftKey &&
                        !event.altKey
                      )
                        onReupload?.();
                    }}
                  >
                    修改后重新上传
                  </Link>
                </>
              )}
              {item.result_asset_id && (
                <Link
                  to={`/knowledge/${item.result_asset_id}`}
                  state={{
                    backTo: historyPath,
                    backLabel: "返回上传记录",
                    source: "upload",
                  }}
                >
                  查看资产详情
                </Link>
              )}
            </article>
          ))}
        </div>
      )}
      {!loading && !error && total > pageSize && (
        <PagePagination
          page={page}
          totalPages={Math.ceil(total / pageSize)}
          summary={`共 ${total} 条`}
          ariaLabel="上传记录分页"
          onPageChange={(next) => updateQuery({ page: next })}
        />
      )}
    </section>
  );
}
