import { AgentRegistrationButton } from "../components/operations/AgentRegistration";
import WorkspaceOutline from "../components/WorkspaceOutline";
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  Bot,
  BriefcaseBusiness,
  CircleCheck,
  CircleOff,
  Hash,
  Layers3,
  LockKeyhole,
  RefreshCw,
  Search,
  ShieldCheck,
  SlidersHorizontal,
  ToggleLeft,
} from "lucide-react";
import {
  fetchAgentRegistry,
  fetchPermissionRules,
  setAgentRegistryEnabled,
  updatePermissionRule,
} from "../api/admin";
import { fetchAuthMe } from "../api/auth";
import { ApiError } from "../api/http";
import { PageHeader, PageSection, PageToolbar, ProductPage } from "../components/ProductLayout";
import type { AgentRegistryRuleDTO, PermissionRuleDTO } from "../types/permission";
import { formatBeijingTime } from "../utils/time";

const ruleTypeLabel: Record<string, string> = {
  numeric: "数值规则",
  toggle: "开关规则",
  fixed_path: "固定规则",
};
const groupLabel: Record<string, string> = {
  personal_flow: "个人知识流转",
  project_upgrade: "项目知识升格",
  access_request: "访问申请",
  asset_lifecycle: "资产生命周期",
};
const capabilityLabel: Record<string, string> = {
  qa: "知识问答",
  search: "知识检索",
  semantic_search: "语义检索",
  answer: "知识问答",
  original_access: "原文访问",
  knowledge_write: "知识写入",
};
const scopeLabel: Record<string, string> = {
  project: "项目范围",
  company: "公司范围",
  personal: "个人范围",
  "project:": "项目范围",
};

function valueText(rule: PermissionRuleDTO) {
  const value =
    rule.rule_type === "numeric"
      ? `${rule.value_number ?? 0}${rule.unit ? ` ${rule.unit}` : ""}`
      : rule.rule_type === "toggle"
        ? rule.value_bool
          ? "已启用"
          : "已停用"
        : rule.value_text || "由系统固定";
  return rule.effective_mode === "reference" ? `历史参考值：${value}` : value;
}

export default function AdminPermissionsPage() {
  const [rules, setRules] = useState<PermissionRuleDTO[]>([]);
  const [agents, setAgents] = useState<AgentRegistryRuleDTO[]>([]);
  const [canEditRules, setCanEditRules] = useState(false);
  const [isAdmin, setIsAdmin] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [agentError, setAgentError] = useState<string | null>(null);
  const [modeFilter, setModeFilter] = useState("");
  const [groupFilter, setGroupFilter] = useState("");
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editValue, setEditValue] = useState(0);
  const [savingId, setSavingId] = useState<string | null>(null);
  const [rowErrors, setRowErrors] = useState<Record<string, string>>({});

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    setAgentError(null);
    let admin = false;
    try {
      const me = await fetchAuthMe();
      setCanEditRules(
        me.activeCompanyRole === "boss" || me.activeCompanyRole === "consulting_director",
      );
      admin = me.activeCompanyRole === "admin";
      setIsAdmin(admin);
    } catch {
      setCanEditRules(false);
      setIsAdmin(false);
    }
    try {
      const response = await fetchPermissionRules();
      setRules(response.items);
    } catch (reason) {
      setRules([]);
      setError(
        reason instanceof ApiError && reason.status === 403
          ? "当前身份没有权限规则查看权限。"
          : "权限规则暂时无法加载，请稍后重试。",
      );
    }
    if (!admin) {
      setAgents([]);
      setLoading(false);
      return;
    }
    try {
      setAgents((await fetchAgentRegistry()).items);
    } catch (reason) {
      setAgents([]);
      setAgentError(
        reason instanceof ApiError && reason.status === 403
          ? "当前身份不能查看外部助手白名单。"
          : "外部助手白名单暂时无法加载。",
      );
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => void load(), [load]);

  const visibleRules = useMemo(
    () =>
      rules
        .filter((rule) => !groupFilter || rule.rule_group === groupFilter)
        .filter((rule) => !modeFilter || (rule.effective_mode ?? "configurable") === modeFilter)
        .sort((left, right) => {
          const priority = (mode?: string | null) =>
            mode === "reference" ? 2 : mode === "fixed" ? 1 : 0;
          return priority(left.effective_mode) - priority(right.effective_mode);
        }),
    [groupFilter, modeFilter, rules],
  );
  const groups = useMemo(() => Array.from(new Set(rules.map((rule) => rule.rule_group))), [rules]);

  // 不合并权限范围相同但绑定用户或凭证不同的注册，仅消除同一记录的重复返回。
  const { dedupedAgents, hasDuplicates } = useMemo(() => {
    const groups = new Map<string, AgentRegistryRuleDTO>();
    let duplicates = 0;
    for (const agent of agents) {
      const key = agent.id;
      const existing = groups.get(key);
      if (!existing) {
        groups.set(key, agent);
        continue;
      }
      duplicates += 1;
      // enabled 优先；同为 enabled/disabled 时保留先出现的（更早登记）。
      if (!existing.enabled && agent.enabled) {
        groups.set(key, agent);
      }
    }
    return {
      dedupedAgents: Array.from(groups.values()),
      hasDuplicates: duplicates > 0,
    };
  }, [agents]);

  const saveRule = useCallback(
    async (rule: PermissionRuleDTO, patch: { value_number?: number; value_bool?: boolean }) => {
      if (
        savingId ||
        !rule.editable ||
        (rule.effective_mode && rule.effective_mode !== "configurable")
      )
        return;
      setSavingId(rule.rule_id);
      setRowErrors((current) => ({ ...current, [rule.rule_id]: "" }));
      try {
        const updated = await updatePermissionRule(rule.rule_id, patch);
        setRules((current) =>
          current.map((item) => (item.rule_id === rule.rule_id ? updated : item)),
        );
        setEditingId(null);
      } catch (reason) {
        setRowErrors((current) => ({
          ...current,
          [rule.rule_id]:
            reason instanceof ApiError && reason.status === 403
              ? "当前身份不能修改该规则。"
              : "规则保存失败，请重试。",
        }));
      } finally {
        setSavingId(null);
      }
    },
    [savingId],
  );

  const toggleAgent = useCallback(
    async (agent: AgentRegistryRuleDTO) => {
      if (savingId) return;
      setSavingId(agent.id);
      setRowErrors((current) => ({ ...current, [agent.id]: "" }));
      try {
        const updated = await setAgentRegistryEnabled(agent.id, !agent.enabled);
        setAgents((current) => current.map((item) => (item.id === agent.id ? updated : item)));
      } catch (reason) {
        setRowErrors((current) => ({
          ...current,
          [agent.id]:
            reason instanceof ApiError && reason.status === 403
              ? "当前身份不能修改白名单。"
              : "白名单状态保存失败，请重试。",
        }));
      } finally {
        setSavingId(null);
      }
    },
    [savingId],
  );

  return (
    <ProductPage className="gp-page permissions89-page admin-control-page">
      <PageHeader title="权限规则" description="查看业务权限边界，修改当前身份获准管理的规则。" />
      <WorkspaceOutline
        items={[
          { id: "permission-rules", label: "业务权限规则" },
          ...(isAdmin ? [{ id: "permission-reference", label: "外部助手白名单" }] : []),
        ]}
      >
        <div className="gp-governance-console">
          <main className="gp-main-workspace">
            {!loading && !error && (
              <div className={`gp-access-note ${canEditRules ? "is-edit" : "is-readonly"}`}>
                {canEditRules
                  ? "当前身份可修改已接入运行的业务权限规则；系统固定项与历史参考值只读。"
                  : "当前身份为只读模式，规则修改需总经理或咨询总监权限。"}
              </div>
            )}
            {error && (
              <div className="gp-banner is-error" role="alert">
                {error}
              </div>
            )}
            <PageSection
              id="permission-rules"
              tabIndex={-1}
              title={
                <span className="gp-section-title">
                  <ShieldCheck size={17} />
                  权限规则列表
                </span>
              }
              className="gp-panel gp-primary-panel"
            >
              <PageToolbar
                className="gp-toolbar"
                start={
                  <>
                    <label className="gp-filter">
                      规则用途
                      <select
                        value={modeFilter}
                        disabled={Boolean(editingId || savingId)}
                        onChange={(event) => setModeFilter(event.target.value)}
                      >
                        <option value="">全部用途</option>
                        <option value="configurable">运行规则</option>
                        <option value="fixed">固定策略</option>
                        <option value="reference">历史参考</option>
                      </select>
                    </label>
                    <label className="gp-filter">
                      <SlidersHorizontal size={14} />
                      规则分组
                      <select
                        aria-label="规则分组"
                        disabled={Boolean(editingId) || Boolean(savingId)}
                        value={groupFilter}
                        onChange={(event) => setGroupFilter(event.target.value)}
                      >
                        <option value="">全部分组</option>
                        {groups.map((group) => (
                          <option value={group} key={group}>
                            {groupLabel[group] ?? "其他治理规则"}
                          </option>
                        ))}
                      </select>
                    </label>
                  </>
                }
                end={
                  <div className="gp-toolbar-actions">
                    <span>共 {visibleRules.length} 条</span>
                    <button
                      className="btn-small"
                      onClick={() => void load()}
                      disabled={loading || Boolean(savingId) || Boolean(editingId)}
                    >
                      <RefreshCw size={13} />
                      {loading ? "刷新中…" : "刷新"}
                    </button>
                  </div>
                }
              />
              <div className="gp-table-wrap">
                <table data-responsive-table className="gp-table">
                  <thead>
                    <tr>
                      <th>规则</th>
                      <th>分组</th>
                      <th>规则取值</th>

                      <th>操作</th>
                    </tr>
                  </thead>
                  <tbody>
                    {visibleRules.map((rule) => (
                      <tr key={rule.rule_id} className={!rule.enabled ? "is-actionable" : ""}>
                        <td data-label="规则">
                          <span className="gp-row-title-mark">
                            <span className="gp-row-icon">
                              {rule.rule_type === "numeric" ? (
                                <Hash size={14} />
                              ) : rule.rule_type === "toggle" ? (
                                <ToggleLeft size={14} />
                              ) : (
                                <LockKeyhole size={14} />
                              )}
                            </span>
                            <strong>{rule.display_name}</strong>
                          </span>
                          <span className="gp-subline">
                            {rule.effective_mode === "reference"
                              ? "仅供参考，不参与当前运行"
                              : rule.effective_mode === "fixed"
                                ? "系统固定策略"
                                : (ruleTypeLabel[rule.rule_type] ?? "治理规则")}
                          </span>
                          <details className="admin-row-details">
                            <summary>规则说明</summary>
                            <p>{rule.description ?? "该规则暂无补充说明"}</p>
                            {rule.updated_by_name && (
                              <small>
                                最近修改：{rule.updated_by_name} ·{" "}
                                {formatBeijingTime(rule.updated_at)}
                              </small>
                            )}
                          </details>
                        </td>
                        <td data-label="分组">
                          <span className="gp-field-mark">
                            <Layers3 size={13} />
                            {groupLabel[rule.rule_group] ?? "其他治理规则"}
                          </span>
                        </td>
                        <td data-label="规则取值">
                          {editingId === rule.rule_id && rule.rule_type === "numeric" ? (
                            <span className="gp-inline-edit">
                              <input
                                aria-label={`${rule.display_name}数值`}
                                type="number"
                                min={0}
                                disabled={Boolean(savingId)}
                                value={editValue}
                                onChange={(event) =>
                                  setEditValue(Math.max(0, Number(event.target.value)))
                                }
                              />
                              <span>{rule.unit ?? ""}</span>
                            </span>
                          ) : (
                            <span
                              className={`gp-status ${rule.rule_type === "toggle" && rule.value_bool ? "is-on" : ""}`}
                            >
                              <SlidersHorizontal size={12} />
                              {valueText(rule)}
                            </span>
                          )}
                          {rowErrors[rule.rule_id] && (
                            <span className="gp-row-error" role="alert">
                              {rowErrors[rule.rule_id]}
                            </span>
                          )}
                        </td>

                        <td data-label="操作">
                          <div className="gp-row-actions">
                            {rule.effective_mode === "reference" ? (
                              <span className="gp-muted">只读参考</span>
                            ) : !rule.editable || rule.effective_mode === "fixed" ? (
                              <span className="gp-muted">系统固定</span>
                            ) : !canEditRules ? (
                              <span className="gp-muted">只读</span>
                            ) : editingId === rule.rule_id ? (
                              <>
                                <button
                                  className="btn-small btn-small-primary"
                                  disabled={Boolean(savingId) || loading}
                                  onClick={() => void saveRule(rule, { value_number: editValue })}
                                >
                                  {savingId === rule.rule_id ? "保存中…" : "保存"}
                                </button>
                                <button
                                  className="btn-small"
                                  disabled={Boolean(savingId)}
                                  onClick={() => setEditingId(null)}
                                >
                                  取消
                                </button>
                              </>
                            ) : rule.rule_type === "toggle" ? (
                              <button
                                className="btn-small"
                                disabled={Boolean(savingId) || loading || Boolean(editingId)}
                                onClick={() =>
                                  void saveRule(rule, { value_bool: !rule.value_bool })
                                }
                              >
                                {savingId === rule.rule_id
                                  ? "保存中…"
                                  : rule.value_bool
                                    ? "停用"
                                    : "启用"}
                              </button>
                            ) : (
                              <button
                                className="btn-small"
                                disabled={Boolean(savingId) || loading || Boolean(editingId)}
                                onClick={() => {
                                  if (savingId || loading || editingId) return;
                                  setEditingId(rule.rule_id);
                                  setEditValue(rule.value_number ?? 0);
                                }}
                              >
                                编辑
                              </button>
                            )}
                          </div>
                        </td>
                      </tr>
                    ))}
                    {!loading && !error && visibleRules.length === 0 && (
                      <tr>
                        <td colSpan={4} className="gp-empty">
                          <div className="gp-empty-content">
                            <div className="gp-empty-visual" aria-hidden="true">
                              <ShieldCheck size={22} />
                              <span />
                            </div>
                            <strong>暂无符合条件的权限规则</strong>
                            <span>可调整规则分组，或重新读取服务端规则。</span>
                            <button className="btn-small" onClick={() => void load()}>
                              <RefreshCw size={13} />
                              重新加载
                            </button>
                          </div>
                        </td>
                      </tr>
                    )}
                    {loading && (
                      <tr>
                        <td colSpan={4} className="gp-empty">
                          正在加载权限规则…
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>
            </PageSection>
            {isAdmin && !agentError && (
              <PageSection
                id="permission-reference"
                tabIndex={-1}
                title={
                  <span className="gp-section-title">
                    <Bot size={17} />
                    外部助手白名单
                  </span>
                }
                className="gp-panel gp-secondary-panel"
                actions={
                  isAdmin ? <AgentRegistrationButton onCreated={() => void load()} /> : undefined
                }
              >
                {hasDuplicates && (
                  <div className="gp-banner is-readonly" role="status">
                    检测到重复配置，已自动去重展示。
                  </div>
                )}
                <div className="gp-table-wrap">
                  <table data-responsive-table className="gp-table">
                    <thead>
                      <tr>
                        <th>助手名称</th>
                        <th>能力</th>
                        <th>范围</th>
                        <th>状态</th>
                        <th>操作</th>
                      </tr>
                    </thead>
                    <tbody>
                      {dedupedAgents.map((agent) => (
                        <tr key={agent.id}>
                          <td data-label="助手名称">
                            <span className="gp-row-title-mark">
                              <span className="gp-row-icon is-agent">
                                <Bot size={14} />
                              </span>
                              <strong>{agent.agent_name}</strong>
                            </span>
                          </td>
                          <td data-label="能力">
                            <span className="gp-field-mark">
                              <Search size={13} />
                              {capabilityLabel[agent.capability] ?? "已登记能力"}
                            </span>
                          </td>
                          <td data-label="范围">
                            <span className="gp-field-mark">
                              <BriefcaseBusiness size={13} />
                              {agent.allowed_scope
                                ? (scopeLabel[agent.allowed_scope] ?? "受限范围")
                                : "全部允许范围"}
                            </span>
                          </td>
                          <td data-label="状态">
                            <span className={`gp-status ${agent.enabled ? "is-on" : ""}`}>
                              {agent.enabled ? <CircleCheck size={12} /> : <CircleOff size={12} />}
                              {agent.enabled ? "已启用" : "已停用"}
                            </span>
                            {rowErrors[agent.id] && (
                              <span className="gp-row-error" role="alert">
                                {rowErrors[agent.id]}
                              </span>
                            )}
                          </td>
                          <td data-label="操作">
                            {isAdmin ? (
                              <button
                                className="btn-small"
                                disabled={Boolean(savingId) || loading || Boolean(editingId)}
                                onClick={() => void toggleAgent(agent)}
                              >
                                {savingId === agent.id
                                  ? "保存中…"
                                  : agent.enabled
                                    ? "停用"
                                    : "启用"}
                              </button>
                            ) : (
                              <span className="gp-muted">只读</span>
                            )}
                          </td>
                        </tr>
                      ))}
                      {!loading && dedupedAgents.length === 0 && (
                        <tr>
                          <td colSpan={5} className="gp-empty">
                            <div className="gp-empty-content">
                              <div className="gp-empty-visual is-agent" aria-hidden="true">
                                <Bot size={22} />
                                <span />
                              </div>
                              <strong>暂无已登记的外部助手</strong>
                              <span>白名单为空，可重新读取服务端登记状态。</span>
                              <button className="btn-small" onClick={() => void load()}>
                                <RefreshCw size={13} />
                                重新加载
                              </button>
                            </div>
                          </td>
                        </tr>
                      )}
                    </tbody>
                  </table>
                </div>
              </PageSection>
            )}
            {isAdmin && agentError && (
              <PageSection
                id="permission-reference"
                tabIndex={-1}
                title="外部助手白名单"
                className="gp-panel gp-secondary-panel"
              >
                <div className="gp-banner is-readonly" role="status">
                  {agentError}
                </div>
              </PageSection>
            )}
          </main>
        </div>
      </WorkspaceOutline>
    </ProductPage>
  );
}
