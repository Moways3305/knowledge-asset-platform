import { useEffect, useState } from "react";
import { fetchAdminIngest } from "../../../api/ingest";
import PagePagination from "../../../components/PagePagination";
import { LogWindowSelect } from "../../../components/operations/LogWindowSelect";
import type { LogWindow } from "../../../types/ops";
import type { AdminIngestItemDTO, AdminIngestListResponseDTO } from "../../../types/ingest";
import { formatBeijingTime } from "../../../utils/time";
import { ingestFailureLabel } from "./model";

function FailureRows({ items }: { items: AdminIngestItemDTO[] }) {
  return (
    <div className="ao84-ingest-failures" aria-label="入库失败恢复建议">
      {items.length > 0 && <p>恢复建议：由创建人在上传队列中重试或移除失败项。</p>}
      {items.map((item) => {
        const updatedAt = item.updated_at ?? item.created_at;
        return (
          <div key={item.id}>
            <span>失败入库项 · 更新于 {updatedAt ? formatBeijingTime(updatedAt) : "未记录"}</span>
            <strong>{ingestFailureLabel(item.error_type)}</strong>
            <span>{item.error_message ?? "文件内容无法完成处理"}</span>
          </div>
        );
      })}
    </div>
  );
}

const PAGE_SIZE = 20;

function ArchivedFailures({ recent }: { recent: AdminIngestItemDTO[] }) {
  const [page, setPage] = useState(1);
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<AdminIngestListResponseDTO | null>(null);
  const [failed, setFailed] = useState(false);

  // The overview replaces recent on manual and automatic refresh. Keep the open archive in sync.
  useEffect(() => {
    const request = new AbortController();
    setFailed(false);
    fetchAdminIngest(
      { failureWindow: "archived", offset: (page - 1) * PAGE_SIZE, limit: PAGE_SIZE },
      request.signal,
    ).then(
      (response) => {
        if (request.signal.aborted) return;
        const lastPage = Math.max(1, Math.ceil(response.total / PAGE_SIZE));
        if (page > lastPage) {
          setResult(null);
          setPage(lastPage);
        } else setResult(response);
      },
      () => {
        if (!request.signal.aborted) {
          setResult(null);
          setFailed(true);
        }
      },
    );
    return () => request.abort();
  }, [page, attempt, recent]);

  if (failed)
    return (
      <p role="alert">
        归档记录暂时无法加载。{" "}
        <button className="btn-small" onClick={() => setAttempt(attempt + 1)}>
          重试
        </button>
      </p>
    );
  if (!result) return <p role="status">正在读取归档记录…</p>;
  if (!result.total) return <p>暂无已归档的失败入库项。</p>;
  return (
    <>
      <FailureRows items={result.items} />
      <PagePagination
        ariaLabel="失败入库归档分页"
        page={page}
        totalPages={Math.ceil(result.total / PAGE_SIZE)}
        onPageChange={(next) => {
          setResult(null);
          setPage(next);
        }}
        summary={`共 ${result.total} 项已归档`}
      />
    </>
  );
}

export function IngestFailureLog({ recent }: { recent: AdminIngestItemDTO[] }) {
  const [range, setRange] = useState<LogWindow>("recent");
  const [showAll, setShowAll] = useState(false);
  return (
    <section className="ingest-failure-log" aria-label="失败入库记录">
      <div className="secops-filters">
        <LogWindowSelect label="失败记录范围" value={range} onChange={setRange} />
      </div>
      {range === "archived" ? (
        <ArchivedFailures recent={recent} />
      ) : recent.length ? (
        <>
          <FailureRows items={showAll ? recent : recent.slice(0, 10)} />
          {recent.length > 10 && (
            <button className="btn-small" onClick={() => setShowAll(!showAll)}>
              {showAll ? "收起失败项" : `查看已加载的全部 ${recent.length} 项失败`}
            </button>
          )}
        </>
      ) : (
        <p>近 7 天没有失败入库项。</p>
      )}
    </section>
  );
}
