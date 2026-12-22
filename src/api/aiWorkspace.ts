import { apiDelete, apiGet, apiPatch, apiPost } from "./http";

export interface WorkspaceSession {
  id: string;
  title: string;
  agent_key?: string | null;
  created_at: string;
  updated_at: string;
}
export interface WorkspaceRun {
  usage?: {
    calls: number;
    retries: number;
    duration_ms: number;
    prompt_tokens: number;
    completion_tokens: number;
    priced_calls: number;
    metered_calls: number;
    cost_cny: number;
  };
  id: string;
  status:
    | "queued"
    | "running"
    | "waiting"
    | "awaiting_confirmation"
    | "completed"
    | "failed"
    | "stopped";
  model_ref: string;
  context_key: string | null;
  error_code: string | null;
  created_at: string;
  finished_at: string | null;
  pending_action?: WorkspacePendingAction | null;
  waiting_reason?: string | null;
  step_count?: number;
  max_steps?: number;
}
export interface WorkspacePendingAction {
  id: string;
  tool: string;
  label: string;
  summary: string;
  arguments: Record<string, unknown>;
}
export interface WorkspaceAction {
  id: string;
  run_id: string;
  tool: string;
  label: string;
  status: "planned" | "awaiting_confirmation" | "approved" | "completed" | "rejected" | "waiting";
  summary: string;
  observation: Record<string, unknown>;
  created_at: string;
  updated_at: string;
}
export interface WorkspaceMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  run_id: string;
  created_at: string;
}
export interface WorkspaceArtifact {
  id: string;
  title: string;
  content: string;
  revision: number;
  run_id: string;
  created_at: string;
  updated_at: string;
}
export interface TranscriptWindow {
  run_ids: string[];
  revisions: string[];
  has_older: boolean;
}

export interface WorkspaceDetail {
  window?: TranscriptWindow | null;
  session: WorkspaceSession;
  messages: WorkspaceMessage[];
  runs: WorkspaceRun[];
  artifacts: WorkspaceArtifact[];
  actions?: WorkspaceAction[];
}
export interface WorkspaceEvent {
  id: number;
  run_id: string | null;
  type: string;
  label: string;
  created_at: string;
}
export interface WorkspaceOptions {
  models: { model_ref: string; display_name: string; is_default: boolean }[];
  contexts: { key: string; label: string }[];
  tools: WorkspaceTool[];
  agents?: WorkspaceAgent[];
}
export interface WorkspaceAgent {
  key: string;
  label: string;
  description: string;
  tools: WorkspaceTool[];
}
export interface WorkspaceTool {
  key: string;
  label: string;
  description: string;
}
const base = "/api/v1/ai-workspace" as const;
const sessionPath = (id: string) => `${base}/sessions/${encodeURIComponent(id)}` as const;
export const getWorkspaceOptions = (signal?: AbortSignal) =>
  apiGet<WorkspaceOptions>(`${base}/options`, signal);
export const listWorkspaceSessions = (signal?: AbortSignal) =>
  apiGet<WorkspaceSession[]>(`${base}/sessions`, signal);
export const createWorkspaceSession = (request_id: string, agent_key: string | null = null) =>
  apiPost<WorkspaceSession>(`${base}/sessions`, { request_id, agent_key });
export const renameWorkspaceSession = (id: string, title: string) =>
  apiPatch<WorkspaceSession>(sessionPath(id), { title });
export const deleteWorkspaceSession = (id: string) => apiDelete<void>(sessionPath(id));
export const getWorkspaceDetail = (
  id: string,
  signal?: AbortSignal,
  previous?: TranscriptWindow | null,
  older = false,
) => {
  const query = new URLSearchParams({ turns: "20" });
  if (previous?.run_ids.length) {
    query.set("first_run", previous.run_ids[0]);
    // Keep the URL bounded. Missing cache hints only cause a fresh projection.
    query.set("known", previous.revisions.slice(-200).join("."));
    if (older) query.set("older", "true");
  }
  return apiGet<WorkspaceDetail>(`${sessionPath(id)}?${query}`, signal);
};
export const getWorkspaceEvents = (id: string, after: number, signal?: AbortSignal) =>
  apiGet<{ events: WorkspaceEvent[]; cursor: number }>(
    `${sessionPath(id)}/events?after=${after}`,
    signal,
  );
export const sendWorkspaceMessage = (
  id: string,
  body: { request_id: string; content: string; model_ref: string; context_key: string | null },
) => apiPost<WorkspaceRun>(`${sessionPath(id)}/messages`, body);
export const stopWorkspaceRun = (id: string, runId: string) =>
  apiPost<WorkspaceRun>(`${sessionPath(id)}/runs/${encodeURIComponent(runId)}/stop`, {});
export const resumeWorkspaceRun = (
  id: string,
  runId: string,
  request_id: string,
  content?: string,
) =>
  apiPost<WorkspaceRun>(`${sessionPath(id)}/runs/${encodeURIComponent(runId)}/resume`, {
    request_id,
    content,
  });
export const decideWorkspaceAction = (
  id: string,
  runId: string,
  actionId: string,
  request_id: string,
  decision: "approve" | "reject",
) =>
  apiPost<WorkspaceRun>(
    `${sessionPath(id)}/runs/${encodeURIComponent(runId)}/actions/${encodeURIComponent(actionId)}`,
    { request_id, decision },
  );
export const saveWorkspaceArtifact = (
  id: string,
  artifactId: string,
  body: { title: string; content: string; expected_revision: number },
) =>
  apiPatch<WorkspaceArtifact>(
    `${sessionPath(id)}/artifacts/${encodeURIComponent(artifactId)}`,
    body,
  );

export function isWorkspaceRunActive(run: WorkspaceRun) {
  return ["queued", "running", "waiting", "awaiting_confirmation"].includes(run.status);
}

export interface WorkspaceMemory {
  scope: string;
  enabled: boolean;
  history: boolean;
  notes: string;
  revision: number;
}
export interface WorkspaceSchedule {
  id: string;
  instruction: string;
  next_at: string | null;
  interval_days: 0 | 1 | 7;
  context_key: string | null;
  last_session_id: string | null;
  last_status: string | null;
}
export const readWorkspaceMemory = (scope: string, signal?: AbortSignal) =>
  apiGet<WorkspaceMemory>(`${base}/memory?scope=${encodeURIComponent(scope)}`, signal);
export const saveWorkspaceMemory = (settings: WorkspaceMemory) =>
  apiPatch<WorkspaceMemory>(`${base}/memory`, settings);
export const listSchedules = (signal?: AbortSignal) =>
  apiGet<WorkspaceSchedule[]>(`${base}/schedules`, signal);
export const createSchedule = (body: {
  request_id: string;
  content: string;
  model_ref: string;
  context_key: string | null;
  agent_key: string | null;
  next_at: string;
  interval_days: number;
}) => apiPost<WorkspaceSchedule>(`${base}/schedules`, body);
export const deleteSchedule = (id: string) =>
  apiDelete<void>(`${base}/schedules/${encodeURIComponent(id)}`);
