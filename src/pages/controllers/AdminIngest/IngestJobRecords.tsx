import DataTable from "../../../components/DataTable";
import PagePagination from "../../../components/PagePagination";
import { formatBeijingTime } from "../../../utils/time";
import { ListFilter } from "lucide-react";
import { jobOpLabel, jobStatusLabel, jobTone, safeJobOperation, safeJobStatus } from "./model";
import type { AdminIngestController } from "./useAdminIngest";
export function IngestJobRecords({ controller }: { controller: AdminIngestController }) {
  const {
    jobFiltersOpen,
    setJobFiltersOpen,
    jobTypeFilter,
    jobStatusFilter,
    jobDateFilter,
    setJobTypeFilter,
    setJobPage,
    setJobStatusFilter,
    setJobDateFilter,
    jobHistory,
    historyState,
    retryHistory,
    currentJobPage,
    setSelectedJob,
    jobPageCount,
  } = controller;
  return (
    <section id="ingest-jobs" tabIndex={-1} className="ao84-jobs" aria-label="作业记录">
      <div className="ingest-record-toolbar">
        <button
          className="btn-small ingest-mobile-filter-toggle"
          aria-expanded={jobFiltersOpen}
          aria-controls="ingest-record-filters"
          onClick={() => setJobFiltersOpen(!jobFiltersOpen)}
        >
          <ListFilter size={15} aria-hidden="true" />
          {jobFiltersOpen ? "收起筛选" : "筛选记录"}
          {jobTypeFilter !== "all" || jobStatusFilter !== "all" || jobDateFilter
            ? "（已筛选）"
            : ""}
        </button>
        <div
          id="ingest-record-filters"
          className={`ingest-record-filters${jobFiltersOpen ? " is-open" : ""}`}
        >
          <label>
            操作类型
            <select
              value={jobTypeFilter}
              onChange={(event) => {
                setJobTypeFilter(event.target.value);
                setJobPage(1);
              }}
            >
              <option value="all">全部类型</option>
              {Object.entries(jobOpLabel).map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
          </label>
          <label>
            作业状态
            <select
              value={jobStatusFilter}
              onChange={(event) => {
                setJobStatusFilter(event.target.value);
                setJobPage(1);
              }}
            >
              <option value="all">全部状态</option>
              {Object.entries(jobStatusLabel).map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
          </label>
          <label>
            发起日期
            <input
              type="date"
              value={jobDateFilter}
              onChange={(event) => {
                setJobDateFilter(event.target.value);
                setJobPage(1);
              }}
            />
          </label>
          {(jobTypeFilter !== "all" || jobStatusFilter !== "all" || jobDateFilter) && (
            <button
              className="btn-small"
              onClick={() => {
                setJobTypeFilter("all");
                setJobStatusFilter("all");
                setJobDateFilter("");
                setJobPage(1);
              }}
            >
              清除筛选
            </button>
          )}
        </div>
      </div>
      {historyState === "error" && (
        <p role="alert" className="is-error">
          作业记录暂时无法加载。{jobHistory.items.length > 0 && "以下为上次查询结果。"}
          <button className="btn-small" onClick={retryHistory}>
            重试加载作业
          </button>
        </p>
      )}
      <DataTable
        ariaLabel="最近作业记录"
        rows={jobHistory.items}
        rowKey={(job) => job.job_id}
        loading={historyState === "loading"}
        loadingText="正在读取作业状态…"
        emptyText={
          historyState === "error"
            ? "暂无可显示的作业记录"
            : jobDateFilter || jobTypeFilter !== "all" || jobStatusFilter !== "all"
              ? "当前筛选下没有作业，请调整筛选条件。"
              : "当前没有索引维护作业。"
        }
        tableClassName="product-data-table ingest-job-table"
        columns={[
          {
            key: "operation",
            header: "操作类型",
            render: (job) => <strong>{safeJobOperation(job.operation_type)}</strong>,
          },
          {
            key: "requested",
            header: "发起时间",
            render: (job) => (
              <time>{job.requested_at ? formatBeijingTime(job.requested_at) : "未记录"}</time>
            ),
          },
          {
            key: "status",
            header: "状态",
            render: (job) => (
              <span className={`ao84-status is-${jobTone(job.status)}`}>
                {safeJobStatus(job.status)}
              </span>
            ),
          },
          {
            key: "result",
            header: "处理结果",
            render: (job) => (
              <span className="ingest-job-result">
                共 {job.total_count} · 成功 {job.success_count} · 失败 {job.failed_count} · 跳过{" "}
                {job.skipped_count}
                {(job.pending_count ?? 0) > 0 && <small>提交时待索引 {job.pending_count}</small>}
              </span>
            ),
          },
          {
            key: "action",
            header: "操作",
            render: (job) => (
              <button type="button" className="btn-small" onClick={() => setSelectedJob(job)}>
                查看详情
              </button>
            ),
          },
        ]}
      />
      {historyState === "ready" && (
        <PagePagination
          className="ingest-record-pagination"
          ariaLabel="作业记录分页"
          page={currentJobPage}
          totalPages={jobPageCount}
          onPageChange={setJobPage}
          summary={`匹配 ${jobHistory.total} 条 · 第 ${currentJobPage} / ${jobPageCount} 页`}
        />
      )}
    </section>
  );
}
