import { apiGet, apiPatch, apiPost, ApiError } from "./http";

export interface Correction {
  id: string;
  status: "open" | "resolved" | "verified" | "rejected" | "duplicate" | "withdrawn";
  description: string;
  resolution: string | null;
  updated_at: string;
  can_resolve: boolean;
  can_verify: boolean;
  can_withdraw?: boolean;
  can_reopen?: boolean;
  can_close?: boolean;
}

export interface TrustState {
  asset_id: string;
  updated_at: string;
  maintainer_user_id: string | null;
  maintainer_name: string | null;
  review_due_at: string | null;
  review_interval_days?: number | null;
  maintenance_delegated?: boolean;
  can_assign?: boolean;
  verified_at: string | null;
  freshness: "unreviewed" | "verified" | "changed" | "due" | "needs_update" | "archived";
  replacement_asset_id: string | null;
  can_manage: boolean;
  corrections: Correction[];
  maintainers: { id: string; name: string; requires_delegation?: string }[];
}

const path = (id: string) => `/api/v1/knowledge/${encodeURIComponent(id)}/trust` as const;
export async function fetchTrust(id: string): Promise<TrustState> {
  const state = await apiGet<TrustState>(path(id));
  if (
    !state ||
    typeof state.asset_id !== "string" ||
    !Array.isArray(state.corrections) ||
    !Array.isArray(state.maintainers) ||
    typeof state.updated_at !== "string"
  ) {
    throw new ApiError(502, "复核信息格式不正确，请重试或联系管理员。");
  }
  return state;
}
export interface MaintenancePage {
  items: {
    asset_id: string;
    title: string;
    scope: string;
    freshness: TrustState["freshness"];
    review_due_at: string | null;
    needs_correction: boolean;
    awaiting_my_verification: boolean;
    agent_issue_count?: number;
    library_key?: string | null;
  }[];
  total: number;
  page: number;
  page_size: number;
}
export function fetchMaintenance(page: number, kind = "", scope = "") {
  const query = new URLSearchParams({ page: String(page) });
  if (kind) query.set("kind", kind);
  if (scope) query.set("scope", scope);
  return apiGet<MaintenancePage>(`/api/v1/knowledge-maintenance?${query}`);
}
export const saveTrustPolicy = (id: string, body: Record<string, unknown>) =>
  apiPatch<TrustState>(`${path(id)}/policy`, body);
export const fetchReplacementOptions = (id: string, keyword: string) =>
  apiGet<{ asset_id: string; title: string }[]>(
    `${path(id)}/replacements?keyword=${encodeURIComponent(keyword)}`,
  );
export const reviewTrust = (id: string, body: Record<string, unknown>) =>
  apiPost<TrustState>(`${path(id)}/review`, body);
export const replaceTrust = (id: string, body: Record<string, unknown>) =>
  apiPost<TrustState>(`${path(id)}/replacement`, body);
export const reportCorrection = (id: string, body: Record<string, unknown>) =>
  apiPost<TrustState>(`${path(id)}/corrections`, body);
export const transitionCorrection = (id: string, ticket: string, body: Record<string, unknown>) =>
  apiPost<TrustState>(`${path(id)}/corrections/${encodeURIComponent(ticket)}`, body);
