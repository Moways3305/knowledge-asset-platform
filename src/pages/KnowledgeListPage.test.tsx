import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../api/http";
import {
  fetchKnowledgeDetail,
  fetchKnowledgeDirectories,
  fetchKnowledgeLibraryProjects,
  fetchKnowledgePage,
  requestOriginalAccess,
  searchKnowledge,
} from "../api/knowledge";
import type {
  KnowledgeCardVM,
  KnowledgeDetailVM,
  KnowledgePageVM,
  KnowledgeQueryParams,
  KnowledgeDirectoryDTO,
} from "../types/knowledge";
import KnowledgeListPage from "./KnowledgeListPage";

const PROJECT_A = "00000000-0000-0000-0000-000000000075";
const PROJECT_B = "00000000-0000-0000-0000-000000000076";

const auth = vi.hoisted(() => ({
  status: "authenticated" as "loading" | "authenticated" | "anonymous" | "error",
  capabilities: {
    isAdmin: false,
    isBoss: false,
    isConsultingDirector: false,
    isBusinessUser: true,
    isGovernance: false,
    hasProject: true,
    isProjectManager: false,
  },
  authMe: {
    userId: "user-safe-id",
    name: "知识顾问",
    email: "not-rendered@example.test",
    companyRoles: ["consultant"],
    isBusinessUser: true,
    canDiscoverL5: false,
    projects: [
      {
        projectId: "00000000-0000-0000-0000-000000000075",
        projectName: "华东交付项目",
        projectRole: "consultant",
      },
      {
        projectId: "00000000-0000-0000-0000-000000000076",
        projectName: "供应链优化项目",
        projectRole: "coach",
      },
    ],
  },
}));

vi.mock("../auth/AuthContext", () => ({
  useAuth: () => ({
    status: auth.status,
    capabilities: auth.capabilities,
    authMe: auth.authMe,
    reload: vi.fn(),
    setAuthMe: vi.fn(),
  }),
}));

vi.mock("../api/knowledge", () => ({
  fetchKnowledgeDetail: vi.fn(),
  fetchKnowledgeDirectories: vi.fn(),
  fetchKnowledgeLibraryProjects: vi.fn(),
  fetchKnowledgePage: vi.fn(),
  requestOriginalAccess: vi.fn(),
  searchKnowledge: vi.fn(),
}));

const restrictedAsset: KnowledgeCardVM = {
  id: "00000000-0000-0000-0000-0000000000a1",
  title: "客户经营诊断方法论",
  scope: "company",
  zone: "asset",
  assetType: "methodology",
  confidentialityLevel: "L4",
  aiAccessLevel: "A3",
  assetStatus: "active",
  visibility: "confidential",
  tags: [],
  summary: "已按当前身份提供的安全摘要，不包含客户敏感原文。",
  projectName: "",
  lifecyclePhase: "",
  confidence: null,
  lastCalledAt: "",
  updatedAt: "2026-07-15",
  access: {
    discovery: true,
    summary: true,
    original: false,
    effectiveSource: "company_role",
    canRequestOriginal: true,
    existingRequestStatus: null,
    existingGrantExpiresAt: null,
    canDelete: false,
    canManageLifecycle: false,
    canRetryIndex: false,
  },
  indexStatus: "indexed",
  parseStatus: null,
  indexErrorMessage: null,
  indexedAt: null,
};

const longProjectAsset: KnowledgeCardVM = {
  ...restrictedAsset,
  id: "00000000-0000-0000-0000-0000000000a2",
  title: "这是一个用于验证表格列不会被超长资产名称撑破的项目交付方法论与实施复盘知识资产标题",
  scope: "project",
  projectName: "华东交付项目",
  assetType: "deliverable",
  confidentialityLevel: "L2",
  access: { ...restrictedAsset.access, original: true },
};

const crossProjectAsset: KnowledgeCardVM = {
  ...restrictedAsset,
  id: "00000000-0000-0000-0000-0000000000a3",
  title: "其他项目客户访谈洞察",
  scope: "project",
  projectName: "北区增长项目",
  summary: "（脱敏）可跨项目共享的访谈摘要。",
  access: {
    ...restrictedAsset.access,
    effectiveSource: "system_rule",
    crossProjectSummary: true,
  },
  indexStatus: null,
};

const crossProjectDetail: KnowledgeDetailVM = {
  ...crossProjectAsset,
  projectId: null,
  maintainerName: "王顾问",
  categoryPath: "项目资料 / 项目复盘",
  directoryPath: "项目库 / 北区增长项目 / 05 项目复盘",
  safeVersion: "V3",
  retrievalAvailable: true,
  qaAvailable: false,
  archivedAt: null,
  archiveReason: null,
  oneLiner: "（脱敏）可跨项目共享的访谈摘要。",
  detailed: "（脱敏）仅包含可共享结论，不包含访谈原文。",
  keyPoints: [],
  currentVersionNo: null,
  indexErrorCode: null,
  canonicalMarkdownStatus: null,
};

function response(
  items: KnowledgeCardVM[] = [restrictedAsset, longProjectAsset],
  overrides: Partial<KnowledgePageVM> = {},
): KnowledgePageVM {
  return {
    items,
    total: items.length,
    page: 1,
    pageSize: 20,
    hasNext: false,
    ...overrides,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

const directories: KnowledgeDirectoryDTO[] = [
  {
    directory_key: "company.methodology",
    name: "01 公司方法论",
    description: "公司级方法资产",
    scope: "company",
    display_path: "公司库 / 01 公司方法论",
    parent_key: null,
    project_id: null,
    project_name: null,
  },
  {
    directory_key: "project.deliverables",
    name: "03 交付成果",
    description: "项目交付成果",
    scope: "project",
    display_path: "项目库 / 华东交付项目 / 03 交付成果",
    parent_key: null,
    project_id: PROJECT_A,
    project_name: "华东交付项目",
  },
  {
    directory_key: "project.deliverables",
    name: "03 交付成果",
    description: "项目交付成果",
    scope: "project",
    display_path: "项目库 / 供应链优化项目 / 03 交付成果",
    parent_key: null,
    project_id: PROJECT_B,
    project_name: "供应链优化项目",
  },
];

function renderPage(entry = "/knowledge?scope=company&directory_key=company.methodology") {
  return render(
    <MemoryRouter initialEntries={[entry]}>
      <KnowledgeListPage />
    </MemoryRouter>,
  );
}

function LocationStateProbe() {
  const location = useLocation();
  return <output aria-label="detail navigation state">{JSON.stringify(location.state)}</output>;
}

function CatalogHistoryProbe() {
  const location = useLocation();
  const navigate = useNavigate();
  return (
    <>
      <output aria-label="catalog location">{`${location.pathname}${location.search}`}</output>
      <button type="button" onClick={() => navigate(-1)}>
        浏览器后退
      </button>
      <button type="button" onClick={() => navigate(1)}>
        浏览器前进
      </button>
    </>
  );
}

describe("KnowledgeListPage reference implementation", () => {
  it("opens semantic source references in a separate tab without discarding the current results", async () => {
    vi.mocked(searchKnowledge).mockResolvedValue({
      query: "参考方法",
      answer: "可复用的安全结论",
      cards: [
        {
          asset_id: restrictedAsset.id,
          title: "参考资料",
          one_liner: "安全说明",
          relevance_score: 0.9,
        },
      ],
      citations: [
        {
          asset_id: restrictedAsset.id,
          citation_order: 1,
          asset_title: "参考资料",
          snippet: "方法出自项目复盘",
          used_access_layer: "summary",
        },
      ],
      scope: "all",
    } as never);
    renderPage("/knowledge?search=global");
    fireEvent.change(await screen.findByLabelText("正文关键词或内容描述"), {
      target: { value: "参考方法" },
    });
    fireEvent.click(screen.getByRole("button", { name: "检索内容" }));
    const reference = await screen.findByRole("link", { name: "参考资料" });
    expect(reference).toHaveAttribute("target", "_blank");
    expect(reference).toHaveAttribute("rel", "noopener noreferrer");
    expect(screen.getByText("可复用的安全结论")).toBeInTheDocument();
    expect(screen.getByText("资料在新标签页打开，当前检索结果会保留。")).toBeInTheDocument();
    const locate = screen.getByRole("button", { name: "查看依据" });
    fireEvent.click(locate);
    expect(screen.getByText("方法出自项目复盘").closest("li")).toHaveFocus();
    fireEvent.click(screen.getByRole("button", { name: "返回对应结果" }));
    expect(locate).toHaveFocus();
    expect(searchKnowledge).toHaveBeenCalledTimes(1);
  });

  it("focuses a newly created directory once and consumes the navigation hint", async () => {
    render(
      <MemoryRouter
        initialEntries={[
          {
            pathname: "/knowledge",
            search: "?scope=company&directory_key=company.methodology",
            state: { createdDirectory: "company.methodology", fromProject: true },
          },
        ]}
      >
        <KnowledgeListPage />
        <LocationStateProbe />
      </MemoryRouter>,
    );
    await waitFor(() =>
      expect(screen.getByRole("heading", { name: "01 公司方法论" })).toHaveFocus(),
    );
    await waitFor(() =>
      expect(screen.getByLabelText("detail navigation state")).toHaveTextContent(
        '{"fromProject":true}',
      ),
    );
  });

  it("restores applied directory filters and pages on browser back and forward", async () => {
    const initial =
      "/knowledge?scope=company&directory_key=company.methodology&keyword=诊断&asset_status=needs_update&page=3";
    vi.mocked(fetchKnowledgePage).mockResolvedValue(response(undefined, { total: 60, page: 3 }));
    render(
      <MemoryRouter initialEntries={[initial]}>
        <KnowledgeListPage />
        <CatalogHistoryProbe />
      </MemoryRouter>,
    );
    await screen.findByText(restrictedAsset.title);
    expect(fetchKnowledgePage).toHaveBeenLastCalledWith(
      expect.objectContaining({
        page: 3,
        keyword: "诊断",
        assetStatus: "needs_update",
        directoryKey: "company.methodology",
      }),
    );
    fireEvent.change(screen.getByLabelText("保密等级"), { target: { value: "L3" } });
    await waitFor(() =>
      expect(fetchKnowledgePage).toHaveBeenLastCalledWith(
        expect.objectContaining({ page: 1, confidentialityLevel: "L3" }),
      ),
    );
    fireEvent.click(screen.getByRole("button", { name: "浏览器后退" }));
    await waitFor(() =>
      expect(fetchKnowledgePage).toHaveBeenLastCalledWith(
        expect.objectContaining({ page: 3, keyword: "诊断", assetStatus: "needs_update" }),
      ),
    );
    expect(screen.getByLabelText("关键词")).toHaveValue("诊断");
    expect(screen.getByLabelText("保密等级")).toHaveValue("");
    expect(screen.getByLabelText("catalog location")).toHaveTextContent(initial);
    fireEvent.click(screen.getByRole("button", { name: "浏览器前进" }));
    await waitFor(() =>
      expect(fetchKnowledgePage).toHaveBeenLastCalledWith(
        expect.objectContaining({ page: 1, confidentialityLevel: "L3" }),
      ),
    );
  });

  it("makes each parent breadcrumb return to its real catalog scope", async () => {
    renderPage(
      `/knowledge?scope=project&project_id=${PROJECT_A}&directory_key=project.deliverables`,
    );
    const path = await screen.findByRole("navigation", { name: "知识资产目录路径" });
    await within(path).findByText("03 交付成果");
    fireEvent.click(within(path).getByRole("button", { name: "华东交付项目" }));
    await waitFor(() => expect(within(path).queryByText("03 交付成果")).not.toBeInTheDocument());
    expect(within(path).getByRole("button", { name: "华东交付项目" })).toHaveAttribute(
      "aria-current",
      "page",
    );
    fireEvent.click(within(path).getByRole("button", { name: "项目库" }));
    await waitFor(() =>
      expect(within(path).queryByRole("button", { name: "华东交付项目" })).not.toBeInTheDocument(),
    );
    fireEvent.click(within(path).getByRole("button", { name: "知识资产库" }));
    expect(await screen.findByRole("button", { name: "全库搜索" })).toHaveAttribute(
      "aria-current",
      "page",
    );
    expect(path).not.toBeInTheDocument();
  });

  it("includes child folders in both search modes only when selected on a parent", async () => {
    const child = {
      ...directories[0],
      directory_key: "company.child",
      parent_key: "company.methodology",
      name: "下级模板",
    };
    vi.mocked(fetchKnowledgeDirectories).mockResolvedValue([...directories, child]);
    renderPage("/knowledge?scope=company&directory_key=company.methodology&page=2");
    const toggle = await screen.findByRole("checkbox", { name: "包含子目录" });
    expect(toggle).not.toBeChecked();
    fireEvent.click(toggle);
    await waitFor(() =>
      expect(fetchKnowledgePage).toHaveBeenLastCalledWith(
        expect.objectContaining({
          directoryKey: "company.methodology",
          includeDescendants: true,
          page: 1,
        }),
      ),
    );
    fireEvent.click(screen.getByRole("button", { name: "正文与摘要" }));
    fireEvent.change(await screen.findByLabelText("正文关键词或内容描述"), {
      target: { value: "方法" },
    });
    fireEvent.click(screen.getByRole("button", { name: "检索内容" }));
    await waitFor(() =>
      expect(searchKnowledge).toHaveBeenLastCalledWith(
        expect.objectContaining({
          filters: expect.objectContaining({
            directory_key: "company.methodology",
            include_descendants: true,
          }),
        }),
        expect.any(AbortSignal),
      ),
    );
    fireEvent.click(screen.getByRole("button", { name: /下级模板/ }));
    expect(screen.queryByRole("checkbox", { name: "包含子目录" })).not.toBeInTheDocument();
  });

  it("opens third-level company folders and retains the parent navigation", async () => {
    const child = {
      ...directories[0],
      directory_key: "company.custom_00000000000000000000000000000001",
      parent_key: "company.methodology",
      name: "战略模板",
      display_path: "公司库 / 01 公司方法论 / 战略模板",
    };
    vi.mocked(fetchKnowledgeDirectories).mockResolvedValue([...directories, child]);
    renderPage();
    const folder = await screen.findByRole("button", { name: /战略模板/ });
    expect(screen.queryByRole("link", { name: "新建三级目录" })).not.toBeInTheDocument();
    fireEvent.click(folder);
    expect(await screen.findByRole("link", { name: "返回上级分类" })).toHaveAttribute(
      "href",
      "/knowledge?scope=company&directory_key=company.methodology",
    );
    await waitFor(() =>
      expect(fetchKnowledgePage).toHaveBeenLastCalledWith(
        expect.objectContaining({ directoryKey: child.directory_key, scope: "company" }),
      ),
    );
  });

  it("does not flatten third-level directories into company root", async () => {
    vi.mocked(fetchKnowledgeDirectories).mockResolvedValue([
      ...directories,
      {
        ...directories[0],
        directory_key: "company.custom_00000000000000000000000000000001",
        parent_key: "company.methodology",
        name: "战略模板",
      },
    ]);
    renderPage("/knowledge?scope=company");
    await screen.findByRole("button", { name: /01 公司方法论/ });
    expect(screen.queryByRole("button", { name: /战略模板/ })).not.toBeInTheDocument();
  });
  beforeEach(() => {
    vi.clearAllMocks();
    auth.status = "authenticated";
    auth.capabilities.isAdmin = false;
    auth.capabilities.isBusinessUser = true;
    auth.capabilities.hasProject = true;
    auth.authMe.isBusinessUser = true;
    auth.authMe.projects = [
      { projectId: PROJECT_A, projectName: "华东交付项目", projectRole: "consultant" },
      { projectId: PROJECT_B, projectName: "供应链优化项目", projectRole: "coach" },
    ];
    vi.mocked(fetchKnowledgePage).mockResolvedValue(response());
    vi.mocked(fetchKnowledgeDirectories).mockResolvedValue(directories);
    vi.mocked(fetchKnowledgeLibraryProjects).mockResolvedValue([
      {
        project_id: PROJECT_A,
        name: "华东交付项目",
        status: "active",
        access_mode: "member",
        access_label: "可查看资料",
      },
      {
        project_id: PROJECT_B,
        name: "供应链优化项目",
        status: "active",
        access_mode: "summary_visible",
        access_label: "摘要可见",
      },
    ]);
    vi.mocked(fetchKnowledgeDetail).mockResolvedValue(crossProjectDetail);
    vi.mocked(requestOriginalAccess).mockResolvedValue({
      status: "created",
      message: "created",
      request: null,
      grant: null,
    });
    vi.mocked(searchKnowledge).mockResolvedValue({
      intent: "search",
      cards: [],
      answer: null,
      citations: [],
      original: null,
      trace_id: null,
    });
  });

  it("keeps the project entry and deep link on catalog failure and retries in place", async () => {
    vi.mocked(fetchKnowledgeLibraryProjects).mockRejectedValueOnce(new Error("offline"));
    const entry = `/knowledge?scope=project&project_id=${PROJECT_B}&directory_key=project.deliverables`;
    render(
      <MemoryRouter initialEntries={[entry]}>
        <KnowledgeListPage />
        <CatalogHistoryProbe />
      </MemoryRouter>,
    );
    await screen.findByText("项目列表暂时无法加载，当前路径已保留。");
    expect(
      within(screen.getByRole("navigation", { name: "资料范围" })).getByRole("button", {
        name: "项目库",
      }),
    ).toBeInTheDocument();
    expect(screen.getByLabelText("catalog location")).toHaveTextContent(entry);
    fireEvent.click(screen.getByRole("button", { name: "重新加载项目" }));
    await waitFor(() =>
      expect(screen.queryByText("项目列表暂时无法加载，当前路径已保留。")).not.toBeInTheDocument(),
    );
    expect(await screen.findByText(restrictedAsset.title)).toBeInTheDocument();
    expect(screen.getByLabelText("catalog location")).toHaveTextContent(entry);
    expect(fetchKnowledgePage).toHaveBeenLastCalledWith(
      expect.objectContaining({ projectId: PROJECT_B, directoryKey: "project.deliverables" }),
    );
  });

  it("keeps the project library entry when no projects are available", async () => {
    vi.mocked(fetchKnowledgeLibraryProjects).mockResolvedValueOnce([]);
    renderPage("/knowledge?scope=project");
    await waitFor(() =>
      expect(screen.queryByText("正在读取可进入的项目…")).not.toBeInTheDocument(),
    );
    expect(
      within(screen.getByRole("navigation", { name: "资料范围" })).getByRole("button", {
        name: "项目库",
      }),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "公司库" })).toBeInTheDocument();
  });

  it("loads one server page without the former three-scope fan-out", async () => {
    renderPage();

    expect(await screen.findByText(restrictedAsset.title)).toBeInTheDocument();
    expect(fetchKnowledgePage).toHaveBeenCalledTimes(1);
    expect(fetchKnowledgePage).toHaveBeenCalledWith({
      page: 1,
      pageSize: 20,
      sortBy: "updated_at",
      sortDirection: "desc",
      includeArchived: false,
      scope: "company",
      directoryKey: "company.methodology",
    });
    expect(screen.getByRole("link", { name: "上传资产" })).toHaveAttribute("href", "/upload");
    expect(screen.queryByText(/运营洞察|新建项目知识库/)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "标题与标签" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(screen.getByRole("button", { name: "正文与摘要" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /删除|预览|下载/ })).not.toBeInTheDocument();
  });

  it("opens the search workspace directly without automatically retrieving across directories", async () => {
    renderPage("/knowledge");

    expect(await screen.findByRole("button", { name: /公司库/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /项目库/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /个人库/ })).toBeInTheDocument();
    expect(fetchKnowledgeDirectories).toHaveBeenCalled();
    expect(fetchKnowledgePage).not.toHaveBeenCalled();
    expect(screen.queryByRole("table", { name: "知识资产列表" })).not.toBeInTheDocument();
    expect(screen.getByLabelText("正文关键词或内容描述")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "检索内容" })).toBeDisabled();
    expect(searchKnowledge).not.toHaveBeenCalled();
  });

  it("keeps scope and directory navigation beside the selected directory results", async () => {
    renderPage();
    await screen.findByText(restrictedAsset.title);
    const scopeNavigation = screen.getByRole("navigation", { name: "资料范围" });
    expect(within(scopeNavigation).getByRole("button", { name: "公司库" })).toHaveAttribute(
      "aria-current",
      "page",
    );
    expect(within(scopeNavigation).getByRole("button", { name: "个人库" })).toBeEnabled();
    const directoryNavigation = screen.getByRole("navigation", { name: "知识目录" });
    expect(
      within(directoryNavigation).getByRole("button", { name: "01 公司方法论" }),
    ).toHaveAttribute("aria-current", "page");

    fireEvent.click(within(scopeNavigation).getByRole("button", { name: "全库搜索" }));
    expect(await screen.findByLabelText("正文关键词或内容描述")).toBeInTheDocument();
    expect(screen.queryByRole("table", { name: "知识资产列表" })).not.toBeInTheDocument();
    expect(searchKnowledge).not.toHaveBeenCalled();
    expect(screen.getByRole("navigation", { name: "资料范围" })).toBeInTheDocument();
  });

  it("shows a directory failure separately from an empty catalog and retries without broadening scope", async () => {
    vi.mocked(fetchKnowledgeDirectories).mockRejectedValueOnce(new Error("upstream detail"));
    renderPage("/knowledge?scope=company");

    expect(await screen.findByText("目录暂时无法加载，请重试。")).toBeInTheDocument();
    expect(screen.queryByText("当前范围暂无可进入的目录。")).not.toBeInTheDocument();
    expect(screen.queryByText("upstream detail")).not.toBeInTheDocument();
    expect(fetchKnowledgePage).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "重新加载目录" }));

    expect(await screen.findByRole("button", { name: "01 公司方法论" })).toBeInTheDocument();
    expect(fetchKnowledgeDirectories).toHaveBeenLastCalledWith({
      scope: "company",
      projectId: undefined,
    });
    expect(fetchKnowledgePage).not.toHaveBeenCalled();
  });

  it.each([
    {
      entry: "/knowledge?scope=company&directory_key=company.methodology",
      scope: "company",
      projectId: undefined,
      directoryKey: "company.methodology",
    },
    {
      entry: `/knowledge?scope=project&project_id=${PROJECT_B}&directory_key=project.deliverables`,
      scope: "project",
      projectId: PROJECT_B,
      directoryKey: "project.deliverables",
    },
  ])(
    "retains the $scope directory deep link after a temporary failure and retries in place",
    async ({ entry, scope, projectId, directoryKey }) => {
      vi.mocked(fetchKnowledgeDirectories).mockRejectedValueOnce(
        new ApiError(503, "upstream detail"),
      );
      render(
        <MemoryRouter initialEntries={[entry]}>
          <KnowledgeListPage />
          <CatalogHistoryProbe />
        </MemoryRouter>,
      );

      expect(await screen.findByText("目录暂时无法加载，请重试。")).toBeInTheDocument();
      expect(screen.getByLabelText("catalog location")).toHaveTextContent(entry);
      expect(fetchKnowledgePage).not.toHaveBeenCalled();
      expect(searchKnowledge).not.toHaveBeenCalled();
      expect(screen.queryByText("upstream detail")).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "重新加载目录" }));

      expect(await screen.findByText(restrictedAsset.title)).toBeInTheDocument();
      expect(screen.getByLabelText("catalog location")).toHaveTextContent(entry);
      expect(fetchKnowledgeDirectories).toHaveBeenLastCalledWith({ scope, projectId });
      expect(fetchKnowledgePage).toHaveBeenCalledTimes(1);
      expect(fetchKnowledgePage).toHaveBeenLastCalledWith(
        expect.objectContaining({ scope, directoryKey, ...(projectId ? { projectId } : {}) }),
      );
      expect(screen.queryByText("目录暂时无法加载，请重试。")).not.toBeInTheDocument();
    },
  );

  it.each([401, 403, 404])(
    "leaves the directory deep link after a definitive %s response",
    async (statusCode) => {
      vi.mocked(fetchKnowledgeDirectories).mockRejectedValueOnce(
        new ApiError(statusCode, "denied detail"),
      );
      render(
        <MemoryRouter
          initialEntries={["/knowledge?scope=company&directory_key=company.methodology"]}
        >
          <KnowledgeListPage />
          <CatalogHistoryProbe />
        </MemoryRouter>,
      );

      await waitFor(() =>
        expect(screen.getByLabelText("catalog location")).toHaveTextContent(/^\/knowledge$/),
      );
      expect(fetchKnowledgePage).not.toHaveBeenCalled();
      expect(searchKnowledge).not.toHaveBeenCalled();
      expect(screen.queryByText("denied detail")).not.toBeInTheDocument();
    },
  );

  it("keeps the list query when switching search modes and does not retrieve until submitted", async () => {
    renderPage();
    await screen.findByText(restrictedAsset.title);
    fireEvent.change(screen.getByLabelText("关键词"), { target: { value: "交付方法" } });
    fireEvent.click(screen.getByRole("button", { name: "搜索" }));
    fireEvent.click(screen.getByRole("button", { name: "正文与摘要" }));
    expect(screen.getByLabelText("正文关键词或内容描述")).toBeInTheDocument();
    expect(screen.queryByRole("table", { name: "知识资产列表" })).not.toBeInTheDocument();
    expect(searchKnowledge).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "标题与标签" }));
    expect(screen.getByLabelText("关键词")).toHaveValue("交付方法");
    expect(await screen.findByRole("table", { name: "知识资产列表" })).toBeInTheDocument();
  });

  it("aborts and discards a content-search response after leaving its directory", async () => {
    let resolveSearch!: (result: Awaited<ReturnType<typeof searchKnowledge>>) => void;
    vi.mocked(searchKnowledge).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveSearch = resolve;
        }),
    );
    renderPage();
    await screen.findByText(restrictedAsset.title);
    fireEvent.click(screen.getByRole("button", { name: "正文与摘要" }));
    fireEvent.change(screen.getByLabelText("正文关键词或内容描述"), {
      target: { value: "唯一正文编号" },
    });
    fireEvent.click(screen.getByRole("button", { name: "检索内容" }));
    const signal = vi.mocked(searchKnowledge).mock.calls[0][1]!;
    expect(signal.aborted).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "知识资产库" }));
    expect(signal.aborted).toBe(true);
    await act(async () =>
      resolveSearch({
        intent: "search",
        cards: [],
        answer: "旧目录检索结果",
        citations: [],
        original: null,
        trace_id: null,
      }),
    );
    fireEvent.click(await screen.findByRole("button", { name: /公司库/ }));
    fireEvent.click(await screen.findByRole("button", { name: /01 公司方法论/ }));
    fireEvent.click(await screen.findByRole("button", { name: "正文与摘要" }));
    expect(screen.queryByText("旧目录检索结果")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "检索内容" })).toBeEnabled();
  });

  it.each(["unmount", "mode"])(
    "aborts content search on %s without showing an error",
    async (exit) => {
      vi.mocked(searchKnowledge).mockImplementationOnce(
        (_input, signal) =>
          new Promise((_resolve, reject) => {
            signal?.addEventListener("abort", () =>
              reject(new DOMException("Aborted", "AbortError")),
            );
          }),
      );
      const page = renderPage();
      await screen.findByText(restrictedAsset.title);
      fireEvent.click(screen.getByRole("button", { name: "正文与摘要" }));
      fireEvent.change(screen.getByLabelText("正文关键词或内容描述"), {
        target: { value: "合成检索" },
      });
      fireEvent.click(screen.getByRole("button", { name: "检索内容" }));
      const signal = vi.mocked(searchKnowledge).mock.calls[0][1]!;
      if (exit === "unmount") page.unmount();
      else fireEvent.click(screen.getByRole("button", { name: "标题与标签" }));
      await waitFor(() => expect(signal.aborted).toBe(true));
      expect(screen.queryByText("内容检索暂时无法完成，请重试。")).not.toBeInTheDocument();
    },
  );

  it.each([
    [503, "search_busy", "检索服务繁忙，请稍后重试。"],
    [504, "search_timeout", "检索处理超时，请稍后重试。"],
  ])("shows a safe %s message without automatic retry", async (status, reason, message) => {
    vi.mocked(searchKnowledge).mockRejectedValueOnce(
      new ApiError(Number(status), "private upstream", String(reason)),
    );
    renderPage("/knowledge");
    await screen.findByLabelText("正文关键词或内容描述");
    fireEvent.change(screen.getByLabelText("正文关键词或内容描述"), {
      target: { value: "合成检索" },
    });
    fireEvent.click(screen.getByRole("button", { name: "检索内容" }));
    expect(await screen.findByText(String(message))).toBeInTheDocument();
    expect(screen.queryByText("private upstream")).not.toBeInTheDocument();
    expect(searchKnowledge).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "检索内容" })).toBeEnabled();
  });

  it("searches all visible scopes only after the user submits the home search", async () => {
    renderPage("/knowledge");
    await screen.findByLabelText("正文关键词或内容描述");
    expect(screen.getByRole("heading", { name: "全库搜索" })).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText("正文关键词或内容描述"), {
      target: { value: "跨目录方法" },
    });
    fireEvent.click(screen.getByRole("button", { name: "检索内容" }));
    await waitFor(() =>
      expect(searchKnowledge).toHaveBeenCalledWith(
        {
          query: "跨目录方法",
          scope: "all",
          intent: "search",
          filters: {
            include_archived: false,
            directory_key: undefined,
            project_id: undefined,
          },
        },
        expect.any(AbortSignal),
      ),
    );
    expect(fetchKnowledgePage).not.toHaveBeenCalled();
  });

  it("sends keyword and every governed filter to the server using real projects", async () => {
    renderPage();
    await screen.findByText(restrictedAsset.title);

    fireEvent.change(screen.getByLabelText("关键词"), { target: { value: "  供应链  " } });
    fireEvent.click(screen.getByRole("button", { name: "搜索" }));
    await waitFor(() =>
      expect(fetchKnowledgePage).toHaveBeenLastCalledWith(
        expect.objectContaining({ keyword: "供应链", page: 1 }),
      ),
    );

    fireEvent.click(screen.getByRole("button", { name: "知识资产库" }));
    fireEvent.click(await screen.findByRole("button", { name: /项目库/ }));
    fireEvent.click(await screen.findByRole("button", { name: /供应链优化项目/ }));
    fireEvent.click(await screen.findByRole("button", { name: /03 交付成果/ }));
    fireEvent.change(screen.getByLabelText("资产状态"), { target: { value: "needs_update" } });
    fireEvent.change(screen.getByLabelText("保密等级"), { target: { value: "L3" } });
    expect(screen.queryByRole("checkbox", { name: "包含归档" })).not.toBeInTheDocument();

    await waitFor(() =>
      expect(fetchKnowledgePage).toHaveBeenLastCalledWith({
        page: 1,
        pageSize: 20,
        keyword: "供应链",
        scope: "project",
        projectId: PROJECT_B,
        assetStatus: "needs_update",
        confidentialityLevel: "L3",
        directoryKey: "project.deliverables",
        sortBy: "updated_at",
        sortDirection: "desc",
        includeArchived: false,
      }),
    );

    fireEvent.click(screen.getByRole("button", { name: "重置" }));
    await waitFor(() =>
      expect(fetchKnowledgePage).toHaveBeenLastCalledWith({
        page: 1,
        pageSize: 20,
        sortBy: "updated_at",
        sortDirection: "desc",
        includeArchived: false,
        scope: "project",
        projectId: PROJECT_B,
        directoryKey: "project.deliverables",
      }),
    );
    expect(screen.getByLabelText("关键词")).toHaveValue("");
    expect(screen.getByRole("navigation", { name: "知识资产目录路径" })).toHaveTextContent(
      "供应链优化项目",
    );
  });

  it("keeps advanced filters active when their mobile controls are collapsed", async () => {
    renderPage();
    await screen.findByText(restrictedAsset.title);
    const toggle = screen.getByRole("button", { name: /^筛选$/ });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(toggle);
    fireEvent.change(screen.getByLabelText("资产状态"), { target: { value: "needs_update" } });
    fireEvent.change(screen.getByLabelText("保密等级"), { target: { value: "L3" } });
    expect(screen.queryByRole("checkbox", { name: "包含归档" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /^筛选 \(2\)$/ }));
    expect(toggle).toHaveAttribute("aria-expanded", "false");

    fireEvent.change(screen.getByLabelText("关键词"), { target: { value: "供应链" } });
    fireEvent.click(screen.getByRole("button", { name: /^搜索$/ }));
    await waitFor(() =>
      expect(fetchKnowledgePage).toHaveBeenLastCalledWith(
        expect.objectContaining({
          keyword: "供应链",
          scope: "company",
          directoryKey: "company.methodology",
          assetStatus: "needs_update",
          confidentialityLevel: "L3",
          includeArchived: false,
        }),
      ),
    );
    expect(screen.getByLabelText("当前生效范围与筛选")).toHaveTextContent("保密：L3");
    fireEvent.click(toggle);
    expect(screen.getByLabelText("资产状态")).toHaveValue("needs_update");
    expect(screen.getByLabelText("保密等级")).toHaveValue("L3");
    expect(screen.queryByRole("checkbox", { name: "包含归档" })).toBeNull();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /^重置$/ }));
    });
    expect(toggle).toHaveTextContent("筛选");
    expect(toggle).not.toHaveTextContent("(3)");
  });

  it("still loads cross-project summaries when the identity has no active project relationship", async () => {
    auth.authMe.projects = [];
    auth.capabilities.hasProject = false;
    vi.mocked(fetchKnowledgeDirectories).mockResolvedValue(
      directories.filter((item) => item.scope !== "project"),
    );
    vi.mocked(fetchKnowledgeLibraryProjects).mockResolvedValue([
      {
        project_id: PROJECT_B,
        name: "供应链优化项目",
        status: "active",
        access_mode: "summary_visible",
        access_label: "摘要可见",
      },
      {
        project_id: "00000000-0000-0000-0000-000000000077",
        name: "空项目",
        status: "active",
        access_mode: "summary_visible",
        access_label: "摘要可见",
      },
    ]);
    renderPage("/knowledge");
    expect(await screen.findByRole("button", { name: /公司库/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /项目库/ })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /项目库/ }));
    expect(await screen.findByRole("button", { name: /供应链优化项目/ })).toHaveTextContent(
      "摘要可见",
    );
    expect(screen.getByRole("button", { name: /空项目/ })).toHaveTextContent("摘要可见");
    expect(fetchKnowledgeLibraryProjects).toHaveBeenCalledTimes(1);
    expect(fetchKnowledgePage).not.toHaveBeenCalled();
  });

  it("fails closed when a project directory URL is not returned by the governed catalog", async () => {
    auth.authMe.projects = [
      { projectId: PROJECT_A, projectName: "华东交付项目", projectRole: "consultant" },
    ];

    renderPage(
      "/knowledge?scope=project&project_id=00000000-0000-0000-0000-0000000000ff&directory_key=project.deliverables",
    );

    await waitFor(() => expect(fetchKnowledgeDirectories).toHaveBeenLastCalledWith({}));
    await waitFor(() =>
      expect(screen.queryByText("正在读取可进入的目录…")).not.toBeInTheDocument(),
    );
    const scopes = within(screen.getByRole("navigation", { name: "资料范围" }));
    expect(scopes.getByRole("button", { name: /公司库/ })).toBeInTheDocument();
    expect(scopes.getByRole("button", { name: /项目库/ })).toBeInTheDocument();
    expect(scopes.getByRole("button", { name: /个人库/ })).toBeInTheDocument();
    expect(fetchKnowledgeDirectories).toHaveBeenLastCalledWith({});
    expect(fetchKnowledgePage).not.toHaveBeenCalled();
    expect(screen.queryByText("供应链优化项目")).not.toBeInTheDocument();
    expect(screen.queryByText("03 交付成果")).not.toBeInTheDocument();
  });

  it("restores a cross-project directory URL when the governed catalog returns it", async () => {
    auth.authMe.projects = [
      { projectId: PROJECT_A, projectName: "华东交付项目", projectRole: "consultant" },
    ];
    renderPage(
      `/knowledge?scope=project&project_id=${PROJECT_B}&directory_key=project.deliverables`,
    );

    expect(await screen.findByText(restrictedAsset.title)).toBeInTheDocument();
    expect(fetchKnowledgeDirectories).toHaveBeenCalledWith({
      scope: "project",
      projectId: PROJECT_B,
    });
    expect(fetchKnowledgePage).toHaveBeenCalledWith(
      expect.objectContaining({
        scope: "project",
        projectId: PROJECT_B,
        directoryKey: "project.deliverables",
      }),
    );
    expect(screen.getByRole("navigation", { name: "知识资产目录路径" })).toHaveTextContent(
      "供应链优化项目",
    );
  });

  it("accepts a direct active cross-project folder URL even when no directory is selected", async () => {
    auth.authMe.projects = [];
    renderPage(`/knowledge?scope=project&project_id=${PROJECT_B}`);

    expect(await screen.findByRole("button", { name: /03 交付成果/ })).toBeInTheDocument();
    expect(fetchKnowledgeDirectories).toHaveBeenCalledWith({
      scope: "project",
      projectId: PROJECT_B,
    });
    expect(screen.getByRole("navigation", { name: "知识资产目录路径" })).toHaveTextContent(
      "供应链优化项目",
    );
    expect(fetchKnowledgePage).not.toHaveBeenCalled();
  });

  it("exposes the neutral unclassified folder for a cross-project catalog entry", async () => {
    vi.mocked(fetchKnowledgeDirectories).mockResolvedValue([
      ...directories,
      {
        directory_key: "project.unclassified",
        name: "未分类 / 待治理",
        description: "尚未映射正式目录的可见资料",
        scope: "project",
        display_path: "项目库 / 供应链优化项目 / 未分类 / 待治理",
        parent_key: null,
        project_id: PROJECT_B,
        project_name: "供应链优化项目",
      },
    ]);
    vi.mocked(fetchKnowledgePage).mockResolvedValue(response([]));
    renderPage(`/knowledge?scope=project&project_id=${PROJECT_B}`);

    fireEvent.click(await screen.findByRole("button", { name: /未分类 \/ 待治理/ }));
    await waitFor(() =>
      expect(fetchKnowledgePage).toHaveBeenCalledWith(
        expect.objectContaining({
          scope: "project",
          projectId: PROJECT_B,
          directoryKey: "project.unclassified",
        }),
      ),
    );
    expect(await screen.findByText("暂无可复用资料")).toBeInTheDocument();
  });

  it("keeps project and directory navigation stable across browser back and forward", async () => {
    render(
      <MemoryRouter initialEntries={["/knowledge"]}>
        <KnowledgeListPage />
        <CatalogHistoryProbe />
      </MemoryRouter>,
    );

    fireEvent.click(await screen.findByRole("button", { name: /项目库/ }));
    fireEvent.click(await screen.findByRole("button", { name: /供应链优化项目/ }));
    fireEvent.click(await screen.findByRole("button", { name: /03 交付成果/ }));
    const selectedDirectory = new URL(
      screen.getByLabelText("catalog location").textContent!,
      "https://kap.test",
    );
    expect(Object.fromEntries(selectedDirectory.searchParams)).toEqual({
      scope: "project",
      directory_key: "project.deliverables",
      project_id: PROJECT_B,
    });

    fireEvent.click(screen.getByRole("button", { name: "浏览器后退" }));
    expect(await screen.findByRole("button", { name: /03 交付成果/ })).toBeInTheDocument();
    expect(screen.getByLabelText("catalog location")).toHaveTextContent(
      `scope=project&project_id=${PROJECT_B}`,
    );

    fireEvent.click(screen.getByRole("button", { name: "浏览器前进" }));
    expect(await screen.findByRole("navigation", { name: "知识资产目录路径" })).toHaveTextContent(
      "03 交付成果",
    );
  });

  it("returns a project directory URL without a project id to the knowledge root", async () => {
    renderPage("/knowledge?scope=project&directory_key=project.deliverables");

    await waitFor(() =>
      expect(screen.queryByText("正在读取可进入的目录…")).not.toBeInTheDocument(),
    );
    expect(screen.getByRole("button", { name: /公司库/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /项目库/ })).toBeInTheDocument();
    expect(screen.queryByText("03 交付成果")).not.toBeInTheDocument();
    expect(fetchKnowledgePage).not.toHaveBeenCalled();
  });

  it.each([
    ["company", "personal.learning_notes"],
    ["personal", "company.methodology"],
    ["company", "project.deliverables"],
  ])(
    "returns a %s scope URL with a mismatched %s directory to the knowledge root",
    async (urlScope, directoryKey) => {
      renderPage(`/knowledge?scope=${urlScope}&directory_key=${directoryKey}`);

      await waitFor(() => expect(fetchKnowledgeDirectories).toHaveBeenLastCalledWith({}));
      await waitFor(() =>
        expect(screen.queryByText("正在读取可进入的目录…")).not.toBeInTheDocument(),
      );
      expect(screen.getByRole("button", { name: /公司库/ })).toBeInTheDocument();
      expect(screen.getByRole("button", { name: /项目库/ })).toBeInTheDocument();
      expect(screen.getByRole("button", { name: /个人库/ })).toBeInTheDocument();
      expect(fetchKnowledgeDirectories).toHaveBeenLastCalledWith({});
      expect(fetchKnowledgePage).not.toHaveBeenCalled();
      expect(screen.queryByText("03 交付成果")).not.toBeInTheDocument();
    },
  );

  it.each([
    ["company", "company.retired"],
    ["personal", "personal.unknown"],
    ["project", "project.unknown"],
  ])(
    "returns a valid %s scope URL with missing directory %s to the knowledge root",
    async (urlScope, directoryKey) => {
      const projectContext = urlScope === "project" ? `&project_id=${PROJECT_A}` : "";
      renderPage(`/knowledge?scope=${urlScope}${projectContext}&directory_key=${directoryKey}`);

      await waitFor(() => expect(fetchKnowledgeDirectories).toHaveBeenLastCalledWith({}));
      await waitFor(() =>
        expect(screen.queryByText("正在读取可进入的目录…")).not.toBeInTheDocument(),
      );
      expect(screen.getByRole("button", { name: /公司库/ })).toBeInTheDocument();
      expect(screen.getByRole("button", { name: /项目库/ })).toBeInTheDocument();
      expect(screen.getByRole("button", { name: /个人库/ })).toBeInTheDocument();
      expect(fetchKnowledgePage).not.toHaveBeenCalled();
      expect(screen.queryByText(directoryKey)).not.toBeInTheDocument();
    },
  );

  it("keeps the directory return context when an opened original leaves the summary drawer", async () => {
    const user = userEvent.setup();
    vi.mocked(fetchKnowledgePage).mockResolvedValue(response([crossProjectAsset]));
    vi.mocked(fetchKnowledgeDetail).mockResolvedValue({
      ...crossProjectDetail,
      access: { ...crossProjectDetail.access, original: true },
    });
    render(
      <MemoryRouter initialEntries={["/knowledge?scope=company&directory_key=company.methodology"]}>
        <Routes>
          <Route path="/knowledge" element={<KnowledgeListPage />} />
          <Route path="/knowledge/:assetId" element={<LocationStateProbe />} />
        </Routes>
      </MemoryRouter>,
    );

    await user.click(
      await screen.findByRole("button", {
        name: `查看《${crossProjectAsset.title}》安全摘要`,
      }),
    );
    await user.click(await screen.findByRole("link", { name: "原文访问已开放，查看详情" }));

    expect(screen.getByLabelText("detail navigation state")).toHaveTextContent(
      '"backTo":"/knowledge?scope=company&directory_key=company.methodology"',
    );
    expect(screen.getByLabelText("detail navigation state")).toHaveTextContent(
      '"source":"directory"',
    );
  });

  it("shows safe summaries and an honest original restriction without management actions", async () => {
    renderPage();

    expect(await screen.findAllByText(restrictedAsset.summary)).toHaveLength(2);
    expect(screen.getByText("可查看摘要，原文受限")).toBeInTheDocument();
    expect(screen.getByText(longProjectAsset.title)).toBeInTheDocument();
    expect(screen.getByText("可查看摘要与原文")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "打开详情" })).toHaveAttribute(
      "href",
      `/knowledge/${longProjectAsset.id}`,
    );
    expect(screen.getByRole("button", { name: "查看摘要" })).toBeInTheDocument();
    const titleLink = screen.getByRole("button", {
      name: `快速查看《${restrictedAsset.title}》`,
    });
    titleLink.focus();
    expect(titleLink).toHaveFocus();
    expect(screen.queryByText(restrictedAsset.id)).not.toBeInTheDocument();
    expect(screen.queryByText(/storage_ref|WeKnora|token/i)).not.toBeInTheDocument();
  });

  it.each(["company", "project", "personal"] as const)(
    "opens the same drawer for %s assets without leaving the list",
    async (scope) => {
      const asset = { ...restrictedAsset, scope };
      vi.mocked(fetchKnowledgePage).mockResolvedValue(response([asset]));
      vi.mocked(fetchKnowledgeDetail).mockResolvedValue({
        ...crossProjectDetail,
        ...asset,
        oneLiner: "",
        detailed: "",
        summaryStatus: "safe_pending",
      });
      const user = userEvent.setup();
      renderPage();
      await user.click(await screen.findByRole("button", { name: `快速查看《${asset.title}》` }));
      const drawer = await screen.findByRole("dialog", { name: asset.title });
      expect(drawer).toHaveTextContent("安全摘要待处理");
      expect(drawer).toHaveTextContent(
        scope === "company" ? "公司知识" : scope === "personal" ? "个人知识" : "项目知识",
      );
      expect(drawer).not.toHaveTextContent("其他项目 · 摘要可见");
      expect(within(drawer).queryByRole("link", { name: "打开完整详情" })).not.toBeInTheDocument();
      await user.click(within(drawer).getByRole("button", { name: "关闭详情" }));
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      expect(
        screen.getByRole("button", { name: `快速查看《${asset.title}》` }),
      ).toBeInTheDocument();
      expect(fetchKnowledgePage).toHaveBeenCalledTimes(1);
    },
  );

  it("ignores a late detail response after closing and opening another asset", async () => {
    let resolveFirst!: (detail: KnowledgeDetailVM) => void;
    vi.mocked(fetchKnowledgeDetail)
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirst = resolve;
          }),
      )
      .mockResolvedValueOnce({ ...crossProjectDetail, ...longProjectAsset });
    const user = userEvent.setup();
    renderPage();
    await user.click(
      await screen.findByRole("button", { name: `快速查看《${restrictedAsset.title}》` }),
    );
    await user.click(screen.getByRole("button", { name: "关闭详情" }));
    await user.click(screen.getByRole("button", { name: `快速查看《${longProjectAsset.title}》` }));
    const drawer = await screen.findByRole("dialog", { name: longProjectAsset.title });
    expect(within(drawer).getByRole("link", { name: "打开完整详情" })).toHaveAttribute(
      "href",
      `/knowledge/${longProjectAsset.id}`,
    );
    await act(async () => resolveFirst({ ...crossProjectDetail, ...restrictedAsset }));
    expect(screen.getByRole("dialog", { name: longProjectAsset.title })).toBeInTheDocument();
  });

  it("opens a cross-project summary drawer and submits an honest original request", async () => {
    const user = userEvent.setup();
    vi.mocked(fetchKnowledgePage).mockResolvedValue(response([crossProjectAsset]));
    vi.mocked(fetchKnowledgeDetail)
      .mockResolvedValueOnce(crossProjectDetail)
      .mockResolvedValueOnce({
        ...crossProjectDetail,
        access: {
          ...crossProjectDetail.access,
          canRequestOriginal: false,
          existingRequestStatus: "pending",
        },
      });
    renderPage();

    expect(await screen.findByText("其他项目 · 摘要可见")).toBeInTheDocument();
    const titleButton = screen.getByRole("button", {
      name: `查看《${crossProjectAsset.title}》安全摘要`,
    });
    titleButton.focus();
    expect(titleButton).toHaveFocus();
    await user.keyboard("{Enter}");

    expect(
      await screen.findByRole("dialog", { name: crossProjectAsset.title }),
    ).toBeInTheDocument();
    expect(screen.getByText(crossProjectDetail.detailed)).toBeInTheDocument();
    expect(screen.getByText(/不授予项目空间权限/)).toBeInTheDocument();
    expect(screen.getByText("王顾问")).toBeInTheDocument();
    expect(screen.getByText("项目库 / 北区增长项目 / 05 项目复盘")).toBeInTheDocument();
    expect(screen.getByText("问答不可用 · 检索可用")).toBeInTheDocument();
    expect(screen.queryByText(/Markdown|WeKnora|storage_ref/)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "申请原文" }));
    expect(screen.getByRole("dialog", { name: "申请原文" })).toBeInTheDocument();
    expect(requestOriginalAccess).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "提交申请" }));
    await waitFor(() =>
      expect(requestOriginalAccess).toHaveBeenCalledWith(crossProjectAsset.id, undefined),
    );
    expect(await screen.findAllByText(/已提交原文访问申请/)).not.toHaveLength(0);
    expect(screen.getByRole("link", { name: "原文申请审批中" })).toHaveAttribute(
      "href",
      "/original-access?box=mine",
    );
  });

  it("cancels the request modal without side effects and keeps semantic empty distinct", async () => {
    vi.mocked(fetchKnowledgePage).mockResolvedValue(response([restrictedAsset]));
    renderPage();
    await screen.findByText(restrictedAsset.title);

    fireEvent.click(screen.getByRole("button", { name: "为什么？" }));
    expect(await screen.findByRole("dialog", { name: "为什么是这个访问状态" })).toHaveTextContent(
      "原文需要逐项申请",
    );
    fireEvent.click(screen.getByRole("button", { name: "申请原文" }));
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(requestOriginalAccess).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "正文与摘要" }));
    expect(screen.queryByRole("table", { name: "知识资产列表" })).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("正文关键词或内容描述"), {
      target: { value: "项目复盘方法" },
    });
    fireEvent.click(screen.getByRole("button", { name: "检索内容" }));
    await waitFor(() =>
      expect(searchKnowledge).toHaveBeenCalledWith(
        {
          query: "项目复盘方法",
          scope: "company",
          intent: "search",
          filters: {
            include_archived: false,
            directory_key: "company.methodology",
            project_id: null,
          },
        },
        expect.any(AbortSignal),
      ),
    );
    expect(await screen.findByText("当前检索没有匹配结果")).toBeInTheDocument();
    expect(screen.queryByText("当前条件没有匹配资料")).not.toBeInTheDocument();
  });

  it("shows a safe empty state when no cross-project summary is available", async () => {
    vi.mocked(fetchKnowledgePage).mockResolvedValue(
      response([{ ...crossProjectAsset, summary: "" }]),
    );
    vi.mocked(fetchKnowledgeDetail).mockResolvedValue({
      ...crossProjectDetail,
      summary: "",
      oneLiner: "",
      detailed: "",
    });
    renderPage();

    expect(await screen.findByText("暂无可共享摘要")).toBeInTheDocument();
    fireEvent.click(
      screen.getByRole("button", { name: `查看《${crossProjectAsset.title}》安全摘要` }),
    );
    expect(await screen.findByRole("dialog", { name: crossProjectAsset.title })).toHaveTextContent(
      "安全摘要待处理",
    );
    expect(screen.getByRole("button", { name: "申请原文" })).toBeInTheDocument();
  });

  it("keeps a pure administrator out of the business list without revealing counts", async () => {
    auth.capabilities.isAdmin = true;
    auth.capabilities.isBusinessUser = false;
    auth.authMe.isBusinessUser = false;
    auth.authMe.projects = [];
    renderPage();

    expect(await screen.findByText("当前身份不浏览业务知识")).toBeInTheDocument();
    expect(screen.getByText(/不显示任何业务知识资产或资产数量/)).toBeInTheDocument();
    expect(fetchKnowledgePage).not.toHaveBeenCalled();
    expect(screen.queryByRole("link", { name: "上传资产" })).not.toBeInTheDocument();
  });

  it("distinguishes filtered empty results and clears the real request filters", async () => {
    vi.mocked(fetchKnowledgePage).mockResolvedValue(response([]));
    renderPage();
    await screen.findByText("暂无可复用资料");

    fireEvent.change(screen.getByLabelText("资产状态"), { target: { value: "needs_update" } });
    expect(await screen.findByText("当前条件没有匹配资料")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "清除筛选" }));

    await waitFor(() =>
      expect(fetchKnowledgePage).toHaveBeenLastCalledWith(
        expect.not.objectContaining({ assetStatus: expect.anything() }),
      ),
    );
  });

  it("shows a safe API failure and retries the same request", async () => {
    vi.mocked(fetchKnowledgePage)
      .mockRejectedValueOnce(new Error("SECRET-LIKE upstream text"))
      .mockResolvedValueOnce(response([restrictedAsset]));
    renderPage();

    expect(await screen.findByText("知识资产加载失败")).toBeInTheDocument();
    expect(screen.queryByText(/SECRET-LIKE/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "重试" }));

    expect(await screen.findByText(restrictedAsset.title)).toBeInTheDocument();
    expect(fetchKnowledgePage).toHaveBeenCalledTimes(2);
    expect(fetchKnowledgePage).toHaveBeenNthCalledWith(2, {
      page: 1,
      pageSize: 20,
      sortBy: "updated_at",
      sortDirection: "desc",
      includeArchived: false,
      scope: "company",
      directoryKey: "company.methodology",
    });
  });

  it("ignores an older response when a newer scope request finishes first", async () => {
    const initial = deferred<KnowledgePageVM>();
    const company = deferred<KnowledgePageVM>();
    vi.mocked(fetchKnowledgePage)
      .mockReturnValueOnce(initial.promise)
      .mockReturnValueOnce(company.promise);
    renderPage();
    await waitFor(() => expect(fetchKnowledgePage).toHaveBeenCalledTimes(1));

    fireEvent.change(screen.getByLabelText("关键词"), { target: { value: "新响应" } });
    fireEvent.click(screen.getByRole("button", { name: "搜索" }));
    await waitFor(() => expect(fetchKnowledgePage).toHaveBeenCalledTimes(2));
    await act(async () => {
      company.resolve(response([{ ...restrictedAsset, title: "公司范围新响应" }]));
      await company.promise;
    });
    expect(await screen.findByText("公司范围新响应")).toBeInTheDocument();

    await act(async () => {
      initial.resolve(response([{ ...restrictedAsset, title: "过期的全部范围响应" }]));
      await initial.promise;
    });
    expect(screen.getByText("公司范围新响应")).toBeInTheDocument();
    expect(screen.queryByText("过期的全部范围响应")).not.toBeInTheDocument();
  });

  it("uses server pagination and enforces previous and next boundaries", async () => {
    vi.mocked(fetchKnowledgePage).mockImplementation(async (params?: KnowledgeQueryParams) => {
      const current = params?.page ?? 1;
      return response([{ ...restrictedAsset, title: `第 ${current} 页资产` }], {
        total: 21,
        page: current,
        hasNext: current === 1,
      });
    });
    renderPage();

    expect(await screen.findByText("第 1 页资产")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "上一页" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "下一页" }));

    expect(await screen.findByText("第 2 页资产")).toBeInTheDocument();
    expect(fetchKnowledgePage).toHaveBeenLastCalledWith(expect.objectContaining({ page: 2 }));
    expect(screen.getByRole("button", { name: "下一页" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "上一页" })).toBeEnabled();
    expect(screen.getByText("显示 21-21 条，共 21 条")).toBeInTheDocument();
  });
});
