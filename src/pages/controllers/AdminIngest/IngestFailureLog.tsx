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

function FailurePages({
  recent,
  recentTotal,
  range,
}: {
  recent: AdminIngestItemDTO[];
  recentTotal: number;
  range: LogWindow;
}) {
  const archived = range === "archived";
  const pageSize = archived ? PAGE_SIZE : 10;
  const [page, setPage] = useState(1);
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<AdminIngestListResponseDTO | null>(null);
  const [failed, setFailed] = useState(false);

  // The overview supplies the first recent page. Revalidate any other open page on refresh.
  useEffect(() => {
    if (!archived && page === 1) return;
    const request = new AbortController();
    setFailed(false);
    fetchAdminIngest(
      {
        failureWindow: range,
        ...(!archived ? { failuresOnly: true } : {}),
        offset: (page - 1) * pageSize,
        limit: pageSize,
      },
      request.signal,
    ).then(
      (response) => {
        if (request.signal.aborted) return;
        const lastPage = Math.max(1, Math.ceil(response.total / pageSize));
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
  }, [page, attempt, recent, range, archived, pageSize]);

  if (failed)
    return (
      <p role="alert">
        失败记录暂时无法加载。{" "}
        <button className="btn-small" onClick={() => setAttempt(attempt + 1)}>
          重试
        </button>
      </p>
    );
  const current = !archived && page === 1 ? { items: recent, total: recentTotal } : result;
  if (!current) return <p role="status">正在读取失败记录…</p>;
  if (!current.total)
    return <p>{archived ? "暂无已归档的失败入库项。" : "近 7 天没有失败入库项。"}</p>;
  return (
    <>
      <FailureRows items={current.items} />
      {current.total > pageSize && (
        <PagePagination
          ariaLabel={archived ? "失败入库归档分页" : "近期入库失败分页"}
          page={page}
          totalPages={Math.ceil(current.total / pageSize)}
          onPageChange={(next) => {
            setResult(null);
            setPage(next);
          }}
          summary={`共 ${current.total} 项${archived ? "已归档" : "近期失败"}`}
        />
      )}
    </>
  );
}

export function IngestFailureLog({
  recent,
  recentTotal,
}: {
  recent: AdminIngestItemDTO[];
  recentTotal: number;
}) {
  const [range, setRange] = useState<LogWindow>("recent");

  return (
    <section className="ingest-failure-log" aria-label="失败入库记录">
      <div className="secops-filters">
        <LogWindowSelect label="失败记录范围" value={range} onChange={setRange} />
      </div>
      <FailurePages key={range} recent={recent} recentTotal={recentTotal} range={range} />
    </section>
  );
}
