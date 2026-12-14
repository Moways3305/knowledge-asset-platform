import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useLocation, useSearchParams } from "react-router-dom";
import {
  fetchWeknoraDefaultModels,
  fetchWeknoraKbConfigs,
  fetchWeknoraModels,
  updateWeknoraDefaultModels,
  updateWeknoraKbInit,
} from "../../../api/admin";
import { ApiError } from "../../../api/http";
import {
  fetchModelConnections,
  fetchModelUsageAssignments,
  updateModelUsageAssignments,
} from "../../../api/modelConnections";
import { useAuth } from "../../../auth/AuthContext";
import type { ModelConnectionDTO } from "../../../types/modelConnections";
import type { KbConfigDTO, ModelDTO, WeknoraDefaultModelsDTO } from "../../../types/weknoraAdmin";
import { DrawerKind, emptyDefaults, kbUpdateErrorMessage } from "./model";

export function useAdminWeKnoraModels() {
  const [params] = useSearchParams();
  const targetId = params.get("target_id");
  const locationKey = useLocation().key;
  const openedTarget = useRef<string | null>(null);
  const [navigationError, setNavigationError] = useState<string | null>(null);
  const { capabilities } = useAuth();
  const isGlobalOperator = capabilities.isAdmin || capabilities.isGovernance;
  const [models, setModels] = useState<ModelDTO[]>([]);
  const [kbConfigs, setKbConfigs] = useState<KbConfigDTO[]>([]);
  const [defaults, setDefaults] = useState<WeknoraDefaultModelsDTO>(emptyDefaults);
  const [externalConnections, setExternalConnections] = useState<ModelConnectionDTO[]>([]);
  const [externalDefaultRef, setExternalDefaultRef] = useState("");
  const [loading, setLoading] = useState(true);
  const [notConfigured, setNotConfigured] = useState(false);
  const [forbidden, setForbidden] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pollError, setPollError] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [drawer, setDrawer] = useState<DrawerKind>(isGlobalOperator ? "external" : "knowledge");
  const [defaultsModal, setDefaultsModal] = useState<"external" | "foundation" | null>(null);
  const [selectedKb, setSelectedKb] = useState<KbConfigDTO | null>(null);
  const [migrationKb, setMigrationKb] = useState<KbConfigDTO | null>(null);
  const [migrationResult, setMigrationResult] = useState<KbConfigDTO | null>(null);
  useEffect(() => {
    openedTarget.current = null;
    setMigrationResult(null);
    setNavigationError(null);
  }, [targetId, locationKey]);
  useEffect(() => {
    if (!targetId || loading || error || openedTarget.current === locationKey) return;
    openedTarget.current = locationKey;
    const config = kbConfigs.find((item) => item.migration?.job_id === targetId);
    if (config) {
      setMigrationResult(config);
      setDrawer("migration");
    } else setNavigationError("该迁移记录已更新或不在当前身份的可见范围，请查看当前知识库配置。");
  }, [targetId, locationKey, loading, error, kbConfigs]);
  const [busy, setBusy] = useState(false);
  const [refreshSignal, setRefreshSignal] = useState(0);
  const [kbQuery, setKbQuery] = useState("");
  const [kbScope, setKbScope] = useState("all");
  const [kbStatus, setKbStatus] = useState("all");
  const [kbError, setKbError] = useState<string | null>(null);
  const [kbDraft, setKbDraft] = useState({ chat: "", embedding: "", multimodal: "" });
  const [foundationDraft, setFoundationDraft] = useState({
    chat: "",
    embedding: "",
    rerank: "",
    multimodal: "",
  });

  const canEdit = (isGlobalOperator || capabilities.isProjectManager) && !forbidden;

  const loadedRole = useRef<boolean | null>(null);
  const loadVersion = useRef(0);
  const load = useCallback(async () => {
    const version = ++loadVersion.current;
    setLoading(loadedRole.current !== isGlobalOperator);
    setPollError(false);
    setError(null);
    setNotConfigured(false);
    setForbidden(false);
    const [foundation, external] = await Promise.allSettled([
      Promise.all([
        fetchWeknoraModels(),
        fetchWeknoraKbConfigs(),
        isGlobalOperator ? fetchWeknoraDefaultModels() : Promise.resolve(emptyDefaults),
      ]),
      isGlobalOperator
        ? Promise.all([fetchModelConnections(), fetchModelUsageAssignments()])
        : Promise.resolve(null),
    ]);
    if (version !== loadVersion.current) return;
    setLoading(false);
    if (
      [foundation, external].some(
        (result) =>
          result.status === "rejected" &&
          result.reason instanceof ApiError &&
          [401, 403].includes(result.reason.status),
      )
    ) {
      loadedRole.current = null;
      setModels([]);
      setKbConfigs([]);
      setDefaults(emptyDefaults);
      setExternalConnections([]);
      setExternalDefaultRef("");
      setSelectedKb(null);
      setMigrationResult(null);
      setForbidden(true);
      setError("当前身份仅可查看允许的配置摘要。");
      return;
    }
    const errors: string[] = [];
    if (foundation.status === "fulfilled") {
      const [availableModels, configs, modelDefaults] = foundation.value;
      setModels(availableModels);
      setKbConfigs(configs);
      setDefaults(modelDefaults);
    } else if (
      foundation.reason instanceof ApiError &&
      foundation.reason.status === 503 &&
      foundation.reason.deniedReason === "weknora_not_configured"
    ) {
      setNotConfigured(true);
      setModels([]);
      setKbConfigs([]);
      setDefaults(emptyDefaults);
    } else {
      errors.push("知识库配置");
    }
    if (external.status === "fulfilled") {
      const [connections, assignments] = external.value ?? [];
      setExternalConnections(connections?.items ?? []);
      setExternalDefaultRef(assignments?.external_llm_default?.model_ref ?? "");
    } else {
      errors.push("外部模型配置");
    }
    if (errors.length) setError(`${errors.join("、")}暂时无法加载，请刷新后重试。`);
    loadedRole.current = isGlobalOperator;
  }, [isGlobalOperator]);

  useEffect(() => {
    void load();
    return () => {
      loadVersion.current += 1;
    };
  }, [load]);

  const migrationActive = kbConfigs.some((config) =>
    ["queued", "running"].includes(config.migration?.job_status ?? ""),
  );
  useEffect(() => {
    if (!migrationActive || loading) return;
    let active = true;
    let pending = false;
    const version = loadVersion.current;
    const timer = window.setInterval(() => {
      if (pending) return;
      pending = true;
      void fetchWeknoraKbConfigs()
        .then((configs) => {
          if (active && version === loadVersion.current) {
            setKbConfigs(configs);
            setPollError(false);
          }
        })
        .catch(() => {
          if (active && version === loadVersion.current) setPollError(true);
        })
        .finally(() => {
          pending = false;
        });
    }, 5_000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [migrationActive, loading]);

  const counts = useMemo(() => {
    const migrating = kbConfigs.filter((item) => item.mapping_status === "migrating").length;
    const anomalies = kbConfigs.filter(
      (item) => item.mapping_status === "init_failed" || (item.migration?.failed_count ?? 0) > 0,
    ).length;
    return {
      pending: kbConfigs.filter((item) => item.mapping_status === "init_failed").length,
      migrating,
      anomalies,
      company: kbConfigs.filter((item) => item.scope === "company").length,
      project: kbConfigs.filter((item) => item.scope === "project").length,
      personal: kbConfigs.filter((item) => item.scope === "personal").length,
    };
  }, [kbConfigs]);
  const modelIssues = models.filter(
    (model) => model.enabled && model.credential_status === "missing",
  ).length;
  const externalIssues = externalConnections.filter(
    (connection) => connection.enabled && connection.health_status !== "healthy",
  ).length;
  const connectionIssues = counts.anomalies + (isGlobalOperator ? modelIssues + externalIssues : 0);
  const filteredKbs = useMemo(() => {
    const query = kbQuery.trim().toLowerCase();
    return kbConfigs.filter((item) => {
      const readableName =
        `${item.kb_name} ${item.project_name ?? ""} ${item.owner_name ?? ""}`.toLowerCase();
      const statusMatches =
        kbStatus === "all" ||
        (kbStatus === "exception"
          ? item.mapping_status === "init_failed" || (item.migration?.failed_count ?? 0) > 0
          : item.mapping_status === kbStatus);
      return (
        (!query || readableName.includes(query)) &&
        (kbScope === "all" || item.scope === kbScope) &&
        statusMatches
      );
    });
  }, [kbConfigs, kbQuery, kbScope, kbStatus]);

  const displayedMigrationResult = useMemo(() => {
    if (!migrationResult) return null;
    return (
      kbConfigs.find((config) => config.mapping_id === migrationResult.mapping_id) ??
      migrationResult
    );
  }, [kbConfigs, migrationResult]);

  const refreshAll = () => {
    setRefreshSignal((value) => value + 1);
    void load();
  };

  const openFoundationDefaults = () => {
    setFoundationDraft({
      chat: defaults.chat?.model_ref ?? "",
      embedding: defaults.embedding?.model_ref ?? "",
      rerank: defaults.rerank?.model_ref ?? "",
      multimodal: defaults.multimodal?.model_ref ?? "",
    });
    setDefaultsModal("foundation");
  };

  const saveFoundationDefaults = async () => {
    if (!foundationDraft.embedding || !foundationDraft.chat) {
      setError("请选择默认嵌入模型和底座兼容 LLM。");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const updated = await updateWeknoraDefaultModels({
        embedding_model_ref: foundationDraft.embedding,
        chat_model_ref: foundationDraft.chat,
        rerank_model_ref: foundationDraft.rerank || null,
        multimodal_ref: foundationDraft.multimodal || null,
      });
      setDefaults(updated);
      setDefaultsModal(null);
      setNote("默认底座配置已保存。已有知识库仍保留各自绑定。");
    } catch {
      setError("默认底座配置未保存，请检查模型类型和连接状态。");
    } finally {
      setBusy(false);
    }
  };

  const saveExternalDefault = async () => {
    setBusy(true);
    setError(null);
    try {
      await updateModelUsageAssignments({
        external_llm_default_ref: externalDefaultRef || undefined,
      });
      setDefaultsModal(null);
      setNote("外部 LLM 默认用途已保存。WeKnora 底座配置未改变。");
      await load();
    } catch {
      setError("默认用途未保存，请选择已启用且可用的连接。");
    } finally {
      setBusy(false);
    }
  };

  const openKbConfig = (config: KbConfigDTO) => {
    setDrawer("knowledge");
    setKbError(null);
    setKbDraft({
      chat: config.chat?.model_ref ?? "",
      embedding: config.embedding?.model_ref ?? "",
      multimodal: config.multimodal?.model_ref ?? "",
    });
    setSelectedKb(config);
  };

  const kbChanges = {
    chat_model_ref:
      kbDraft.chat && kbDraft.chat !== selectedKb?.chat?.model_ref ? kbDraft.chat : undefined,
    embedding_model_ref:
      kbDraft.embedding && kbDraft.embedding !== selectedKb?.embedding?.model_ref
        ? kbDraft.embedding
        : undefined,
    multimodal_ref:
      kbDraft.multimodal && kbDraft.multimodal !== selectedKb?.multimodal?.model_ref
        ? kbDraft.multimodal
        : undefined,
  };
  const hasKbChanges = Object.values(kbChanges).some(Boolean);

  const saveKbConfig = async () => {
    if (!selectedKb || !hasKbChanges) return;
    setBusy(true);
    setKbError(null);
    try {
      await updateWeknoraKbInit(selectedKb.mapping_id, kbChanges);
      setSelectedKb(null);
      await load();
      setDrawer("knowledge");
      setNote(`知识库“${selectedKb.kb_name}”配置已保存。`);
    } catch (caught) {
      setKbError(kbUpdateErrorMessage(caught));
    } finally {
      setBusy(false);
    }
  };

  const openMigration = (config: KbConfigDTO) => {
    setSelectedKb(null);
    setDrawer("knowledge");
    setMigrationKb(config);
  };

  const showMigrationResult = (config: KbConfigDTO) => {
    setDrawer("knowledge");
    setMigrationResult(config);
    setDrawer("migration");
  };
  return {
    error,
    navigationError,
    connectionIssues,
    notConfigured,
    loading,
    migrationActive,
    refreshAll,
    busy,
    pollError,
    note,
    canEdit,
    drawer,
    setDrawer,
    externalIssues,
    modelIssues,
    counts,
    isGlobalOperator,
    setDefaultsModal,
    refreshSignal,
    load,
    openFoundationDefaults,
    kbQuery,
    setKbQuery,
    kbScope,
    setKbScope,
    kbStatus,
    setKbStatus,
    filteredKbs,
    kbConfigs,
    openKbConfig,
    openMigration,
    showMigrationResult,
    defaultsModal,
    saveExternalDefault,
    externalDefaultRef,
    setExternalDefaultRef,
    externalConnections,
    saveFoundationDefaults,
    foundationDraft,
    models,
    setFoundationDraft,
    selectedKb,
    setSelectedKb,
    saveKbConfig,
    kbError,
    hasKbChanges,
    kbDraft,
    setKbDraft,
    migrationKb,
    defaults,
    setMigrationKb,
    setNote,
    displayedMigrationResult,
    setMigrationResult,
  };
}
export type AdminWeKnoraModelsController = ReturnType<typeof useAdminWeKnoraModels>;
