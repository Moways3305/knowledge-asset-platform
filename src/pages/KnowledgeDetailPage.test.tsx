import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useNavigate } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import KnowledgeDetailPage, { OnlyOfficePreview } from "./KnowledgeDetailPage";
import {
  fetchKnowledgeDetail,
  fetchLifecycleEvents,
  fetchPreviewEntry,
  issuePreview,
  requestOriginalAccess,
} from "../api/knowledge";
import type { KnowledgeDetailVM } from "../types/knowledge";
import type { PreviewEntryVM } from "../types/preview";
import { ApiError } from "../api/http";
import { fetchNamingOptions } from "../api/naming";
import { previewCompanyUpgrade, requestCompanyUpgrade } from "../api/review";
import { fetchVersionHistory, type VersionHistory } from "../api/knowledgeVersions";

const authState = {
  authMe: {
    projects: [] as Array<{ projectId: string; projectName: string; projectRole: string }>,
  },
  capabilities: {
    isAdmin: false,
    isBoss: false,
    isConsultingDirector: false,
    isBusinessUser: true,
    isGovernance: false,
    hasProject: true,
    isProjectManager: false,
  },
};

vi.mock("../auth/AuthContext", () => ({ useAuth: () => authState }));

vi.mock("../api/knowledge", () => ({
  deleteKnowledgeAsset: vi.fn(),
  fetchKnowledgeDetail: vi.fn(),
  fetchLifecycleEvents: vi.fn(),
  fetchPreviewEntry: vi.fn(),
  issuePreview: vi.fn(),
  lifecycleArchiveConfirm: vi.fn(),
  lifecycleArchiveRequest: vi.fn(),
  requestOriginalAccess: vi.fn(),
  retryKnowledgeIndex: vi.fn(),
}));
vi.mock("../api/naming", () => ({ fetchNamingOptions: vi.fn() }));
vi.mock("../api/knowledgeVersions", () => ({
  fetchVersionHistory: vi.fn(),
  compareVersions: vi.fn(),
  uploadVersion: vi.fn(),
}));
vi.mock("../api/review", () => ({
  previewCompanyUpgrade: vi.fn(),
  requestCompanyUpgrade: vi.fn(),
}));

const baseAsset: KnowledgeDetailVM = {
  id: "asset-1",
  title: "项目复盘方法论",
  scope: "personal",
  zone: "consulting",
  assetType: "methodology",
  confidentialityLevel: "L2",
  aiAccessLevel: "A2",
  assetStatus: "active",
  visibility: "public",
  tags: ["复盘", "交付"],
  summary: "帮助项目组沉淀关键经验。",
  projectName: "Alpha 项目",
  lifecyclePhase: "复盘",
  confidence: 0.92,
  lastCalledAt: "",
  updatedAt: "2026-07-08T08:00:00Z",
  access: {
    discovery: true,
    summary: true,
    original: true,
    effectiveSource: "owner",
    canRequestOriginal: false,
    existingRequestStatus: null,
    existingGrantExpiresAt: null,
    canDelete: false,
    canManageLifecycle: false,
    canRetryIndex: false,
  },
  indexStatus: "indexed",
  canonicalMarkdownStatus: "generated",
  parseStatus: "success",
  indexErrorMessage: null,
  indexedAt: "2026-07-08T08:10:00Z",
  projectId: "project-1",
  maintainerName: "Alice",
  archivedAt: null,
  archiveReason: null,
  oneLiner: "帮助项目组沉淀关键经验。",
  detailed: "适用于交付后复盘，关注客户反馈、行动项与方法沉淀。",
  keyPoints: ["复盘节奏", "行动项"],
  currentVersionNo: "v1",
  indexErrorCode: null,
};

function renderDetail(state?: unknown) {
  return render(
    <MemoryRouter initialEntries={[{ pathname: "/knowledge/asset-1", state }]}>
      <Routes>
        <Route path="/knowledge/:id" element={<KnowledgeDetailPage />} />
      </Routes>
    </MemoryRouter>,
  );
}

function NextAssetButton() {
  const navigate = useNavigate();
  return <button onClick={() => navigate("/knowledge/asset-2")}>切换测试资料</button>;
}

describe("KnowledgeDetailPage", () => {
  it("shows the full metadata update timestamp rather than midnight from the list date", async () => {
    vi.mocked(fetchKnowledgeDetail).mockResolvedValue({
      ...baseAsset,
      updatedAt: "2026-10-14",
      metadataUpdatedAt: "2026-10-14T10:20:30Z",
    });
    renderDetail();
    expect(await screen.findByText("更新于 2026-10-14 18:20:30")).toBeInTheDocument();
    expect(screen.queryByText("更新于 2026-10-14 08:00:00")).not.toBeInTheDocument();
  });

  it("distinguishes a missing safe summary from generation failure", async () => {
    vi.mocked(fetchKnowledgeDetail).mockResolvedValue({
      ...baseAsset,
      scope: "company",
      confidentialityLevel: "L2",
      oneLiner: "",
      detailed: "",
      keyPoints: [],
      summaryStatus: "safe_pending",
    });
    renderDetail();
    expect(await screen.findByText("安全摘要待处理")).toBeVisible();
    expect(screen.queryByText("摘要待生成")).not.toBeInTheDocument();
  });

  beforeEach(() => {
    authState.authMe.projects = [];
    vi.mocked(fetchKnowledgeDetail).mockReset();
    vi.mocked(fetchVersionHistory).mockReset().mockRejectedValue(new ApiError(404, "not found"));
    vi.mocked(fetchLifecycleEvents).mockReset();
    vi.mocked(issuePreview).mockReset();
    vi.mocked(fetchPreviewEntry).mockReset();
    vi.mocked(requestOriginalAccess).mockReset();
    vi.mocked(fetchNamingOptions).mockReset();
    vi.mocked(previewCompanyUpgrade).mockReset();
    vi.mocked(requestCompanyUpgrade).mockReset();
  });

  it("uses the governed project-to-company request from a manager's project detail", async () => {
    authState.authMe.projects = [
      { projectId: "project-1", projectName: "Alpha 项目", projectRole: "project_manager" },
    ];
    vi.mocked(fetchKnowledgeDetail).mockResolvedValue({
      ...baseAsset,
      scope: "project",
      zone: "asset",
    });
    vi.mocked(fetchNamingOptions).mockResolvedValue({
      required: true,
      rule_version: 7,
      directories: [
        {
          directory_key: "company.methodology",
          scope: "company",
          display_name: "公司方法论",
          sort_order: 1,
          enabled: true,
        },
      ],
      default_confidentiality: "L2",
      message: null,
    });
    vi.mocked(previewCompanyUpgrade).mockResolvedValue({
      required: true,
      canonical_name: "【公司资产-方法论】项目复盘_全公司_20260831_V1_L2.docx",
      rule_version: 7,
      fields: {},
      notices: [],
      message: null,
    });
    vi.mocked(requestCompanyUpgrade).mockResolvedValue({} as never);

    renderDetail({
      backTo: "/project/project-1/knowledge",
      backLabel: "返回项目知识库",
      source: "project",
    });
    fireEvent.click(await screen.findByRole("tab", { name: "维护与发布" }));
    fireEvent.click(await screen.findByRole("button", { name: "发布到公司知识库" }));
    const dialog = await screen.findByRole("dialog", { name: "发布到公司知识库" });
    fireEvent.change(within(dialog).getByLabelText("适用对象"), {
      target: { value: "全公司" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "预览目标文件名" }));
    await within(dialog).findByText(/【公司资产-方法论】/);
    fireEvent.click(within(dialog).getByRole("button", { name: "提交公司发布申请" }));

    await waitFor(() =>
      expect(requestCompanyUpgrade).toHaveBeenCalledWith(
        "project-1",
        "asset-1",
        expect.objectContaining({
          naming: expect.objectContaining({ applicable_to: "全公司", subject_is_manual: true }),
        }),
      ),
    );
    expect(screen.getByRole("link", { name: "返回项目知识库" })).toHaveAttribute(
      "href",
      "/project/project-1/knowledge",
    );
    expect(await screen.findByText("已提交公司发布申请。")).toBeInTheDocument();
  });

  it("uses the same explicit source while loading and after an authorized detail resolves", async () => {
    let resolveDetail!: (asset: KnowledgeDetailVM) => void;
    vi.mocked(fetchKnowledgeDetail).mockReturnValue(
      new Promise((resolve) => {
        resolveDetail = resolve;
      }),
    );
    const state = {
      backTo: "/knowledge?scope=company&directory_key=company.methodology&page=2",
      backLabel: "返回 01 公司方法论",
      source: "directory",
    };
    renderDetail(state);

    expect(screen.getByRole("link", { name: state.backLabel })).toHaveAttribute(
      "href",
      state.backTo,
    );
    await act(async () => resolveDetail(baseAsset));
    expect(await screen.findByRole("link", { name: state.backLabel })).toHaveAttribute(
      "href",
      state.backTo,
    );
  });

  it.each([
    [new ApiError(404, "not found"), "未找到或无权查看"],
    [new Error("network"), "资产详情加载失败"],
  ])("keeps the explicit source in a failed detail state", async (failure, heading) => {
    vi.mocked(fetchKnowledgeDetail).mockRejectedValue(failure);
    const state = {
      backTo: "/original-access?box=mine",
      backLabel: "返回我的原文申请",
      source: "original-access",
    };
    renderDetail(state);

    expect(await screen.findByRole("heading", { name: heading })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: state.backLabel })).toHaveAttribute(
      "href",
      state.backTo,
    );
  });

  it("explains an archived replacement only after authorized history confirms it", async () => {
    vi.mocked(fetchKnowledgeDetail).mockRejectedValue(new ApiError(404, "not found"));
    vi.mocked(fetchVersionHistory).mockResolvedValue({
      asset_id: "asset-1",
      current_asset_id: "asset-2",
      can_update: false,
      suggested_version: "V3",
      updated_at: "2026-10-13T06:00:00Z",
      items: [
        {
          asset_id: "asset-1",
          version_id: "v1",
          version: "V1",
          title: "旧版",
          status: "archived",
          version_status: "superseded",
          created_at: "2026-10-12T06:00:00Z",
          is_current: false,
        },
      ],
      updates: [],
      truncated: false,
    } satisfies VersionHistory);
    renderDetail();
    expect(await screen.findByRole("heading", { name: "资料已被新版替代" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "查看当前版本" })).toHaveAttribute(
      "href",
      "/knowledge/asset-2",
    );
    expect(screen.queryByRole("heading", { name: "未找到或无权查看" })).not.toBeInTheDocument();
  });

  it("does not disclose a replacement when version history is unauthorized", async () => {
    vi.mocked(fetchKnowledgeDetail).mockRejectedValue(new ApiError(403, "forbidden"));
    vi.mocked(fetchVersionHistory).mockRejectedValue(new ApiError(404, "not found"));
    renderDetail();
    expect(await screen.findByRole("heading", { name: "未找到或无权查看" })).toBeInTheDocument();
    await waitFor(() => expect(fetchVersionHistory).toHaveBeenCalled());
    expect(screen.queryByRole("heading", { name: "资料已被新版替代" })).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "查看当前版本" })).not.toBeInTheDocument();
  });

  it("opens a frontend preview shell instead of exposing preview JSON", async () => {
    vi.mocked(fetchKnowledgeDetail).mockResolvedValue(baseAsset);
    vi.mocked(issuePreview).mockResolvedValue({
      credential_id: "credential-secret",
      preview_type: "full",
      credential_fingerprint: "fingerprint-secret",
      preview_entry_url: "/api/v1/preview/credential-secret",
      expires_at: "2026-07-08T08:30:00Z",
      credential_status: "active",
    });
    vi.mocked(fetchPreviewEntry).mockResolvedValue({
      previewType: "full",
      documentTitle: "项目复盘方法论.docx",
      expiresAt: "2026-07-08T08:30:00Z",
      status: "active",
      onlyofficeConfig: null,
      message: "onlyoffice_not_configured",
    });
    renderDetail({
      backTo: "/project/project-1/knowledge",
      backLabel: "返回项目知识库",
      source: "project",
    });
    expect(await screen.findByText("Markdown 已生成")).toBeInTheDocument();
    expect(await screen.findByRole("link", { name: "返回项目知识库" })).toHaveAttribute(
      "href",
      "/project/project-1/knowledge",
    );
    fireEvent.click((await screen.findAllByRole("button", { name: "预览原文" }))[0]);

    expect(await screen.findByRole("dialog", { name: "原文预览" })).toBeInTheDocument();
    expect(screen.getByText("项目复盘方法论.docx")).toBeInTheDocument();
    expect(screen.getByText(/在线预览服务暂未启用/)).toBeInTheDocument();
    expect(fetchPreviewEntry).toHaveBeenCalledWith("/api/v1/preview/credential-secret");

    const visibleText = document.body.textContent ?? "";
    expect(visibleText).not.toContain("credential-secret");
    expect(visibleText).not.toContain("fingerprint-secret");
    expect(visibleText).not.toContain("onlyoffice_config");
    expect(visibleText).not.toContain("documentServerUrl");
  });

  it("closes a pending preview and ignores the late permission response", async () => {
    vi.mocked(fetchKnowledgeDetail).mockResolvedValue(baseAsset);
    let reject!: (reason: Error) => void;
    vi.mocked(issuePreview).mockReturnValue(
      new Promise((_, rejectRequest) => {
        reject = rejectRequest;
      }),
    );
    renderDetail();
    const trigger = await screen.findByRole("button", { name: "预览原文" });
    trigger.focus();
    fireEvent.click(trigger);
    const dialog = screen.getByRole("dialog", { name: "原文预览" });
    expect(within(dialog).getByRole("button", { name: "关闭预览" })).toHaveFocus();
    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(trigger).toHaveFocus();
    await act(async () => reject(new ApiError(403, "过期")));
    expect(screen.queryByRole("dialog", { name: "原文预览" })).not.toBeInTheDocument();
    expect(fetchPreviewEntry).not.toHaveBeenCalled();
    expect(fetchKnowledgeDetail).toHaveBeenCalledTimes(1);
  });

  it.each(["issue", "entry"])("refreshes revoked access after %s denies preview", async (stage) => {
    vi.mocked(fetchKnowledgeDetail)
      .mockResolvedValueOnce(baseAsset)
      .mockResolvedValueOnce({
        ...baseAsset,
        access: { ...baseAsset.access, original: false, canRequestOriginal: true },
      });
    const denied = new ApiError(403, "原文权限已失效", "original_requires_request");
    if (stage === "issue") {
      vi.mocked(issuePreview).mockRejectedValue(denied);
    } else {
      vi.mocked(issuePreview).mockResolvedValue({
        credential_id: "test-credential",
        preview_type: "full",
        credential_fingerprint: "test-fingerprint",
        preview_entry_url: "/api/v1/preview/test-credential",
        expires_at: "2026-10-22T10:00:00Z",
        credential_status: "active",
      });
      vi.mocked(fetchPreviewEntry).mockRejectedValue(denied);
    }
    renderDetail();
    fireEvent.click(await screen.findByRole("button", { name: "预览原文" }));
    expect(await screen.findByRole("button", { name: "申请原文访问" })).toBeInTheDocument();
    expect(screen.getByText("原文权限已失效")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "预览原文" })).not.toBeInTheDocument();
    expect(screen.queryByRole("dialog", { name: "原文预览" })).not.toBeInTheDocument();
    expect(fetchKnowledgeDetail).toHaveBeenCalledTimes(2);
  });

  it("does not retain old details when access refresh is forbidden", async () => {
    vi.mocked(fetchKnowledgeDetail)
      .mockResolvedValueOnce(baseAsset)
      .mockRejectedValueOnce(new ApiError(403, "forbidden"));
    vi.mocked(issuePreview).mockRejectedValue(new ApiError(403, "原文权限已失效"));
    renderDetail();
    fireEvent.click(await screen.findByRole("button", { name: "预览原文" }));
    expect(await screen.findByRole("heading", { name: "未找到或无权查看" })).toBeInTheDocument();
    expect(screen.queryByText(baseAsset.detailed!)).not.toBeInTheDocument();
  });

  it("keeps a retry path instead of stale permissions when access refresh fails", async () => {
    vi.mocked(fetchKnowledgeDetail)
      .mockResolvedValueOnce(baseAsset)
      .mockRejectedValueOnce(new ApiError(503, "unavailable"))
      .mockResolvedValueOnce({
        ...baseAsset,
        access: { ...baseAsset.access, original: false, canRequestOriginal: true },
      });
    vi.mocked(issuePreview).mockRejectedValue(new ApiError(403, "原文权限已失效"));
    renderDetail();
    fireEvent.click(await screen.findByRole("button", { name: "预览原文" }));
    expect(await screen.findByRole("heading", { name: "资产详情加载失败" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "预览原文" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "重新加载" }));
    expect(await screen.findByRole("button", { name: "申请原文访问" })).toBeInTheDocument();
  });

  it("does not infer revoked access from a transient preview service failure", async () => {
    vi.mocked(fetchKnowledgeDetail).mockResolvedValue(baseAsset);
    vi.mocked(issuePreview).mockRejectedValue(new ApiError(503, "预览暂不可用"));
    renderDetail();
    fireEvent.click(await screen.findByRole("button", { name: "预览原文" }));
    expect(await screen.findByText("预览暂不可用")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "预览原文" })).toBeEnabled();
    expect(fetchKnowledgeDetail).toHaveBeenCalledTimes(1);
  });

  it.each([401, 404])("refreshes details after preview returns %s", async (status) => {
    vi.mocked(fetchKnowledgeDetail)
      .mockResolvedValueOnce(baseAsset)
      .mockRejectedValueOnce(new ApiError(404, "not found"));
    vi.mocked(issuePreview).mockRejectedValue(new ApiError(status, "预览不可访问"));
    renderDetail();
    fireEvent.click(await screen.findByRole("button", { name: "预览原文" }));
    expect(await screen.findByRole("heading", { name: "未找到或无权查看" })).toBeInTheDocument();
    expect(fetchKnowledgeDetail).toHaveBeenCalledTimes(2);
  });

  it("uses refreshed permissions without assuming every 403 revokes original access", async () => {
    vi.mocked(fetchKnowledgeDetail).mockResolvedValue(baseAsset);
    vi.mocked(issuePreview).mockRejectedValue(
      new ApiError(403, "预览凭证已过期", "preview_credential_expired"),
    );
    renderDetail();
    fireEvent.click(await screen.findByRole("button", { name: "预览原文" }));
    await waitFor(() => expect(fetchKnowledgeDetail).toHaveBeenCalledTimes(2));
    expect(await screen.findByRole("button", { name: "预览原文" })).toBeEnabled();
    expect(screen.getByText("预览凭证已过期")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "申请原文访问" })).not.toBeInTheDocument();
  });

  it.each(["success", "denied"])(
    "ignores a late preview entry %s after navigating to another asset",
    async (outcome) => {
      let resolveEntry!: (entry: PreviewEntryVM) => void;
      let rejectEntry!: (error: ApiError) => void;
      vi.mocked(fetchKnowledgeDetail).mockImplementation(async (assetId) => ({
        ...baseAsset,
        id: assetId,
        title: assetId === "asset-1" ? "第一份资料" : "第二份资料",
      }));
      vi.mocked(issuePreview).mockResolvedValue({
        credential_id: "test-credential",
        preview_type: "full",
        credential_fingerprint: "test-fingerprint",
        preview_entry_url: "/api/v1/preview/test-credential",
        expires_at: "2026-10-22T10:00:00Z",
        credential_status: "active",
      });
      vi.mocked(fetchPreviewEntry).mockImplementation(
        () =>
          new Promise((resolve, reject) => {
            resolveEntry = resolve;
            rejectEntry = reject;
          }),
      );
      render(
        <MemoryRouter initialEntries={["/knowledge/asset-1"]}>
          <NextAssetButton />
          <Routes>
            <Route path="/knowledge/:id" element={<KnowledgeDetailPage />} />
          </Routes>
        </MemoryRouter>,
      );
      fireEvent.click(await screen.findByRole("button", { name: "预览原文" }));
      await waitFor(() => expect(fetchPreviewEntry).toHaveBeenCalledTimes(1));
      fireEvent.click(screen.getByRole("button", { name: "切换测试资料" }));
      expect(await screen.findByRole("heading", { name: "第二份资料" })).toBeInTheDocument();
      await act(async () => {
        if (outcome === "denied") rejectEntry(new ApiError(403, "第一份权限已失效"));
        else
          resolveEntry({
            previewType: "full",
            documentTitle: "第一份原文",
            expiresAt: "",
            status: "active",
            onlyofficeConfig: null,
            message: null,
          });
      });
      expect(screen.queryByRole("dialog", { name: "原文预览" })).not.toBeInTheDocument();
      expect(screen.queryByText("第一份权限已失效")).not.toBeInTheDocument();
      expect(screen.getByRole("button", { name: "预览原文" })).toBeEnabled();
      expect(fetchKnowledgeDetail).toHaveBeenCalledTimes(2);
    },
  );

  it("shows knowledge card and asks for original access when original permission is missing", async () => {
    vi.mocked(fetchKnowledgeDetail).mockResolvedValue({
      ...baseAsset,
      access: {
        ...baseAsset.access,
        original: false,
        canRequestOriginal: true,
      },
    });
    vi.mocked(requestOriginalAccess).mockResolvedValue({
      status: "created",
      message: "created",
      request: null,
      grant: null,
    });

    renderDetail();

    expect(await screen.findByRole("heading", { name: "项目复盘方法论" })).toBeInTheDocument();
    expect(screen.queryByText("处理进度")).not.toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: "申请原文访问" })).toHaveLength(1);

    fireEvent.click(screen.getByRole("button", { name: "申请原文访问" }));
    expect(screen.getByRole("dialog", { name: "申请原文" })).toBeInTheDocument();
    expect(requestOriginalAccess).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText("申请理由（可选）"), {
      target: { value: "项目复盘需要" },
    });
    fireEvent.click(screen.getByRole("button", { name: "提交申请" }));
    await waitFor(() =>
      expect(requestOriginalAccess).toHaveBeenCalledWith("asset-1", "项目复盘需要"),
    );
    expect(await screen.findByText("原文访问申请已提交，待审批。")).toBeInTheDocument();
    expect(screen.queryByText("原文入口")).not.toBeInTheDocument();
  });

  it("renders a complete long authorized summary without frontend truncation", async () => {
    const tail = "AUTHORIZED-SUMMARY-END";
    const detailed = `（脱敏）${"完整展示的脱敏摘要段落。".repeat(30)}${tail}`;
    vi.mocked(fetchKnowledgeDetail).mockResolvedValue({
      ...baseAsset,
      confidentialityLevel: "L4",
      oneLiner: "（脱敏）安全短摘要",
      detailed,
      keyPoints: [],
      access: {
        ...baseAsset.access,
        original: false,
      },
    });

    renderDetail();

    const fullSummary = await screen.findByText(detailed);
    expect(fullSummary).toHaveTextContent(tail);
    expect(fullSummary.textContent).toHaveLength(detailed.length);
    expect(fullSummary).not.toHaveAttribute("title");
  });

  it("keeps summary content hidden when summary permission is denied", async () => {
    vi.mocked(fetchKnowledgeDetail).mockResolvedValue({
      ...baseAsset,
      oneLiner: "MUST-NOT-RENDER-ONE-LINER",
      detailed: "MUST-NOT-RENDER-DETAILED",
      access: {
        ...baseAsset.access,
        summary: false,
        original: false,
      },
    });

    renderDetail();

    expect(await screen.findByText("当前身份不可查看内容摘要。")).toBeInTheDocument();
    expect(document.body).not.toHaveTextContent(/MUST-NOT-RENDER/);
  });

  it("keeps cross-project summary navigation out of the project workspace", async () => {
    vi.mocked(fetchKnowledgeDetail).mockResolvedValue({
      ...baseAsset,
      canonicalMarkdownStatus: null,
      currentVersionNo: null,
      maintainerName: "",
      access: {
        ...baseAsset.access,
        original: false,
        canRequestOriginal: true,
        crossProjectSummary: true,
      },
    });

    renderDetail();

    expect(await screen.findAllByText("其他项目 · 摘要可见")).not.toHaveLength(0);
    expect(screen.getByRole("link", { name: "返回知识资产库" })).toHaveAttribute(
      "href",
      "/knowledge",
    );
    expect(screen.queryByText(/Markdown 已生成|Markdown 未生成/)).not.toBeInTheDocument();
  });

  it("keeps the safe cross-project projection after original access is granted", async () => {
    vi.mocked(fetchKnowledgeDetail).mockResolvedValue({
      ...baseAsset,
      canonicalName: "MUST-NOT-RENDER-CANONICAL",
      lifecyclePhase: "MUST-NOT-RENDER-LIFECYCLE",
      currentVersionNo: "MUST-NOT-RENDER-VERSION",
      visibility: "confidential",
      aiAccessLevel: "A4",
      indexStatus: "index_failed",
      indexErrorMessage: "MUST-NOT-RENDER-INDEX-ERROR",
      canonicalMarkdownStatus: "generated",
      categoryPath: "项目资料 / 项目复盘",
      safeVersion: "V3",
      maintainerName: "王顾问",
      retrievalAvailable: true,
      qaAvailable: false,
      access: {
        ...baseAsset.access,
        original: true,
        crossProjectSummary: true,
        canManageLifecycle: true,
        canDelete: true,
        canRetryIndex: true,
      },
    });

    renderDetail();

    expect(await screen.findAllByText("其他项目 · 原文已授权")).not.toHaveLength(0);
    expect(screen.getByRole("button", { name: "预览原文" })).toBeInTheDocument();
    expect(screen.queryByText("项目资料 / 项目复盘")).not.toBeInTheDocument();
    expect(screen.getByText("正式目录")).toBeInTheDocument();
    expect(screen.getByText("王顾问")).toBeInTheDocument();
    expect(screen.getByText("问答不可用 · 检索可用")).toBeInTheDocument();
    expect(document.body).not.toHaveTextContent(/MUST-NOT-RENDER/);
    expect(screen.queryByText("生命周期")).not.toBeInTheDocument();
    expect(screen.queryByText("更多操作")).not.toBeInTheDocument();
    expect(fetchLifecycleEvents).not.toHaveBeenCalled();
  });
});

type PreviewEvents = {
  onDocumentReady: () => void;
  onError: () => void;
  onWarning: () => void;
};

const controlledPreviewEntry = (key: string): PreviewEntryVM => ({
  previewType: "full",
  documentTitle: "受控文档.docx",
  expiresAt: "2026-07-14T08:30:00Z",
  status: "active",
  message: null,
  onlyofficeConfig: {
    documentServerUrl: "https://document-service.invalid",
    documentType: "word",
    token: `sensitive-jwt-${key}`,
    document: {
      title: "受控文档.docx",
      fileType: "docx",
      key,
      url: `https://platform.invalid/api/v1/preview/hidden/file?ft=sensitive-fetch-${key}`,
    },
    editorConfig: { mode: "view" },
  },
});

describe("OnlyOfficePreview", () => {
  afterEach(() => {
    delete window.DocsAPI;
    document
      .querySelectorAll("script[data-onlyoffice-preview]")
      .forEach((script) => script.remove());
    vi.useRealTimers();
  });

  it("removes the loading layer only after the official document-ready event", () => {
    let events: PreviewEvents | null = null;
    class ReadyEditor {
      destroyEditor = vi.fn();
      constructor(_holder: string, config: Record<string, unknown>) {
        events = config.events as PreviewEvents;
      }
    }
    window.DocsAPI = { DocEditor: ReadyEditor };

    render(<OnlyOfficePreview entry={controlledPreviewEntry("ready")} />);
    expect(screen.getByText("文档预览正在打开，请稍候。")).toBeInTheDocument();
    act(() => events?.onDocumentReady());

    expect(screen.queryByText("文档预览正在打开，请稍候。")).not.toBeInTheDocument();
    expect(screen.getByLabelText("原文在线预览")).toBeVisible();
  });

  it("turns an api.js network or CSP failure into a safe retry state", () => {
    render(<OnlyOfficePreview entry={controlledPreviewEntry("script-error")} />);
    const script = document.querySelector<HTMLScriptElement>("script[data-onlyoffice-preview]");
    expect(script).not.toBeNull();
    fireEvent.error(script!);

    expect(screen.getByText("在线预览服务不可达或被浏览器策略阻止。")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "重新打开预览" })).toBeInTheDocument();
    const lateEditor = vi.fn();
    window.DocsAPI = { DocEditor: lateEditor as never };
    fireEvent.load(script!);
    expect(lateEditor).not.toHaveBeenCalled();
    expect(document.body.textContent).not.toMatch(/sensitive-(jwt|fetch)/);
  });

  it("handles constructor and editor event failures without exposing upstream details", () => {
    class ThrowingEditor {
      constructor() {
        throw new Error("sensitive upstream response");
      }
    }
    window.DocsAPI = { DocEditor: ThrowingEditor };
    const { unmount } = render(<OnlyOfficePreview entry={controlledPreviewEntry("throw")} />);
    expect(screen.getByText("文档加载失败，请关闭后重试。")).toBeInTheDocument();
    expect(document.body.textContent).not.toContain("sensitive upstream response");
    unmount();

    let events: PreviewEvents | null = null;
    class ErrorEditor {
      constructor(_holder: string, config: Record<string, unknown>) {
        events = config.events as PreviewEvents;
      }
    }
    window.DocsAPI = { DocEditor: ErrorEditor };
    render(<OnlyOfficePreview entry={controlledPreviewEntry("event")} />);
    act(() => events?.onError());
    expect(screen.getByText("文档加载失败，请关闭后重试。")).toBeInTheDocument();
  });

  it("stops loading after a finite timeout", () => {
    vi.useFakeTimers();
    render(<OnlyOfficePreview entry={controlledPreviewEntry("timeout")} />);

    act(() => vi.advanceTimersByTime(20_000));

    expect(screen.getByText("预览超时，请重新打开预览。")).toBeInTheDocument();
    expect(screen.queryByText("文档预览正在打开，请稍候。")).not.toBeInTheDocument();
  });

  it("lets slow conversion finish after the old 15-second deadline", () => {
    vi.useFakeTimers();
    let events: Record<string, () => void> = {};
    const destroyEditor = vi.fn();
    class SlowEditor {
      destroyEditor = destroyEditor;
      constructor(_holder: string, config: Record<string, unknown>) {
        events = config.events as typeof events;
      }
    }
    window.DocsAPI = { DocEditor: SlowEditor };
    render(<OnlyOfficePreview entry={controlledPreviewEntry("slow")} />);
    act(() => events.onAppReady());
    act(() => vi.advanceTimersByTime(45_000));
    expect(screen.queryByText("预览超时，请重新打开预览。")).not.toBeInTheDocument();
    expect(destroyEditor).not.toHaveBeenCalled();
    act(() => events.onDocumentReady());
    expect(screen.queryByText(/正在取回并转换文档/)).not.toBeInTheDocument();
    act(() => vi.advanceTimersByTime(120_000));
    expect(screen.queryByText("预览超时，请重新打开预览。")).not.toBeInTheDocument();
  });

  it("bounds conversion time even if the editor repeats app-ready", () => {
    vi.useFakeTimers();
    let events: Record<string, () => void> = {};
    class StuckEditor {
      constructor(_holder: string, config: Record<string, unknown>) {
        events = config.events as typeof events;
      }
    }
    window.DocsAPI = { DocEditor: StuckEditor };
    render(<OnlyOfficePreview entry={controlledPreviewEntry("stuck")} />);
    act(() => events.onAppReady());
    act(() => vi.advanceTimersByTime(100_000));
    act(() => events.onAppReady());
    act(() => vi.advanceTimersByTime(20_000));
    expect(screen.getByText("预览超时，请重新打开预览。")).toBeInTheDocument();
    act(() => events.onDocumentReady());
    expect(screen.getByText("预览超时，请重新打开预览。")).toBeInTheDocument();
  });

  it("ignores stale callbacks after closing or switching preview credentials", () => {
    const eventSets: PreviewEvents[] = [];
    const destroyEditor = vi.fn();
    class TrackedEditor {
      destroyEditor = destroyEditor;
      constructor(_holder: string, config: Record<string, unknown>) {
        eventSets.push(config.events as PreviewEvents);
      }
    }
    window.DocsAPI = { DocEditor: TrackedEditor };
    const { rerender } = render(<OnlyOfficePreview entry={controlledPreviewEntry("first")} />);
    rerender(<OnlyOfficePreview entry={controlledPreviewEntry("second")} />);

    act(() => eventSets[0].onError());
    expect(screen.queryByText("文档加载失败，请关闭后重试。")).not.toBeInTheDocument();
    act(() => eventSets[1].onDocumentReady());
    expect(screen.queryByText("文档预览正在打开，请稍候。")).not.toBeInTheDocument();
    expect(destroyEditor).toHaveBeenCalled();
  });

  it("reuses the loaded api.js script and keeps DocsAPI working after reopening", () => {
    const editors: { holder: string; config: Record<string, unknown> }[] = [];
    let events: PreviewEvents | null = null;

    class ReusableEditor {
      destroyEditor = vi.fn();
      constructor(holder: string, config: Record<string, unknown>) {
        editors.push({ holder, config });
        events = config.events as PreviewEvents;
      }
    }

    const { unmount } = render(<OnlyOfficePreview entry={controlledPreviewEntry("first-open")} />);
    const script = document.querySelector<HTMLScriptElement>("script[data-onlyoffice-preview]");
    expect(script).not.toBeNull();
    window.DocsAPI = { DocEditor: ReusableEditor };
    fireEvent.load(script!);

    expect(editors).toHaveLength(1);
    act(() => events?.onDocumentReady());
    expect(screen.getByLabelText("原文在线预览")).toBeVisible();

    unmount();

    render(<OnlyOfficePreview entry={controlledPreviewEntry("second-open")} />);
    expect(document.querySelectorAll("script[data-onlyoffice-preview]")).toHaveLength(1);
    expect(editors).toHaveLength(2);
    expect(editors[1].holder).not.toBe(editors[0].holder);
    act(() => events?.onDocumentReady());
    expect(screen.getByLabelText("原文在线预览")).toBeVisible();
  });
});
