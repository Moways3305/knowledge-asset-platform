import { KnowledgeInsightsButton } from "../components/operations/ReadTools";
import { useEffect, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { ApiError } from "../api/http";
import { fetchMaintenance, type MaintenancePage } from "../api/knowledgeTrust";
import { formatBeijingTime } from "../utils/time";
import { PageHeader, FilterBar, ProductPage } from "../components/ProductLayout";
import ListWorkspace from "../components/ListWorkspace";
import KnowledgeModuleFrame from "../components/KnowledgeModuleFrame";
import DataTable from "../components/DataTable";
import FormField from "../components/FormField";
import PagePagination from "../components/PagePagination";
import "./KnowledgeMaintenancePage.css";

export default function KnowledgeMaintenancePage() {
  const [params, setParams] = useSearchParams();
  const requestedPage = Number(params.get("page"));
  const page = Number.isSafeInteger(requestedPage) && requestedPage > 0 ? requestedPage : 1;
  const rawKind = params.get("kind") ?? "";
  const rawScope = params.get("scope") ?? "";
  const kind = ["verify", "corrections", "agent", "review"].includes(rawKind) ? rawKind : "";
  const scope = ["personal", "project", "company"].includes(rawScope) ? rawScope : "";
  const updateFilter = (name: string, value: string) => {
    const next = new URLSearchParams(params);
    if (name !== "page") next.delete("page");
    if (value) next.set(name, value);
    else next.delete(name);
    setParams(next, { replace: true });
  };
  const setPage = (value: number) => updateFilter("page", String(value));
  const [retry, setRetry] = useState(0);
  const [data, setData] = useState<MaintenancePage | null>(null);
  const [error, setError] = useState("");
  const taskKind = (item: MaintenancePage["items"][number]) =>
    item.awaiting_my_verification
      ? "verify"
      : item.needs_correction
        ? "corrections"
        : item.agent_issue_count
          ? "agent"
          : "review";
  const labels: Record<string, string> = {
    verify: "验证处理结果",
    corrections: "处理纠错",
    review: "按计划复核或更新",
    agent: "查看巡检问题",
  };
  const items = data?.items ?? [];
  useEffect(() => {
    let current = true;
    setData(null);
    setError("");
    void fetchMaintenance(page, kind, scope)
      .then((result) => {
        if (!current) return;
        const last = Math.max(1, Math.ceil(result.total / result.page_size));
        if (page > last) {
          setParams(
            (previous) => {
              const next = new URLSearchParams(previous);
              next.set("page", String(last));
              return next;
            },
            { replace: true },
          );
        } else setData(result);
      })
      .catch((e: unknown) => {
        if (current) setError(e instanceof ApiError ? e.message : "维护待办加载失败，请重试。");
      });
    return () => {
      current = false;
    };
  }, [page, kind, scope, retry, setParams]);
  return (
    <KnowledgeModuleFrame>
      <ProductPage className="knowledge-maintenance-page">
        <PageHeader
          title="知识维护"
          actions={<KnowledgeInsightsButton />}
          description="汇总到期复核、资料反馈和智能体发现的待处理问题。"
        />
        <ListWorkspace className="maintenance-workspace" label="维护待办">
          <FilterBar ariaLabel="维护待办筛选" actions={data && <span>共 {data.total} 项待办</span>}>
            <FormField label="待办类型">
              <select value={kind} onChange={(event) => updateFilter("kind", event.target.value)}>
                <option value="">全部类型</option>
                {Object.entries(labels).map(([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </select>
            </FormField>
            <FormField label="资料范围">
              <select value={scope} onChange={(event) => updateFilter("scope", event.target.value)}>
                <option value="">全部范围</option>
                <option value="personal">个人</option>
                <option value="project">项目</option>
                <option value="company">公司</option>
              </select>
            </FormField>
          </FilterBar>
          {error && (
            <p role="alert">
              {error}{" "}
              <button type="button" onClick={() => setRetry((n) => n + 1)}>
                重试
              </button>
            </p>
          )}
          {!data && !error && <p role="status">正在加载维护待办…</p>}
          {data && (
            <>
              <p className="list-workspace-note">到期不会自动归档，旧版需人工确认处理。</p>
              <DataTable
                ariaLabel="知识维护待办"
                rows={items}
                rowKey={(item) => item.asset_id}
                columns={[
                  { key: "title", header: "资料", render: (item) => item.title },
                  {
                    key: "scope",
                    header: "范围",
                    render: (item) =>
                      ({ personal: "个人", project: "项目", company: "公司" })[item.scope] ??
                      item.scope,
                  },
                  {
                    key: "due",
                    header: "复核日期",
                    render: (item) =>
                      item.review_due_at ? formatBeijingTime(item.review_due_at) : "不定期复核",
                  },
                  { key: "task", header: "待办", render: (item) => labels[taskKind(item)] },
                  {
                    key: "action",
                    header: "操作",
                    className: "maintenance-actions",
                    headerClassName: "maintenance-actions",
                    render: (item) => (
                      <Link
                        className="list-row-action"
                        to={
                          taskKind(item) === "agent"
                            ? `/agents/knowledge-maintenance?library=${encodeURIComponent(item.library_key ?? "company")}&asset_id=${encodeURIComponent(item.asset_id)}`
                            : `/knowledge/${encodeURIComponent(item.asset_id)}?maintenance=${taskKind(item)}`
                        }
                        state={{
                          backTo: `/knowledge-maintenance${params.size ? `?${params}` : ""}`,
                          backLabel: "返回知识维护",
                          source: "task",
                        }}
                      >
                        {labels[taskKind(item)]}
                      </Link>
                    ),
                  },
                ]}
                emptyText={
                  kind || scope
                    ? "没有符合筛选条件的待办。"
                    : "暂无待办。到期复核、收到反馈或巡检发现问题时会出现在这里。"
                }
              />
              <PagePagination
                ariaLabel="维护待办分页"
                page={page}
                totalPages={Math.max(1, Math.ceil(data.total / data.page_size))}
                onPageChange={setPage}
                summary={`第 ${page} 页，本页显示 ${items.length} 项`}
              />
            </>
          )}
        </ListWorkspace>
      </ProductPage>
    </KnowledgeModuleFrame>
  );
}
