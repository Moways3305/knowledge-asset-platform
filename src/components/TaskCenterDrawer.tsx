import { fetchTaskPage } from "../api/workbench";
import { useEffect, useMemo, useState, useRef } from "react";
import { Link } from "react-router-dom";
import { ArrowRight, Clock3 } from "lucide-react";
import { useAuth } from "../auth/AuthContext";
import { can, type Capabilities } from "../auth/permissions";
import { taskTarget } from "../workbench/taskTargets";
import DetailDrawer from "./DetailDrawer";
import { taskPriorityLabel, taskStatusLabel, taskTypeLabel } from "./taskCenterLabels";
import type { WorkbenchTaskItemDTO } from "../types/workbench";
import { formatBeijingTime } from "../utils/time";
import "./TaskCenterDrawer.css";

export type TaskCenterGroup = "my_tasks" | "running_jobs" | "attention_items" | "recent_completed";

const GROUP_LABEL: Record<TaskCenterGroup, string> = {
  my_tasks: "我的任务",
  running_jobs: "进行中的作业",
  attention_items: "需要关注",
  recent_completed: "最近完成",
};
const ROUTES: Record<string, (capabilities: Capabilities) => boolean> = {
  maintenance_agent: can.viewKnowledge,
  reviews: can.viewReview,
  upload: can.viewUpload,
  original_access: can.viewOriginalAccess,
  admin_ingest: can.viewIngestAdmin,
  models: can.viewModels,
  knowledge: can.viewKnowledge,
};

function waitLabel(minutes: number | null): string | null {
  if (minutes === null) return null;
  if (minutes < 60) return `等待 ${Math.max(1, minutes)} 分钟`;
  if (minutes < 24 * 60) return `等待 ${Math.floor(minutes / 60)} 小时`;
  return `等待 ${Math.floor(minutes / (24 * 60))} 天`;
}

export default function TaskCenterDrawer({
  open,
  initialGroup = "my_tasks",
  initialTaskRef = null,
  groups,
  totals,
  onClose,
}: {
  open: boolean;
  initialGroup?: TaskCenterGroup;
  initialTaskRef?: string | null;
  totals?: Record<string, number>;
  groups: Record<TaskCenterGroup, WorkbenchTaskItemDTO[]>;
  onClose: () => void;
}) {
  const { capabilities } = useAuth();
  const [group, setGroup] = useState<TaskCenterGroup>(initialGroup);
  const [selectedRef, setSelectedRef] = useState<string | null>(null);
  const [extra, setExtra] = useState<WorkbenchTaskItemDTO[]>([]);
  const [busy, setBusy] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const [pageTotal, setPageTotal] = useState<number>();
  const request = useRef<AbortController | null>(null);
  const first = groups[group];
  const items = useMemo(
    () => Array.from(new Map([...first, ...extra].map((item) => [item.task_ref, item])).values()),
    [first, extra],
  );
  const offset = first.length + extra.length;
  const total = pageTotal ?? totals?.[group] ?? first.length;
  useEffect(() => {
    setExtra([]);
    setPageTotal(undefined);
    setLoadError(false);
    setBusy(false);
    return () => request.current?.abort();
  }, [group, open, first]);
  async function more() {
    if (busy) return;
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setLoadError(false);
    try {
      const next = await fetchTaskPage(offset, controller.signal);
      if (controller.signal.aborted) return;
      setExtra((old) => [...old, ...next[group]]);
      setPageTotal(next[group].length ? next.group_totals?.[group] : offset);
    } catch {
      if (!controller.signal.aborted) setLoadError(true);
    } finally {
      if (!controller.signal.aborted) setBusy(false);
    }
  }
  const selected = useMemo(
    () => items.find((item) => item.task_ref === selectedRef) ?? items[0] ?? null,
    [items, selectedRef],
  );
  const route =
    selected?.route_key && ROUTES[selected.route_key]?.(capabilities)
      ? taskTarget({
          routeKey: selected.route_key,
          resourceId: selected.resource_id,
          status: selected.status,
          originalAccessBox:
            selected.next_action_key === "decide_original_access" ? "inbox" : "mine",
        })
      : null;

  useEffect(() => {
    if (!open) return;
    setGroup(initialGroup);
    setSelectedRef(initialTaskRef);
  }, [initialGroup, initialTaskRef, open]);

  return (
    <DetailDrawer
      open={open}
      title="任务中心"
      className="task-center-drawer"
      description="查看待办和处理进度，选择任务后继续办理。"
      onClose={onClose}
      footer={
        selected && route ? (
          <Link className="tc90-primary-action" to={route} onClick={onClose}>
            {selected.next_action_label}
            <ArrowRight size={16} aria-hidden="true" />
          </Link>
        ) : undefined
      }
    >
      <div className="tc90-drawer-tabs" role="tablist" aria-label="任务分组">
        {(Object.keys(GROUP_LABEL) as TaskCenterGroup[]).map((key) => (
          <button
            key={key}
            type="button"
            role="tab"
            aria-selected={group === key}
            className={group === key ? "is-active" : ""}
            onClick={() => {
              setGroup(key);
              setSelectedRef(null);
            }}
          >
            {GROUP_LABEL[key]}
            <span>{key === group ? total : (totals?.[key] ?? groups[key].length)}</span>
          </button>
        ))}
      </div>
      {items.length === 0 ? (
        <div className="tc90-empty">此分组当前没有任务。</div>
      ) : (
        <div className="tc90-drawer-layout">
          <div className="tc90-drawer-list" aria-label={`${GROUP_LABEL[group]}列表`}>
            {items.map((item) => (
              <button
                key={item.task_ref}
                type="button"
                aria-pressed={selected?.task_ref === item.task_ref}
                className={selected?.task_ref === item.task_ref ? "is-selected" : ""}
                onClick={() => setSelectedRef(item.task_ref)}
              >
                <span className={`tc90-status-dot is-${item.status}`} aria-hidden="true" />
                <span>
                  <strong>{item.object_name}</strong>
                  <small>{item.project_name || item.responsibility}</small>
                </span>
                <em>{taskStatusLabel(item.status)}</em>
              </button>
            ))}
            {offset < total && (
              <button type="button" disabled={busy} onClick={() => void more()}>
                {busy
                  ? "加载中…"
                  : loadError
                    ? "加载失败，重试"
                    : `加载更多（${items.length}/${total}）`}
              </button>
            )}
          </div>
          {selected && (
            <article className="tc90-detail" aria-label="当前任务详情">
              <div className="tc90-detail-heading">
                <span className={`tc90-priority is-${selected.priority}`}>
                  {taskPriorityLabel(selected.priority)}
                </span>
                <span className={`tc90-status is-${selected.status}`}>
                  {taskStatusLabel(selected.status)}
                </span>
              </div>
              <h3>{selected.object_name}</h3>
              <dl>
                <div>
                  <dt>任务类型</dt>
                  <dd>{taskTypeLabel(selected.task_type)}</dd>
                </div>
                <div>
                  <dt>所属项目</dt>
                  <dd>{selected.project_name || "不适用"}</dd>
                </div>
                <div>
                  <dt>负责人</dt>
                  <dd>{selected.assignee}</dd>
                </div>
                <div>
                  <dt>责任关系</dt>
                  <dd>{selected.responsibility}</dd>
                </div>
                <div>
                  <dt>创建时间</dt>
                  <dd>{formatBeijingTime(selected.created_at)}</dd>
                </div>
                <div>
                  <dt>最近更新</dt>
                  <dd>{formatBeijingTime(selected.updated_at)}</dd>
                </div>
              </dl>
              {group !== "recent_completed" && waitLabel(selected.waiting_minutes) && (
                <p className="tc90-wait">
                  <Clock3 size={15} />
                  {waitLabel(selected.waiting_minutes)}
                </p>
              )}
              {selected.progress_total !== null && (
                <div className="tc90-progress">
                  <span>总计 {selected.progress_total}</span>
                  <span>成功 {selected.progress_success ?? 0}</span>
                  <span>失败 {selected.progress_failed ?? 0}</span>
                </div>
              )}
              {selected.result_summary && <p className="tc90-result">{selected.result_summary}</p>}
              <div className="tc90-next">
                <span>下一步</span>
                <strong>{selected.next_action_label}</strong>
              </div>
            </article>
          )}
        </div>
      )}
    </DetailDrawer>
  );
}
