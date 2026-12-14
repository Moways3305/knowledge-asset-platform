import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  detectIndexSubmissionInterruptions,
  fetchIndexingJobs,
  fetchIndexingJobPage,
  fetchIndexingHealth,
  fetchLLMUsage,
  fetchOpsIndexing,
  recoverProcessingTimeouts,
  triggerIndexingReparse,
  triggerIndexingRetry,
  triggerTargetedIndexingRetry,
} from "../api/admin";
import { ApiError } from "../api/http";
import { fetchAdminIngest } from "../api/ingest";
import type { IndexingHealthDTO, IndexingJobSummaryDTO, OpsIndexingDTO } from "../types/ops";
import AdminIngestPage from "./AdminIngestPage";

vi.mock("../api/admin", () => ({
  detectIndexSubmissionInterruptions: vi.fn(),
  fetchIndexingJobs: vi.fn(),
  fetchIndexingJobPage: vi.fn(),
  fetchIndexingHealth: vi.fn(),
  fetchLLMUsage: vi.fn(),
  fetchOpsIndexing: vi.fn(),
  recoverProcessingTimeouts: vi.fn(),
  triggerIndexingReparse: vi.fn(),
  triggerIndexingRetry: vi.fn(),
  triggerTargetedIndexingRetry: vi.fn(),
}));
vi.mock("../api/ingest", () => ({ fetchAdminIngest: vi.fn() }));

const ops: OpsIndexingDTO = {
  counts: {
    index_failed: 3,
    indexing: 2,
    not_indexed: 4,
    skipped: 1,
    parse_pending: 2,
    parse_processing: 1,
    parse_stalled: 0,
    parse_failed: 5,
    kb_init_failed: 0,
  },
  reparse_actionable_count: 4,
  recent_failed: [
    {
      retry_target: "opaque-retry-target-84",
      title: "绝不能显示的业务标题",
      scope: "project",
      project_name: "绝不能显示的项目名称",
      owner_name: "绝不能显示的人员名称",
      index_status: "index_failed",
      index_error_code: "UPSTREAM_SECRET_CODE",
      index_error_message: "索引服务暂时不可用",
      operator_error_message: "连接检查未通过，请确认平台配置。",
      remediation_hint: "SECRET-REMEDIATION",
      severity: "critical",
      diagnostic_category: "external_service",
      diagnostic_label: "外部服务",
      retry_eligible: true,
      updated_at: "2026-07-17T02:30:00Z",
      recovery_state: "interrupted",
      wait_seconds: 3600,
    },
  ],
  diagnostic_counts: {
    configuration: 1,
    external_service: 2,
    source_content: 0,
    permission: 0,
    platform: 0,
    unknown: 0,
  },
  title_visible: true,
  recovery_summary: {
    interrupted: 1,
    needs_recovery: 8,
    processing: 2,
    searchable: 12,
  },
  last_reconcile: {
    observed_at: "2026-08-06T09:33:20Z",
    processed: 50,
    updated: 0,
    failed: 3,
    duration_ms: 334,
  },
};

const health: IndexingHealthDTO = {
  generated_at: "2026-07-17T03:00:00Z",
  window_hours: 24,
  insufficient_data: true,
  message: "正在积累运维数据",
  queue: {
    status: "healthy",
    queued_count: 0,
    oldest_queued_seconds: null,
    message: "索引作业队列运行正常。",
  },
  worker: {
    status: "unknown",
    last_heartbeat_at: null,
    message: "本地同步模式不代表独立运行进程在线。",
  },
  beat: {
    status: "unknown",
    last_heartbeat_at: null,
    message: "本地同步模式不代表独立运行进程在线。",
  },
  trend_points: [
    {
      observed_at: "2026-07-17T02:00:00Z",
      ...ops.counts,
      completed_jobs: 2,
      failed_jobs: 1,
      queued_jobs: 0,
      oldest_queued_seconds: null,
    },
  ],
};

const completedJob: IndexingJobSummaryDTO = {
  job_id: "job-secret-84",
  operation_type: "retry_index",
  status: "completed",
  scope_filter: null,
  requested_by_name: "SECRET OPERATOR",
  requested_at: "2026-07-17T02:30:00Z",
  started_at: "2026-07-17T02:31:00Z",
  finished_at: "2026-07-17T02:32:00Z",
  total_count: 6,
  success_count: 5,
  failed_count: 1,
  skipped_count: 0,
  error_code: "SECRET_CODE",
  error_message: "SECRET MESSAGE",
  trace_id: "trace-secret-84",
};

function renderPage(path = "/admin/ingest") {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <AdminIngestPage />
    </MemoryRouter>,
  );
}

async function openRuntimeDetails(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByRole("button", { name: /^运行诊断/ }));
}

describe("AdminIngestPage operations reference", () => {
  it("opens the exact linked job even when it is absent from the recent list", async () => {
    vi.mocked(fetchIndexingJobs).mockImplementation(async (id) => ({
      items: id === completedJob.job_id ? [completedJob] : [],
      total: id ? 1 : 0,
    }));
    renderPage(`/admin/ingest?target_id=${completedJob.job_id}`);
    expect(await screen.findByRole("dialog")).toBeInTheDocument();
    expect(fetchIndexingJobs).toHaveBeenCalledWith(completedJob.job_id);
    expect(screen.getByRole("button", { name: "作业记录" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
  });
  it("explains an inaccessible linked job without opening unrelated recent work", async () => {
    vi.mocked(fetchIndexingJobs).mockResolvedValue({ items: [completedJob], total: 1 });
    renderPage("/admin/ingest?target_id=missing");
    expect(await screen.findByText(/该作业已不可用/)).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(detectIndexSubmissionInterruptions).mockResolvedValue({
      scanned: 0,
      identified: 0,
      skipped_fresh_jobs: 0,
      exceptions: 0,
    });
    vi.mocked(fetchOpsIndexing).mockResolvedValue(ops);
    vi.mocked(fetchIndexingJobs).mockResolvedValue({ items: [], total: 0 });
    vi.mocked(fetchIndexingJobPage).mockResolvedValue({ items: [completedJob], total: 1 });
    vi.mocked(fetchIndexingHealth).mockResolvedValue(health);
    vi.mocked(fetchLLMUsage).mockResolvedValue({
      days: 14,
      items: [
        {
          day: "2026-07-17",
          scenario: "content_generation",
          request_count: 2,
          item_count: 2,
          prompt_tokens: 20,
          completion_tokens: 10,
          total_tokens: 30,
          cache_hits: 1,
          cache_misses: 1,
          cache_hit_rate: 0.5,
        },
      ],
    });
    vi.mocked(recoverProcessingTimeouts).mockResolvedValue({
      dry_run: true,
      scanned: 35,
      candidates: 35,
      source_unavailable: 0,
      selected: 0,
      claimed: 0,
      enqueued: 0,
      conflicts: 0,
      stopped: false,
      stop_reason: null,
      preflight: {
        redis_ready: true,
        ocr_worker_ready: true,
        queue_within_budget: true,
        oom_kill_count: 4,
        ready: true,
        reason: null,
      },
      next_batch_not_before: null,
    });
    vi.mocked(fetchAdminIngest).mockResolvedValue({
      items: [
        {
          id: "ingest-secret-84",
          source: "path_b_upload",
          source_file_name: "绝不能显示的原始文件名.docx",
          status: "processing",
          target_scope: "project",
          confidentiality_level: "L4",
          ai_access_level: "A1",
          confidence: null,
          suggestion_generation_status: "needs_correction",
          suggestion_generation_reason: "历史任务信息不足，请人工核对",
          naming_compliant: null,
          extraction_status: "success",
          error_type: null,
          error_message: null,
          result_asset_id: null,
          created_at: "2026-07-17T02:20:00Z",
        },
      ],
      total: 1,
    });
    vi.mocked(triggerIndexingRetry).mockResolvedValue(completedJob);
    vi.mocked(triggerIndexingReparse).mockResolvedValue({
      ...completedJob,
      job_id: "reparse-job-secret-84",
      operation_type: "reparse",
    });
    vi.mocked(triggerTargetedIndexingRetry).mockResolvedValue({
      ...completedJob,
      total_count: 1,
      success_count: 1,
      failed_count: 0,
    });
  });

  it("opens paginated archived failures from an empty recent list", async () => {
    const user = userEvent.setup();
    const fixture = (await vi.mocked(fetchAdminIngest)()).items[0];
    let secondPageMessage = "第二页归档摘要";
    vi.mocked(fetchAdminIngest).mockImplementation(async (params = {}) =>
      params.failureWindow === "archived"
        ? {
            items: [
              {
                ...fixture,
                status: "failed",
                error_message: params.offset ? secondPageMessage : "第一页归档摘要",
              },
            ],
            total: 21,
          }
        : { items: [], total: 0 },
    );
    renderPage();
    await openRuntimeDetails(user);
    expect(await screen.findByText("近 7 天没有失败入库项。")).toBeInTheDocument();
    expect(fetchAdminIngest).toHaveBeenCalledWith({
      failureWindow: "recent",
      failuresOnly: true,
      limit: 10,
    });
    await user.selectOptions(screen.getByLabelText("失败记录范围"), "archived");
    expect(await screen.findByText("第一页归档摘要")).toBeInTheDocument();
    expect(screen.getByLabelText("入库运行概览")).toHaveTextContent("共 0 项");
    await user.click(within(screen.getByLabelText("失败入库归档分页")).getByLabelText("下一页"));
    expect(await screen.findByText("第二页归档摘要")).toBeInTheDocument();
    secondPageMessage = "刷新后的第二页";
    await user.click(screen.getByRole("button", { name: "刷新" }));
    expect(await screen.findByText(secondPageMessage)).toBeInTheDocument();
    expect(screen.queryByText(fixture.source_file_name)).not.toBeInTheDocument();
    await user.selectOptions(screen.getByLabelText("失败记录范围"), "recent");
    expect(screen.queryByText(secondPageMessage)).not.toBeInTheDocument();
  });

  it("includes cancelled and all other ingest states in the overview counts", async () => {
    const fixture = await vi.mocked(fetchAdminIngest)();
    const statuses = [
      "pending",
      "processing",
      "pending_confirmation",
      "waiting_review",
      "rejected",
      "completed",
      "duplicate_skipped",
      "cancelled",
      "failed",
    ];
    vi.mocked(fetchAdminIngest).mockResolvedValue({
      items: statuses.map((status) => ({ ...fixture.items[0], id: status, status })),
      total: statuses.length,
    });
    renderPage();
    await openRuntimeDetails(userEvent.setup());
    const overview = screen.getByLabelText("入库运行概览");
    await within(overview).findByText("共 9 项");
    const counts = overview
      .querySelector(".ao84-ingest-counts")!
      .querySelectorAll(":scope > span > strong");
    expect(counts).toHaveLength(9);
    expect(Array.from(counts).reduce((sum, count) => sum + Number(count.textContent), 0)).toBe(9);
    expect(within(overview).getByText("已取消")).toHaveTextContent("1已取消");
  });

  it("uses aggregate counts and pages recent failures without loading all tasks", async () => {
    const user = userEvent.setup();
    const fixture = (await vi.mocked(fetchAdminIngest)()).items[0];
    vi.mocked(fetchAdminIngest).mockImplementation(async (params = {}) => ({
      items: [
        {
          ...fixture,
          status: "failed",
          error_message: params.offset ? "下一页失败记录" : "近期失败记录",
        },
      ],
      total: 11,
      status_counts: { failed: 11, completed: 240 },
    }));
    renderPage();
    await openRuntimeDetails(user);
    await screen.findByText("近期失败记录");
    expect(screen.getByLabelText("入库运行概览")).toHaveTextContent("共 251 项");
    await user.click(within(screen.getByLabelText("近期入库失败分页")).getByLabelText("下一页"));
    expect(await screen.findByText("下一页失败记录")).toBeInTheDocument();
    expect(fetchAdminIngest).toHaveBeenCalledWith(
      { failureWindow: "recent", failuresOnly: true, offset: 10, limit: 10 },
      expect.any(AbortSignal),
    );
  });

  it("keeps processing-timeout recovery dry-run first and requires explicit confirmation", async () => {
    const user = userEvent.setup();
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    vi.mocked(recoverProcessingTimeouts)
      .mockResolvedValueOnce({
        dry_run: true,
        scanned: 35,
        candidates: 35,
        source_unavailable: 0,
        selected: 0,
        claimed: 0,
        enqueued: 0,
        conflicts: 0,
        stopped: false,
        stop_reason: null,
        preflight: {
          redis_ready: true,
          ocr_worker_ready: true,
          queue_within_budget: true,
          oom_kill_count: 4,
          ready: true,
          reason: null,
        },
        next_batch_not_before: null,
      })
      .mockResolvedValueOnce({
        dry_run: false,
        scanned: 35,
        candidates: 35,
        source_unavailable: 0,
        selected: 0,
        claimed: 0,
        enqueued: 0,
        conflicts: 0,
        stopped: true,
        stop_reason: "batch_in_progress",
        preflight: {
          redis_ready: true,
          ocr_worker_ready: true,
          queue_within_budget: true,
          oom_kill_count: 4,
          ready: false,
          reason: "batch_in_progress",
        },
        next_batch_not_before: "2026-09-01T08:00:15Z",
      });
    renderPage();
    await openRuntimeDetails(user);

    await user.click(screen.getByRole("button", { name: "检查超时任务" }));
    expect(await screen.findByText("35", { selector: "strong" })).toBeInTheDocument();
    expect(recoverProcessingTimeouts).toHaveBeenNthCalledWith(1);

    await user.click(screen.getByRole("button", { name: "二次确认并恢复最多 3 条" }));
    await waitFor(() =>
      expect(recoverProcessingTimeouts).toHaveBeenNthCalledWith(2, {
        dry_run: false,
        confirm: true,
        limit: 3,
        expected_oom_kill_count: 4,
      }),
    );
    expect(confirm).toHaveBeenCalledOnce();
    expect(await screen.findByText("恢复已停止：已有恢复批次正在执行")).toBeInTheDocument();
    confirm.mockRestore();
  });

  it("separates recovery, jobs and diagnostics while displaying only safe failure data", async () => {
    renderPage();

    expect(await screen.findByRole("heading", { name: "入库管理" })).toBeInTheDocument();
    expect(screen.getByText("处理入库异常，跟踪恢复结果，检查运行状态。")).toBeInTheDocument();
    expect(
      screen.queryByText("优先恢复失败、卡住和待确认的入库与索引任务。"),
    ).not.toBeInTheDocument();
    expect(screen.queryByRole("navigation", { name: "管理员运维页面" })).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "微盘扫描" })).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "安全日志" })).not.toBeInTheDocument();

    const currentState = screen.getByLabelText("索引当前状态");
    expect(within(currentState).queryByText("已入库")).not.toBeInTheDocument();
    expect(within(currentState).getByText("索引提交").closest("div")).toHaveTextContent("2");
    expect(within(currentState).getByText("索引提交中断").closest("div")).toHaveTextContent("0");
    expect(within(currentState).getByText("解析中").closest("div")).toHaveTextContent("3");
    expect(within(currentState).getByText("解析中断").closest("div")).toHaveTextContent("1");
    expect(within(currentState).getByText("已可检索").closest("div")).toHaveTextContent("12");

    expect(await screen.findByText("连接检查未通过，请确认平台配置。")).toBeInTheDocument();
    expect(screen.getByText("1 项解析中断，等待恢复")).toBeInTheDocument();
    await openRuntimeDetails(userEvent.setup());
    expect(screen.getByText("共 1 项")).toBeInTheDocument();
    expect(screen.getByLabelText("近 14 天模型用量")).toHaveTextContent("2外部请求数");
    expect(screen.getByLabelText("近 14 天模型用量")).toHaveTextContent("30总 token");
    expect(screen.getByLabelText("近 14 天模型用量")).toHaveTextContent("50%缓存命中率");
    expect(screen.getByLabelText("按日和调用场景的模型用量")).toHaveTextContent(
      "2026-07-17内容生成2 次外部请求 · 30 token缓存命中率 50%",
    );
    fireEvent.click(screen.getByRole("button", { name: "待恢复任务" }));
    expect(document.body).toHaveTextContent("绝不能显示的业务标题");
    expect(document.body).not.toHaveTextContent("绝不能显示的项目名称");
    expect(document.body).not.toHaveTextContent("绝不能显示的人员名称");
    expect(document.body).not.toHaveTextContent("绝不能显示的原始文件名.docx");
    expect(document.body).not.toHaveTextContent("asset-secret-84");
    expect(document.body).not.toHaveTextContent("UPSTREAM_SECRET_CODE");
    expect(document.body).not.toHaveTextContent("critical");
    await openRuntimeDetails(userEvent.setup());
    await userEvent.click(screen.getByText("近 24 小时运行趋势", { selector: "summary" }));
    expect(screen.getByText("正在积累运维数据")).toBeInTheDocument();
    expect(screen.queryByLabelText("近 24 小时索引运维趋势")).not.toBeInTheDocument();
    expect(screen.getAllByText("待确认").length).toBeGreaterThan(0);
  });

  it("filters the current failure list by the server diagnostic category", async () => {
    vi.mocked(fetchOpsIndexing).mockResolvedValue({
      ...ops,
      recent_failed: [
        ops.recent_failed[0],
        {
          ...ops.recent_failed[0],
          retry_target: null,
          operator_error_message: "请完成平台默认模型配置。",
          diagnostic_category: "configuration",
          diagnostic_label: "配置问题",
          retry_eligible: false,
        },
      ],
    });
    const user = userEvent.setup();
    renderPage();

    await screen.findByText("请完成平台默认模型配置。");
    await user.selectOptions(
      screen.getByRole("combobox", { name: "诊断类别筛选" }),
      "configuration",
    );
    expect(screen.getByText("请完成平台默认模型配置。")).toBeInTheDocument();
    expect(screen.queryByText("连接检查未通过，请确认平台配置。")).not.toBeInTheDocument();
  });

  it("shows interrupted tasks first and reveals the remaining candidates on demand", async () => {
    const recoveryItems = [
      {
        ...ops.recent_failed[0],
        retry_target: "waiting-1",
        title: "等待任务一",
        operator_error_message: "等待重新提交。",
        recovery_state: "waiting" as const,
        wait_seconds: 900,
      },
      {
        ...ops.recent_failed[0],
        retry_target: "failed-1",
        title: "失败任务一",
        operator_error_message: "本次提交失败。",
        recovery_state: "failed" as const,
        wait_seconds: 1800,
      },
      {
        ...ops.recent_failed[0],
        retry_target: "interrupted-1",
        title: "中断任务一",
        operator_error_message: "长时间没有进展。",
        recovery_state: "interrupted" as const,
        wait_seconds: 7200,
      },
      {
        ...ops.recent_failed[0],
        retry_target: "failed-2",
        title: "失败任务二",
        operator_error_message: "再次提交失败。",
        recovery_state: "failed" as const,
        wait_seconds: 1200,
      },
      {
        ...ops.recent_failed[0],
        retry_target: "waiting-2",
        title: "等待任务二",
        operator_error_message: "等待运行资源。",
        recovery_state: "waiting" as const,
        wait_seconds: 600,
      },
      {
        ...ops.recent_failed[0],
        retry_target: "skipped-1",
        title: "跳过任务一",
        operator_error_message: "当前不满足条件。",
        recovery_state: "skipped" as const,
        wait_seconds: 300,
      },
    ];
    vi.mocked(fetchOpsIndexing)
      .mockResolvedValueOnce({
        ...ops,
        recent_failed: recoveryItems.slice(0, 4),
        recovery_items: recoveryItems.slice(0, 4),
        recovery_summary: { interrupted: 1, needs_recovery: 6, processing: 2, searchable: 12 },
      })
      .mockResolvedValueOnce({
        ...ops,
        recent_failed: recoveryItems,
        recovery_items: recoveryItems,
        recovery_summary: { interrupted: 1, needs_recovery: 6, processing: 2, searchable: 12 },
      });
    const user = userEvent.setup();
    renderPage();

    const taskList = await screen.findByRole("list", { name: "待恢复任务列表" });
    const visibleItems = within(taskList).getAllByRole("listitem");
    expect(visibleItems).toHaveLength(4);
    expect(visibleItems[0]).toHaveTextContent("中断任务一");
    expect(visibleItems[1]).toHaveTextContent("失败任务一");
    expect(screen.queryByText("等待任务二")).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "查看全部 6 项" }));
    await waitFor(() => expect(fetchOpsIndexing).toHaveBeenLastCalledWith(true));
    await waitFor(() =>
      expect(
        within(screen.getByRole("list", { name: "待恢复任务列表" })).getAllByRole("listitem"),
      ).toHaveLength(6),
    );
    expect(screen.getByText("等待任务二")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "收起为优先项" })).toBeInTheDocument();
  });

  it("distinguishes submission interruption and can run the bounded detector", async () => {
    vi.mocked(fetchOpsIndexing).mockResolvedValue({
      ...ops,
      recent_failed: [
        {
          ...ops.recent_failed[0],
          index_error_code: "index_submission_interrupted",
          index_error_message: "索引提交未完成，尚未进入解析，可恢复重试。",
          operator_error_message: null,
          recovery_state: "submission_interrupted",
        },
      ],
      recovery_summary: {
        interrupted: 1,
        submission_interrupted: 1,
        parse_interrupted: 0,
        needs_recovery: 1,
        processing: 2,
        searchable: 12,
      },
    });
    vi.mocked(detectIndexSubmissionInterruptions).mockResolvedValue({
      scanned: 46,
      identified: 46,
      skipped_fresh_jobs: 0,
      exceptions: 0,
    });
    const user = userEvent.setup();
    renderPage();

    expect(await screen.findByText("1 项索引提交中断，等待恢复")).toBeInTheDocument();
    expect(screen.getAllByText("索引提交中断").length).toBeGreaterThan(0);
    expect(screen.getByText("索引提交未完成，尚未进入解析，可恢复重试。")).toBeInTheDocument();
    await openRuntimeDetails(user);
    await user.click(screen.getByRole("button", { name: "识别中断索引" }));
    await screen.findByText(/扫描 46 项，识别 46 项，跳过新鲜作业 0 项/);
    expect(detectIndexSubmissionInterruptions).toHaveBeenCalledTimes(1);
  });

  it("keeps the current candidate projection when loading all candidates fails", async () => {
    vi.mocked(fetchOpsIndexing)
      .mockResolvedValueOnce(ops)
      .mockRejectedValueOnce(new Error("SECRET full candidate failure"));
    const user = userEvent.setup();
    renderPage();

    expect(await screen.findByText("绝不能显示的业务标题")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "查看全部 8 项" }));
    expect(await screen.findByText("全部恢复候选暂时无法加载，请稍后重试。")).toBeInTheDocument();
    expect(screen.getByText("绝不能显示的业务标题")).toBeInTheDocument();
    expect(document.body).not.toHaveTextContent("SECRET full candidate failure");
  });

  it("confirms and completes one safe targeted retry", async () => {
    const user = userEvent.setup();
    renderPage();

    await user.click(await screen.findByRole("button", { name: "查看详情" }));
    expect(screen.getByRole("dialog")).toHaveTextContent(
      "此操作仅重新发起索引恢复，不查看、不下载、不修改原文。",
    );
    await user.click(screen.getByRole("button", { name: "确认恢复" }));
    await waitFor(() =>
      expect(triggerTargetedIndexingRetry).toHaveBeenCalledWith("opaque-retry-target-84"),
    );
    expect(await screen.findByText(/单条索引恢复已到达终态：共 1 项/)).toBeInTheDocument();
    expect(screen.getByText("作业已完成")).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it.each([
    [409, "任务状态已变化或正在执行，请刷新后重试。"],
    [403, "当前身份无权执行此操作。"],
    [500, "单项恢复未能发起，请稍后重试。"],
  ])("unlocks targeted retry after safe HTTP %s feedback", async (status, message) => {
    vi.mocked(triggerTargetedIndexingRetry).mockRejectedValue(
      new ApiError(status, "SECRET upstream response"),
    );
    const user = userEvent.setup();
    renderPage();

    await user.click(await screen.findByRole("button", { name: "查看详情" }));
    await user.click(screen.getByRole("button", { name: "确认恢复" }));
    expect(await screen.findByText(message)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "确认恢复" })).toBeEnabled();
    expect(document.body).not.toHaveTextContent("SECRET upstream response");
  });

  it("shows a readable real trend with legend, Beijing ticks, focus detail and zero values", async () => {
    vi.mocked(fetchIndexingHealth).mockResolvedValue({
      ...health,
      insufficient_data: false,
      message: "最近运行趋势已更新",
      worker: {
        status: "stale",
        last_heartbeat_at: "2026-07-17T01:00:00Z",
        message: "最近心跳已过期，请检查运行服务。",
      },
      beat: {
        status: "healthy",
        last_heartbeat_at: "2026-07-17T02:59:00Z",
        message: "定时调度进程心跳正常。",
      },
      trend_points: [
        {
          ...health.trend_points[0],
          completed_jobs: 0,
          failed_jobs: 0,
          queued_jobs: 0,
          index_failed: 3,
        },
        {
          ...health.trend_points[0],
          observed_at: "2026-07-17T03:00:00Z",
          completed_jobs: 4,
          failed_jobs: 1,
          queued_jobs: 2,
          index_failed: 5,
        },
        {
          ...health.trend_points[0],
          observed_at: "2026-07-17T04:00:00Z",
          completed_jobs: 2,
          failed_jobs: 0,
          queued_jobs: 1,
          index_failed: 4,
        },
      ],
    });
    renderPage();
    await openRuntimeDetails(userEvent.setup());

    expect(await screen.findByText("心跳过期")).toBeInTheDocument();
    expect(screen.getAllByText("正常").length).toBeGreaterThan(0);
    expect(screen.getByText("近 24 小时索引运维趋势")).toBeInTheDocument();
    expect(screen.getByText("深蓝：已完成索引运维作业数")).toBeInTheDocument();
    expect(screen.getByText("红色：失败或部分失败的索引运维作业数")).toBeInTheDocument();
    expect(screen.getByText("10:00")).toBeInTheDocument();
    expect(screen.getByText("11:00")).toBeInTheDocument();
    expect(screen.getByText("12:00")).toBeInTheDocument();
    expect(document.querySelectorAll(".ao85-trend-tick:not(.is-hidden)")).toHaveLength(3);
    const zeroPoint = screen.getByRole("img", {
      name: /已完成作业 0，失败或部分失败作业 0，排队作业 0，索引失败存量 3/,
    });
    expect(zeroPoint.querySelector<HTMLElement>(".is-completed")).toHaveStyle({ height: "0%" });
    expect(zeroPoint.querySelector<HTMLElement>(".is-failed")).toHaveStyle({ height: "0%" });
    const detailPoint = screen.getByRole("img", {
      name: /已完成作业 4，失败或部分失败作业 1，排队作业 2，索引失败存量 5/,
    });
    const tooltip = document.getElementById(detailPoint.getAttribute("aria-describedby") ?? "");
    expect(tooltip).not.toBeNull();
    expect(tooltip).toHaveClass("ao85-trend-tooltip");
    act(() => detailPoint.focus());
    expect(detailPoint).toHaveFocus();
    await waitFor(() => expect(tooltip).toHaveTextContent("已完成作业 4"));
    expect(tooltip).toHaveTextContent("失败或部分失败作业 1");
    expect(tooltip).toHaveTextContent("排队作业 2");
    expect(tooltip).toHaveTextContent("索引失败存量 5");
    expect(screen.queryByText("正在积累运维数据")).not.toBeInTheDocument();
  });

  it("uses at least eight real ticks and marks the first point of a new Beijing date", async () => {
    const start = Date.parse("2026-07-16T03:00:00Z");
    vi.mocked(fetchIndexingHealth).mockResolvedValue({
      ...health,
      insufficient_data: false,
      message: "最近运行趋势已更新",
      trend_points: Array.from({ length: 24 }, (_, index) => ({
        ...health.trend_points[0],
        observed_at: new Date(start + index * 60 * 60 * 1000).toISOString(),
        completed_jobs: index % 3,
        failed_jobs: index % 2,
      })),
    });
    renderPage();
    await openRuntimeDetails(userEvent.setup());

    expect(await screen.findByText("近 24 小时索引运维趋势")).toBeInTheDocument();
    const visibleTicks = document.querySelectorAll(".ao85-trend-tick:not(.is-hidden)");
    expect(visibleTicks.length).toBeGreaterThanOrEqual(8);
    expect(visibleTicks[0]).toHaveTextContent("11:00");
    expect([...visibleTicks].some((tick) => tick.textContent === "07/17 00:00")).toBe(true);
    expect(document.querySelectorAll(".ao85-trend-point")).toHaveLength(24);
  });

  it("isolates a health endpoint failure from the indexing panels", async () => {
    vi.mocked(fetchIndexingHealth).mockRejectedValue(new Error("SECRET health payload"));
    renderPage();
    await openRuntimeDetails(userEvent.setup());

    expect(await screen.findByText("运行健康暂时无法加载。")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "待恢复任务" }));
    expect(screen.getByText("1 项解析中断，等待恢复")).toBeInTheDocument();
    expect(screen.queryByLabelText("近 24 小时索引运维趋势")).not.toBeInTheDocument();
    expect(document.body).not.toHaveTextContent("SECRET health payload");
  });

  it("does not render a trend when the health endpoint is forbidden", async () => {
    vi.mocked(fetchIndexingHealth).mockRejectedValue(new ApiError(403, "SECRET forbidden"));
    renderPage();
    await openRuntimeDetails(userEvent.setup());

    expect(await screen.findByText("运行健康暂时无法加载。")).toBeInTheDocument();
    expect(screen.queryByLabelText("近 24 小时索引运维趋势")).not.toBeInTheDocument();
    expect(document.body).not.toHaveTextContent("SECRET forbidden");
  });

  it("submits the selected bounded batch retry and prevents duplicate actions", async () => {
    let resolveJob!: (job: IndexingJobSummaryDTO) => void;
    vi.mocked(fetchIndexingJobs)
      .mockResolvedValueOnce({ items: [], total: 0 })
      .mockResolvedValue({
        items: [{ ...completedJob, status: "running" }],
        total: 1,
      });
    vi.mocked(triggerIndexingRetry).mockImplementation(
      () => new Promise((resolve) => (resolveJob = resolve)),
    );
    const user = userEvent.setup();
    renderPage();

    const retry = await screen.findByRole("button", { name: /^恢复索引/ });
    await user.click(screen.getByRole("checkbox", { name: "包含已跳过" }));
    await user.click(screen.getByRole("checkbox", { name: "包含未索引" }));
    await user.selectOptions(screen.getByRole("combobox", { name: "处理上限" }), "100");
    await user.click(retry);

    expect(triggerIndexingRetry).toHaveBeenCalledWith({
      scope: "all",
      statuses: ["index_failed", "skipped", "not_indexed"],
      limit: 100,
    });
    expect(screen.getAllByRole("button", { name: "正在执行：恢复索引" })).toHaveLength(2);
    expect(screen.getAllByRole("button", { name: "正在执行：恢复索引" })[1]).toBeDisabled();

    resolveJob({ ...completedJob, status: "running" });
    await waitFor(() =>
      expect(screen.getAllByRole("button", { name: "正在执行：恢复索引" })[0]).toBeDisabled(),
    );
    expect(
      screen.getByText(/恢复索引请求已提交，共 6 项；作业仍在排队或处理中/),
    ).toBeInTheDocument();
    expect(screen.getByText("请求已提交")).toBeInTheDocument();
    expect(triggerIndexingRetry).toHaveBeenCalledTimes(1);
  });

  it("keeps candidates returned by the refreshed server projection after recovery submission", async () => {
    const runningJob = { ...completedJob, status: "running", total_count: 1 };
    vi.mocked(triggerIndexingRetry).mockResolvedValue(runningJob);
    vi.mocked(fetchIndexingJobs)
      .mockResolvedValueOnce({ items: [], total: 0 })
      .mockResolvedValue({ items: [runningJob], total: 1 });
    vi.mocked(fetchOpsIndexing).mockResolvedValue(ops);
    const user = userEvent.setup();
    renderPage();

    expect(await screen.findByText("绝不能显示的业务标题")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /^恢复索引/ }));

    await screen.findByText(/恢复索引请求已提交，共 1 项/);
    await waitFor(() => expect(fetchOpsIndexing).toHaveBeenCalledTimes(2));
    expect(screen.getByText("绝不能显示的业务标题")).toBeInTheDocument();
    const currentState = screen.getByLabelText("索引当前状态");
    expect(within(currentState).getByText("索引提交中断").closest("div")).toHaveTextContent("0");
    expect(within(currentState).getByText("解析中断").closest("div")).toHaveTextContent("1");
  });

  it("keeps accepted indexing distinct from searchable completion and does not resubmit", async () => {
    const submitted = {
      ...completedJob,
      status: "submitted_pending_index",
      total_count: 2,
      success_count: 0,
      pending_count: 2,
      failed_count: 0,
    };
    vi.mocked(fetchIndexingJobPage).mockResolvedValue({ items: [submitted], total: 1 });
    vi.mocked(triggerIndexingRetry).mockResolvedValue(submitted);
    vi.mocked(fetchIndexingJobs)
      .mockResolvedValueOnce({ items: [], total: 0 })
      .mockResolvedValue({ items: [submitted], total: 1 });
    const user = userEvent.setup();
    renderPage();

    await user.click(await screen.findByRole("button", { name: /^恢复索引/ }));
    expect(
      await screen.findByText(/恢复索引提交处理已结束：共 2 项，已完成 0 项，提交时待索引 2 项/),
    ).toBeInTheDocument();
    expect(screen.queryByText("作业已完成")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "作业记录" }));
    const submittedJobRow = within(screen.getByRole("table", { name: "最近作业记录" }))
      .getByText("已提交，待索引确认")
      .closest("tr");
    expect(submittedJobRow).not.toBeNull();
    await user.click(within(submittedJobRow!).getByRole("button", { name: "查看详情" }));
    const dialog = screen.getByRole("dialog", { name: "索引维护作业" });
    expect(within(dialog).getByText("提交时待索引")).toBeInTheDocument();
    expect(within(dialog).getByText(/是否可检索以资产当前索引状态为准/)).toBeInTheDocument();
    expect(within(dialog).getByText(/待索引项勿重复提交/)).toBeInTheDocument();
    expect(within(dialog).queryByText("无需后续操作。")).not.toBeInTheDocument();
    expect(triggerIndexingRetry).toHaveBeenCalledTimes(1);
  });

  it("treats a zero-target reparse as terminal and refreshes every dependent summary", async () => {
    vi.mocked(triggerIndexingReparse).mockResolvedValue({
      ...completedJob,
      status: "no_action",
      operation_type: "reparse",
      total_count: 0,
      success_count: 0,
      failed_count: 0,
    });
    const user = userEvent.setup();
    renderPage();

    await user.click(await screen.findByRole("button", { name: /^重新解析/ }));

    expect(
      (await screen.findByText(/重新解析未找到可处理项/)).closest(".action-feedback"),
    ).toHaveClass("is-info");
    await waitFor(() => expect(screen.getByRole("button", { name: /^重新解析（/ })).toBeEnabled());
    expect(fetchAdminIngest).toHaveBeenCalledTimes(2);
    expect(fetchOpsIndexing).toHaveBeenCalledTimes(2);
    expect(fetchIndexingJobs).toHaveBeenCalledTimes(2);
    expect(fetchIndexingHealth).toHaveBeenCalledTimes(2);
  });

  it("polls one running job to its terminal state, refreshes summaries, and then stops", async () => {
    const runningJob = { ...completedJob, status: "running" };
    vi.mocked(fetchIndexingJobPage)
      .mockResolvedValueOnce({ items: [runningJob], total: 1 })
      .mockResolvedValue({ items: [completedJob], total: 1 });
    vi.mocked(triggerIndexingRetry).mockResolvedValue(runningJob);
    vi.mocked(fetchIndexingJobs)
      .mockResolvedValueOnce({ items: [], total: 0 })
      .mockResolvedValueOnce({ items: [runningJob], total: 1 })
      .mockResolvedValue({ items: [completedJob], total: 1 });
    const user = userEvent.setup();
    renderPage();

    await user.click(await screen.findByRole("button", { name: /^恢复索引/ }));
    await waitFor(() =>
      expect(screen.getAllByRole("button", { name: "正在执行：恢复索引" })[0]).toBeDisabled(),
    );
    await user.click(screen.getByRole("button", { name: "作业记录" }));
    const runningRow = within(screen.getByRole("table", { name: "最近作业记录" }))
      .getByText("执行中")
      .closest("tr");
    await user.click(within(runningRow!).getByRole("button", { name: "查看详情" }));
    expect(
      within(screen.getByRole("dialog", { name: "索引维护作业" })).getByText(/正在等待处理结果/),
    ).toBeInTheDocument();
    await waitFor(() => expect(fetchIndexingJobs).toHaveBeenCalledTimes(3), {
      timeout: 3_500,
    });
    expect(fetchAdminIngest).toHaveBeenCalledTimes(3);
    expect(fetchOpsIndexing).toHaveBeenCalledTimes(3);
    expect(fetchIndexingHealth).toHaveBeenCalledTimes(3);
    expect(
      within(screen.getByRole("dialog", { name: "索引维护作业" })).getByText(/本次操作已结束/),
    ).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "返回作业列表" }));
    await user.click(screen.getByRole("button", { name: "待恢复任务" }));
    expect(screen.getByRole("button", { name: /^恢复索引/ })).toBeEnabled();
    const stoppedAt = vi.mocked(fetchIndexingJobs).mock.calls.length;
    await act(async () => {
      await new Promise((resolve) => window.setTimeout(resolve, 1_700));
    });
    expect(fetchIndexingJobs).toHaveBeenCalledTimes(stoppedAt);
  }, 7_000);

  it("reuses a slow manual jobs refresh when the polling timer fires", async () => {
    const runningJob = { ...completedJob, status: "running" };
    let resolveRefresh!: (value: { items: IndexingJobSummaryDTO[]; total: number }) => void;
    vi.mocked(fetchIndexingJobs)
      .mockResolvedValueOnce({ items: [runningJob], total: 1 })
      .mockImplementationOnce(() => new Promise((resolve) => (resolveRefresh = resolve)));
    const user = userEvent.setup();
    const page = renderPage();

    await waitFor(() => expect(fetchIndexingJobs).toHaveBeenCalledTimes(1));
    await user.click(await screen.findByRole("button", { name: "刷新" }));
    expect(fetchIndexingJobs).toHaveBeenCalledTimes(2);

    await act(async () => {
      await new Promise((resolve) => window.setTimeout(resolve, 1_700));
    });
    expect(fetchIndexingJobs).toHaveBeenCalledTimes(2);

    resolveRefresh({ items: [completedJob], total: 1 });
    await waitFor(() => expect(screen.getByRole("button", { name: "刷新" })).toBeEnabled());
    page.unmount();
  }, 7_000);

  it("does not poll while hidden and cancels the single poller on unmount", async () => {
    const runningJob = { ...completedJob, status: "running" };
    let visibility: DocumentVisibilityState = "hidden";
    const visibilitySpy = vi
      .spyOn(document, "visibilityState", "get")
      .mockImplementation(() => visibility);
    vi.mocked(fetchIndexingJobs).mockResolvedValue({ items: [runningJob], total: 1 });
    const page = renderPage();

    await waitFor(() => expect(fetchIndexingJobs).toHaveBeenCalledTimes(1));
    await act(async () => {
      await new Promise((resolve) => window.setTimeout(resolve, 1_700));
    });
    expect(fetchIndexingJobs).toHaveBeenCalledTimes(1);

    visibility = "visible";
    document.dispatchEvent(new Event("visibilitychange"));
    await waitFor(() => expect(fetchIndexingJobs).toHaveBeenCalledTimes(2), {
      timeout: 3_000,
    });
    page.unmount();
    const stoppedAt = vi.mocked(fetchIndexingJobs).mock.calls.length;
    await act(async () => {
      await new Promise((resolve) => window.setTimeout(resolve, 1_700));
    });
    expect(fetchIndexingJobs).toHaveBeenCalledTimes(stoppedAt);
    visibilitySpy.mockRestore();
  }, 7_000);

  it("uses the real reparse contract and reports only safe result counts", async () => {
    const user = userEvent.setup();
    renderPage();

    await user.click(await screen.findByRole("button", { name: "重新解析（4 项）" }));
    await waitFor(() =>
      expect(triggerIndexingReparse).toHaveBeenCalledWith({
        scope: "all",
        parse_statuses: ["failed", "pending"],
        limit: 50,
      }),
    );
    expect(await screen.findByText(/重新解析已到达终态：共 6 项/)).toBeInTheDocument();
    expect(screen.getByText("作业已完成")).toBeInTheDocument();
    expect(document.body).not.toHaveTextContent("reparse-job-secret-84");
    expect(document.body).not.toHaveTextContent("trace-secret-84");
    expect(document.body).not.toHaveTextContent("SECRET MESSAGE");
  });

  it("keeps the independently loaded ingest overview when indexing fails", async () => {
    vi.mocked(fetchOpsIndexing).mockRejectedValue(new Error("SECRET upstream failure"));
    renderPage();

    expect(await screen.findByText("索引状态暂时无法加载")).toBeInTheDocument();
    expect(screen.getByText("恢复任务暂时无法加载")).toBeInTheDocument();
    await openRuntimeDetails(userEvent.setup());
    expect(screen.getByText("共 1 项")).toBeInTheDocument();
    expect(screen.getAllByText("处理中").length).toBeGreaterThan(0);
    expect(document.body).not.toHaveTextContent("SECRET upstream failure");
  });

  it("keeps a stable explicit empty state", async () => {
    vi.mocked(fetchOpsIndexing).mockResolvedValue({
      ...ops,
      counts: { ...ops.counts, index_failed: 0, parse_failed: 0 },
      reparse_actionable_count: 0,
      recent_failed: [],
      recovery_summary: { interrupted: 0, needs_recovery: 0, processing: 2, searchable: 12 },
    });
    renderPage();

    expect(await screen.findAllByText("当前没有待恢复索引")).toHaveLength(1);
  });

  it("keeps bounded parse-only recovery in the recovery workspace", async () => {
    const user = userEvent.setup();
    vi.mocked(fetchOpsIndexing).mockResolvedValue({
      ...ops,
      counts: { ...ops.counts, index_failed: 0, parse_failed: 5 },
      reparse_actionable_count: 2,
      recent_failed: [],
      recovery_summary: { interrupted: 0, needs_recovery: 0, processing: 2, searchable: 12 },
    });
    renderPage();

    expect(await screen.findAllByText("当前没有待恢复索引")).toHaveLength(1);
    expect(screen.queryByRole("button", { name: "查看作业" })).not.toBeInTheDocument();
    expect(screen.queryByText("当前没有索引失败项")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "重新解析" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "重新解析（2 项）" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "重新解析（2 项）" }));
    await waitFor(() =>
      expect(triggerIndexingReparse).toHaveBeenCalledWith({
        scope: "all",
        limit: 50,
        parse_statuses: ["failed", "pending"],
      }),
    );
  });

  it("reports action-specific empty results without claiming parse failures were handled", async () => {
    vi.mocked(triggerIndexingRetry).mockResolvedValue({ ...completedJob, total_count: 0 });
    const user = userEvent.setup();
    renderPage();

    await user.click(await screen.findByRole("button", { name: /^恢复索引/ }));
    expect(
      await screen.findByText(/恢复索引未找到可处理项：本次没有符合条件的索引失败/),
    ).toBeInTheDocument();
    expect(document.body).not.toHaveTextContent("解析失败已处理");
  });

  it("does not echo action errors returned by the service", async () => {
    vi.mocked(triggerIndexingRetry).mockRejectedValue(new Error("SECRET TOKEN IN ERROR"));
    const user = userEvent.setup();
    renderPage();

    await user.click(await screen.findByRole("button", { name: /^恢复索引/ }));
    expect(await screen.findByRole("alert")).toHaveTextContent("索引恢复未能发起，请稍后重试。");
    expect(document.body).not.toHaveTextContent("SECRET TOKEN IN ERROR");
  });
  it("disables zero-candidate reparse and removes redundant empty controls", async () => {
    vi.mocked(fetchOpsIndexing).mockResolvedValue({ ...ops, reparse_actionable_count: 0 });
    const user = userEvent.setup();
    renderPage();
    const button = await screen.findByRole("button", { name: "重新解析（0 项）" });
    expect(button).toBeDisabled();
    await user.click(button);
    expect(triggerIndexingReparse).not.toHaveBeenCalled();
  });

  it("queries paginated history beyond the live job list and keeps context after closing details", async () => {
    const jobs = Array.from({ length: 35 }, (_, index) => ({
      ...completedJob,
      job_id: `job-${index}`,
      operation_type: index < 32 ? "retry_index" : "reparse",
      requested_at: index < 32 ? "2026-07-17T02:30:00Z" : "2026-07-16T02:30:00Z",
    }));
    vi.mocked(fetchIndexingJobPage).mockImplementation(async (page, operation, status, date) => {
      const matches = jobs.filter(
        (job) =>
          (operation === "all" || job.operation_type === operation) &&
          (status === "all" || job.status === status) &&
          (!date || job.requested_at.startsWith(date)),
      );
      return { items: matches.slice((page - 1) * 10, page * 10), total: matches.length };
    });
    const user = userEvent.setup();
    renderPage();
    await user.click(screen.getByRole("button", { name: "作业记录" }));
    const table = await screen.findByRole("table", { name: "最近作业记录" });
    await waitFor(() =>
      expect(within(table).getAllByRole("button", { name: "查看详情" })).toHaveLength(10),
    );
    await user.click(screen.getByRole("button", { name: "下一页" }));
    await waitFor(() => expect(fetchIndexingJobPage).toHaveBeenCalledWith(2, "all", "all", ""));
    await user.click(within(table).getAllByRole("button", { name: "查看详情" })[0]);
    expect(screen.getByRole("dialog")).toHaveTextContent("发起时间");
    await user.click(screen.getByRole("button", { name: "返回作业列表" }));
    expect(screen.getByText("匹配 35 条 · 第 2 / 4 页")).toBeInTheDocument();
    await user.selectOptions(screen.getByRole("combobox", { name: "操作类型" }), "reparse");
    expect(within(table).getAllByRole("button", { name: "查看详情" })).toHaveLength(3);
    fireEvent.change(screen.getByLabelText("发起日期"), { target: { value: "2026-07-17" } });
    expect(
      await within(table).findByText("当前筛选下没有作业，请调整筛选条件。"),
    ).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "清除筛选" }));
    expect(within(table).getAllByRole("button", { name: "查看详情" })).toHaveLength(10);
  });

  it("keeps rows and details visible while refreshing and warns on stale results", async () => {
    vi.mocked(fetchIndexingJobs).mockResolvedValue({ items: [completedJob], total: 1 });
    const user = userEvent.setup();
    renderPage();
    await user.click(screen.getByRole("button", { name: "作业记录" }));
    const table = await screen.findByRole("table", { name: "最近作业记录" });
    await within(table).findByRole("button", { name: "查看详情" });
    let rejectRequest!: (error: Error) => void;
    vi.mocked(fetchIndexingJobs).mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          rejectRequest = reject;
        }),
    );
    await user.click(screen.getByRole("button", { name: "刷新" }));
    expect(within(table).getByRole("button", { name: "查看详情" })).toBeInTheDocument();
    expect(screen.queryByText("正在读取作业状态…")).not.toBeInTheDocument();
    await user.click(within(table).getByRole("button", { name: "查看详情" }));
    await act(async () => rejectRequest(new Error("unavailable")));
    expect(screen.getByRole("dialog")).toHaveTextContent("状态更新失败，以下为上次读取的结果。");
    expect(within(table).getByRole("button", { name: "查看详情" })).toBeInTheDocument();
  });

  it("shows preflight failures distinctly and invalidates old approval after recheck fails", async () => {
    const fixture = await vi.mocked(recoverProcessingTimeouts)();
    vi.mocked(recoverProcessingTimeouts).mockResolvedValueOnce({
      ...fixture,
      preflight: {
        ...fixture.preflight,
        ready: false,
        redis_ready: false,
        reason: "redis_unavailable",
      },
    });
    const user = userEvent.setup();
    renderPage();
    await openRuntimeDetails(user);
    await user.click(screen.getByText("历史处理超时恢复", { selector: "summary" }));
    expect(screen.getByText("未检查")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "检查超时任务" }));
    expect(await screen.findByText("未通过")).toBeVisible();
    expect(screen.getByRole("status", { name: "超时恢复检查结果" })).toHaveTextContent(
      "Redis 当前不可用",
    );
    expect(screen.getByRole("button", { name: "二次确认并恢复最多 3 条" })).toBeDisabled();
    await user.click(screen.getByRole("button", { name: "检查超时任务" }));
    expect(await screen.findByText("通过", { selector: "strong" })).toBeVisible();
    vi.mocked(recoverProcessingTimeouts).mockRejectedValueOnce(new Error("offline"));
    await user.click(screen.getByRole("button", { name: "检查超时任务" }));
    await screen.findByText("超时任务预检失败");
    expect(screen.getByRole("button", { name: "二次确认并恢复最多 3 条" })).toBeDisabled();
  });

  it("shows submitted batch counts and next-check time without claiming completion", async () => {
    const fixture = await vi.mocked(recoverProcessingTimeouts)();
    vi.mocked(recoverProcessingTimeouts)
      .mockResolvedValueOnce(fixture)
      .mockResolvedValueOnce({
        ...fixture,
        dry_run: false,
        selected: 3,
        enqueued: 2,
        conflicts: 1,
        next_batch_not_before: "2026-11-03T05:00:15Z",
      });
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    const user = userEvent.setup();
    renderPage();
    await openRuntimeDetails(user);
    await user.click(screen.getByText("历史处理超时恢复", { selector: "summary" }));
    await user.click(screen.getByRole("button", { name: "检查超时任务" }));
    await screen.findByText("通过", { selector: "strong" });
    await user.click(screen.getByRole("button", { name: "二次确认并恢复最多 3 条" }));
    const result = await screen.findByRole("status", { name: "超时恢复检查结果" });
    await waitFor(() => expect(result).toHaveTextContent("本批已入队 2 条，冲突 1 条"));
    expect(result).toHaveTextContent("入队不代表处理完成");
    expect(result).toHaveTextContent("2026-11-03 13:00:15");
    expect(screen.getByRole("button", { name: "二次确认并恢复最多 3 条" })).toBeDisabled();
    confirm.mockRestore();
  });

  it("labels absent cache samples honestly", async () => {
    vi.mocked(fetchLLMUsage).mockResolvedValue({ days: 14, items: [] });
    renderPage();
    const user = userEvent.setup();
    await openRuntimeDetails(user);
    await user.click(screen.getByText("模型用量 · 近 14 天", { selector: "summary" }));
    const usage = screen.getByLabelText("近 14 天模型用量");
    expect(await within(usage).findByText("暂无数据")).toBeVisible();
    expect(within(usage).queryByText("0%")).not.toBeInTheDocument();
  });
});
