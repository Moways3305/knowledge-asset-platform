import { useEffect, useState } from "react";
import { fetchAudit, fetchIndexingJobPage } from "../api/admin";
import { safeJobOperation, safeJobStatus } from "../pages/controllers/AdminIngest/model";
import { formatBeijingTime } from "../utils/time";
import { ArrowRight } from "lucide-react";
import { Link } from "react-router-dom";
import type { WorkbenchOperationsSectionDTO } from "../types/workbench";

export default function AdminWorkbenchLinks({
  operations,
}: {
  operations?: WorkbenchOperationsSectionDTO;
}) {
  const [exceptions, setExceptions] = useState("正在读取");
  const [lastJob, setLastJob] = useState("正在读取");
  useEffect(() => {
    let current = true;
    void fetchAudit({
      logType: "exception",
      recordWindow: "recent",
      isProcessed: false,
      pageSize: 1,
    }).then(
      (result) => {
        if (current) setExceptions(`近 7 天 · ${result.total} 条未处理`);
      },
      () => {
        if (current) setExceptions("异常数量暂时无法读取");
      },
    );
    void fetchIndexingJobPage(1, "all", "all", "", 1).then(
      (result) => {
        if (!current) return;
        const job = result.items[0];
        setLastJob(
          job
            ? `${safeJobOperation(job.operation_type)} · ${safeJobStatus(job.status)} · ${formatBeijingTime(job.requested_at)}`
            : "暂无作业记录",
        );
      },
      () => {
        if (current) setLastJob("最近作业暂时无法读取");
      },
    );
    return () => {
      current = false;
    };
  }, [operations]);
  return (
    <section className="workbench-projects" aria-label="运维入口">
      <div className="workbench-context-heading">
        <h2>运维入口</h2>
      </div>
      <div className="workbench-project-list">
        <Link to="/admin/audit">
          <span>
            <strong>待处理异常</strong>
            <small>{exceptions}</small>
          </span>
          <ArrowRight size={15} aria-hidden="true" />
        </Link>
        <Link to="/admin/ingest">
          <span>
            <strong>入库恢复</strong>
            {operations?.status === "available" && operations.data && (
              <small>
                索引失败 {operations.data.indexing.index_failed} · 解析失败{" "}
                {operations.data.indexing.parse_failed}
              </small>
            )}
          </span>
          <ArrowRight size={15} aria-hidden="true" />
        </Link>
        <Link to="/admin/ingest?view=jobs">
          <span>
            <strong>作业记录</strong>
            <small>{lastJob}</small>
          </span>
          <ArrowRight size={15} aria-hidden="true" />
        </Link>
      </div>
    </section>
  );
}
