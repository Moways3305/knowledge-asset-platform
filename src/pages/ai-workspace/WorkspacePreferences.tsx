import { useEffect, useState, useRef } from "react";
import { Link } from "react-router-dom";
import { Brain, CalendarClock, ChevronRight } from "lucide-react";
import { createClientUuid } from "../../api/http";
import {
  createSchedule,
  deleteSchedule,
  listSchedules,
  readWorkspaceMemory,
  saveWorkspaceMemory,
  type WorkspaceOptions,
  type WorkspaceAction,
  type WorkspaceMemory,
  type WorkspaceSchedule,
} from "../../api/aiWorkspace";
import { AI_WORKSPACE_PATH } from "../../navigation/agentRoutes";
import { workspaceError } from "./useWorkspaceData";
import "./WorkspacePreferences.css";

type Options = { options?: WorkspaceOptions | null };

function Scope({
  value,
  onChange,
  options,
  disabled,
  empty,
}: { value: string; onChange: (key: string) => void; disabled: boolean; empty: string } & Options) {
  return (
    <label>
      适用范围
      <select disabled={disabled} value={value} onChange={(e) => onChange(e.target.value)}>
        <option value="">{empty}</option>
        {options?.contexts.map((c) => (
          <option value={c.key} key={c.key}>
            {c.label}
          </option>
        ))}
      </select>
    </label>
  );
}

function Memory({ options }: Options) {
  const [scope, setScope] = useState("");
  const [draft, setDraft] = useState<WorkspaceMemory>();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [reload, setReload] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setDraft(undefined);
    setMessage("");
    setError("");
    void readWorkspaceMemory(scope, controller.signal)
      .then((result) => {
        if (!controller.signal.aborted) setDraft(result);
      })
      .catch((cause) => {
        if (!controller.signal.aborted) setError(workspaceError(cause));
      });
    return () => controller.abort();
  }, [scope, reload]);
  async function save(clear = false) {
    if (!draft || busy) return;
    setBusy(true);
    setError("");
    setMessage("");
    try {
      setDraft(
        await saveWorkspaceMemory(
          clear ? { ...draft, notes: "", enabled: false, history: false } : draft,
        ),
      );
      setMessage(clear ? "已清空并关闭此范围的记忆。" : "已保存，后续模型请求将按新设置执行。");
    } catch (cause) {
      setError(workspaceError(cause));
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="aw-pref-fields">
      <Scope
        value={scope}
        options={options}
        empty="个人偏好 · 所有会话"
        onChange={setScope}
        disabled={busy}
      />
      <small>
        仅本人当前身份可用。保存的要求会随对话发送给所选模型。关闭后保留设置，清空不会删除历史会话。
      </small>
      {draft && draft.scope === scope && (
        <>
          <label className="aw-pref-check">
            <input
              type="checkbox"
              checked={draft.enabled}
              onChange={(e) => {
                setMessage("");
                setDraft({ ...draft, enabled: e.target.checked });
              }}
              disabled={busy}
            />
            启用{scope ? "当前知识库记忆" : "个人记忆"}
          </label>
          <label>
            {scope ? "当前知识库的工作要求" : "常用写作偏好"}
            <textarea
              rows={3}
              disabled={busy}
              value={draft.notes}
              maxLength={2000}
              placeholder="例如，报告先写结论，再列证据和行动建议"
              onChange={(e) => {
                setMessage("");
                setDraft({ ...draft, notes: e.target.value });
              }}
            />
          </label>
          <label className="aw-pref-check">
            <input
              type="checkbox"
              disabled={!draft.enabled || busy}
              checked={draft.enabled && draft.history}
              onChange={(e) => {
                setMessage("");
                setDraft({ ...draft, history: e.target.checked });
              }}
            />
            允许回顾{scope ? "该知识库" : "未选知识库时"}的历史任务
          </label>
          <small>同一智能体可按问题含义选择近期任务，读取当前仍有权查看的结果。</small>
          <div className="aw-pref-actions">
            <button className="aw-primary" disabled={busy} onClick={() => void save()}>
              保存记忆
            </button>
            <button disabled={busy} className="aw-text-button" onClick={() => void save(true)}>
              清空并关闭
            </button>
          </div>
        </>
      )}
      {message && <small role="status">{message}</small>}
      {error && (
        <div role="alert">
          {error}{" "}
          <button className="aw-text-button" onClick={() => setReload((v) => v + 1)}>
            重新读取
          </button>
        </div>
      )}
    </div>
  );
}

function Schedules({ options }: Options) {
  const [scope, setScope] = useState("");
  const [model, setModel] = useState("");
  const [agent, setAgent] = useState("");
  const [content, setContent] = useState("");
  const [when, setWhen] = useState("");
  const [period, setPeriod] = useState(0);
  const [rows, setRows] = useState<WorkspaceSchedule[]>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const request = useRef({ signature: "", id: "" });
  const selected =
    model || options?.models.find((m) => m.is_default)?.model_ref || options?.models[0]?.model_ref;
  useEffect(() => {
    const controller = new AbortController();
    void listSchedules(controller.signal)
      .then((data) => {
        if (!controller.signal.aborted) setRows(data);
      })
      .catch((e) => {
        if (!controller.signal.aborted) setError(workspaceError(e));
      });
    return () => controller.abort();
  }, []);
  async function submit() {
    if (busy || !selected || !rows) return;
    const time = new Date(when);
    if (!(time.getTime() > Date.now())) {
      setError("请选择未来的执行时间。");
      return;
    }
    const body = {
      content: content.trim(),
      context_key: scope || null,
      agent_key: agent || null,
      model_ref: selected,
      next_at: time.toISOString(),
      interval_days: period,
    };
    const signature = JSON.stringify(body);
    if (request.current.signature !== signature)
      request.current = { id: createClientUuid(), signature };
    setBusy(true);
    setError("");
    try {
      const row = await createSchedule({ ...body, request_id: request.current.id });
      setRows([row, ...rows.filter((r) => r.id !== row.id)]);
      setContent("");
      setWhen("");
      request.current = { id: "", signature: "" };
    } catch (e) {
      setError(workspaceError(e));
    } finally {
      setBusy(false);
    }
  }
  async function remove(id: string) {
    setBusy(true);
    setError("");
    try {
      await deleteSchedule(id);
      setRows(rows?.filter((r) => r.id !== id));
    } catch (e) {
      setError(workspaceError(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="aw-pref-fields">
      <small>
        到时按当前权限新建会话，仅做调查和私有文档整理。按本机时间设置，执行可能产生模型费用。删除计划不影响已生成的会话。
      </small>
      {rows?.map((row) => (
        <div className="aw-schedule" key={row.id}>
          <span>
            {row.instruction}
            <small>
              {row.next_at
                ? new Date(row.next_at).toLocaleString()
                : row.last_status === "paused"
                  ? "已暂停，请检查当前权限或模型"
                  : "已提交"}{" "}
              · {row.interval_days === 7 ? "每周" : row.interval_days === 1 ? "每天" : "单次"}
            </small>
            {row.last_session_id && (
              <Link to={AI_WORKSPACE_PATH + "?session=" + encodeURIComponent(row.last_session_id)}>
                查看最近一次会话
              </Link>
            )}
          </span>
          <button className="aw-text-button" disabled={busy} onClick={() => void remove(row.id)}>
            删除计划
          </button>
        </div>
      ))}
      <label>
        定时任务内容
        <textarea
          rows={2}
          placeholder="例如，每周整理项目进展和需要跟进的问题"
          maxLength={32000}
          value={content}
          disabled={busy}
          onChange={(e) => setContent(e.target.value)}
        />
      </label>
      <div className="aw-pref-pair">
        <Scope
          value={scope}
          options={options}
          empty="不使用知识库"
          onChange={setScope}
          disabled={busy}
        />
        <label>
          对话模型
          <select value={selected ?? ""} disabled={busy} onChange={(e) => setModel(e.target.value)}>
            {options?.models.map((m) => (
              <option key={m.model_ref} value={m.model_ref}>
                {m.display_name}
              </option>
            ))}
          </select>
        </label>
      </div>
      <label>
        执行助手
        <select value={agent} disabled={busy} onChange={(e) => setAgent(e.target.value)}>
          <option value="">博维 AI</option>
          {options?.agents?.map((a) => (
            <option key={a.key} value={a.key}>
              {a.label}
            </option>
          ))}
        </select>
      </label>
      {agent && !scope && <small>知识维护任务需要选择知识库。</small>}
      <div className="aw-pref-pair">
        <label>
          首次执行
          <input
            type="datetime-local"
            value={when}
            disabled={busy}
            onChange={(e) => setWhen(e.target.value)}
          />
        </label>
        <label>
          重复频率
          <select
            value={period}
            disabled={busy}
            onChange={(e) => setPeriod(Number(e.target.value))}
          >
            <option value={0}>仅一次</option>
            <option value={1}>每天</option>
            <option value={7}>每周</option>
          </select>
        </label>
      </div>
      <button
        className="aw-primary"
        disabled={
          busy || !rows || !selected || !content.trim() || !when || Boolean(agent && !scope)
        }
        onClick={() => void submit()}
      >
        添加定时任务
      </button>
      {error && <small role="alert">{error}</small>}
    </div>
  );
}

export function WorkspacePreferences({ options }: Options) {
  const [memory, setMemory] = useState(false);
  const [schedules, setSchedules] = useState(false);
  return (
    <>
      <details className="aw-pref" onToggle={(e) => setMemory(e.currentTarget.open)}>
        <summary>
          <Brain size={16} />
          记忆管理
          <ChevronRight size={16} />
        </summary>
        {memory && <Memory options={options} />}
      </details>
      <details className="aw-pref" onToggle={(e) => setSchedules(e.currentTarget.open)}>
        <summary>
          <CalendarClock size={16} />
          定时任务
          <ChevronRight size={16} />
        </summary>
        {schedules && <Schedules options={options} />}
      </details>
    </>
  );
}

const statuses: Record<string, string> = {
  pending: "待开始",
  in_progress: "进行中",
  completed: "已完成",
  blocked: "受阻",
};
export function TaskProgress({ actions }: { actions: WorkspaceAction[] }) {
  const steps = [...actions]
    .reverse()
    .find((a) => a.tool === "update_plan" && Array.isArray(a.observation.steps))?.observation.steps;
  if (!Array.isArray(steps)) return null;
  return (
    <ol aria-label="任务计划" className="aw-task-plan">
      {steps.map((step, i) => (
        <li key={i}>
          <span>
            {i + 1}. {String(step.title)}
          </span>
          <small>{statuses[String(step.status)] ?? "待核对"}</small>
        </li>
      ))}
    </ol>
  );
}
