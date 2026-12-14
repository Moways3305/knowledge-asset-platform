import { auditResponsiveLayout } from "./responsive-layout-audit.mjs";
import { auditKnowledgeRowInteraction } from "./knowledge-row-interaction.ui-qa.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright";
import { build, preview } from "vite";

const port = Number(process.env.UI_QA_PORT || 5194);
const externalBase = process.env.UI_QA_BASE?.replace(/\/$/, "") || null;
const base = externalBase || `http://127.0.0.1:${port}`;
const outRoot = process.env.UI_QA_OUT_DIR || path.join(os.tmpdir(), "kap-ui-qa");
const outDir = path.join(outRoot, "project-knowledge");
fs.mkdirSync(outDir, { recursive: true });

const projectA = "00000000-0000-0000-0000-000000000079";
const projectB = "00000000-0000-0000-0000-00000000007b";
const inaccessibleProject = "00000000-0000-0000-0000-00000000007c";
const assetA = "asset-secret-79-a";
const assetB = "asset-secret-79-b";
const modelRef = "model-ref-secret-79";
const scenarios = [
  "member-list",
  "manager-list",
  "filters-pagination",
  "switch-late",
  "empty-projects",
  "inaccessible",
  "list-failure",
  "filtered-empty",
  "no-model",
  "qa-success",
  "qa-failure",
  "upgrade-publication",
  "upgrade-failure",
];
const viewports = [
  { name: "1440", width: 1440, height: 1000 },
  { name: "1024", width: 1024, height: 900 },
  { name: "768", width: 768, height: 900 },
  { name: "390", width: 390, height: 844 },
];

const knowledgeItem = (overrides = {}) => ({
  id: assetA,
  title: "客户经营诊断与交付复盘框架",
  scope: "project",
  zone: "material",
  asset_type: "methodology",
  confidentiality_level: "L2",
  ai_access_level: "A2",
  asset_status: "active",
  visibility: "project_only",
  tags: ["经营诊断"],
  summary_text: "列表不展示的安全摘要",
  project_name: "华东增长项目",
  lifecycle_phase: "internal_phase_secret",
  confidence: null,
  last_called_at: null,
  updated_at: "2026-07-15T08:00:00Z",
  access_info: {
    discovery: true,
    summary: true,
    original: false,
    effective_source: "internal_access_secret",
    can_request_original: true,
    existing_request_status: null,
    existing_grant_expires_at: null,
    can_delete: false,
    can_manage_lifecycle: false,
    can_retry_index: false,
  },
  index_status: "indexed",
  weknora_parse_status: null,
  index_error_message: null,
  indexed_at: null,
  ...overrides,
});

const qaResponse = {
  call_id: "call-secret-79",
  trace_id: "trace-secret-79",
  model_key: modelRef,
  decision_status: "internal_allowed",
  response_text: "访谈材料显示，客户当前最关注交付节奏与复盘机制。",
  citations: [
    {
      asset_id: assetA,
      asset_title: "客户访谈纪要",
      scope: "project",
      cited_zone: "material",
      used_access_layer: "internal_access_secret",
      is_pending_review: true,
      is_asset_zone: false,
      citation_order: 1,
      snippet: "original content secret",
    },
  ],
  created_at: "2026-07-16T08:00:00Z",
};

function authMe(scenario) {
  const memberships =
    scenario === "empty-projects"
      ? []
      : [
          {
            project_id: projectA,
            project_name: "华东增长项目",
            project_role: "consultant",
            status: "active",
          },
          {
            project_id: projectB,
            project_name: "年度辅导项目",
            project_role: "project_manager",
            status: "active",
          },
        ];
  return {
    user_id: "user-secret-79",
    name: "项目知识验收用户",
    email: "identity-secret@example.test",
    status: "active",
    company_roles: ["consultant"],
    active_company_role: "consultant",
    is_business_user: true,
    can_discover_l5: false,
    project_memberships: memberships,
  };
}

function accepted(result) {
  const basePass =
    result.overflowX <= 2 &&
    result.shellOverlap <= 1 &&
    result.clippedControls === 0 &&
    result.moduleTitle ===
      (["no-model", "qa-success", "qa-failure"].includes(result.scenario)
        ? "项目问答"
        : "项目资料") &&
    !result.sensitiveVisible &&
    !result.internalVisible &&
    !result.oldImplementationVisible &&
    result.pathCorrect;
  if (!basePass) return false;
  if (["empty-projects", "inaccessible"].includes(result.scenario)) {
    return !result.tableVisible && result.safeStateVisible;
  }
  if (result.scenario === "no-model") {
    return (
      result.sharedQaWorkspace &&
      result.modelOptionsLazy &&
      result.qaModelCalls === 1 &&
      result.noModelVisible &&
      result.qaInputDisabled
    );
  }
  if (result.scenario === "qa-success") {
    return (
      result.sharedQaWorkspace &&
      result.modelOptionsLazy &&
      result.qaModelCalls === 1 &&
      result.safeAnswerVisible
    );
  }
  if (result.scenario === "qa-failure") {
    return (
      result.sharedQaWorkspace &&
      result.modelOptionsLazy &&
      result.qaModelCalls === 1 &&
      result.qaFailureVisible
    );
  }
  if (
    !result.tableVisible ||
    !result.toolbarBeforeTable ||
    (!result.mobileCards && result.maxRowHeight > 76) ||
    !result.rowActionsVisible ||
    !result.cardScrollHintHidden
  )
    return false;
  if (result.scenario === "member-list") {
    return (
      result.qaAbsentFromList &&
      result.modelOptionsLazy &&
      result.domOrderCorrect &&
      result.qaEntryCount === 1 &&
      result.qaInInitialViewport &&
      result.topQaVisible &&
      !result.managerActionVisible
    );
  }
  if (result.scenario === "manager-list") {
    return (
      result.qaAbsentFromList &&
      result.modelOptionsLazy &&
      result.domOrderCorrect &&
      result.qaEntryCount === 1 &&
      result.qaInInitialViewport &&
      result.topQaVisible &&
      result.managerActionVisible
    );
  }
  if (result.scenario === "filters-pagination") {
    return result.filterRequestCorrect && result.pageRequestCorrect && result.resetToFirstPage;
  }
  if (result.scenario === "switch-late") {
    return result.switchedToB && result.lateProjectContentHidden;
  }
  if (result.scenario === "list-failure") return result.failureSeen && result.retrySucceeded;
  if (result.scenario === "filtered-empty") return result.filteredEmptyVisible;
  if (result.scenario === "upgrade-publication") {
    return result.upgradePublicationVisible && result.upgradePayloadValid;
  }
  if (result.scenario === "upgrade-failure") return result.upgradeFailureVisible;
  return true;
}

let previewServer;
let browser;
const results = [];

try {
  if (!externalBase) {
    await build({ logLevel: "warn" });
    previewServer = await preview({
      preview: { host: "127.0.0.1", port, strictPort: true },
      logLevel: "warn",
    });
  }
  browser = await chromium.launch({ args: ["--disable-gpu"] });

  for (const scenario of scenarios) {
    for (const viewport of viewports) {
      let knowledgeCalls = 0;
      let qaModelCalls = 0;
      let capturedFilterQuery = null;
      let capturedPageQuery = null;
      let listFailureSeen = false;
      let retrySucceeded = false;
      let qaFailureSeen = false;
      let upgradeFailureSeen = false;
      let upgradePayload = null;
      let upgradePreviewScreenshot = null;
      let releaseLateList = () => {};
      const lateListGate = new Promise((resolve) => {
        releaseLateList = resolve;
      });
      const context = await browser.newContext({ viewport });

      await context.route("**/api/v1/**", async (route) => {
        const requestUrl = new URL(route.request().url());
        const method = route.request().method();
        const fulfill = (body, status = 200) =>
          route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });

        if (requestUrl.pathname === "/api/v1/auth/me") return fulfill(authMe(scenario));
        const projectItems = authMe(scenario).project_memberships.map((item) => ({
          id: item.project_id,
          name: item.project_name,
          client_name: null,
          status: "active",
          lifecycle_route_key: null,
          lifecycle_phase_key: null,
          created_at: "2026-07-15T00:00:00Z",
          project_role: item.project_role,
          can_manage: item.project_role === "project_manager",
        }));
        if (requestUrl.pathname === "/api/v1/projects") return fulfill({ items: projectItems });
        const overviewMatch = requestUrl.pathname.match(/^\/api\/v1\/projects\/([^/]+)\/overview$/);
        if (overviewMatch) {
          const item = projectItems.find((item) => item.id === overviewMatch[1]);
          if (!item) return fulfill({ detail: "Not found" }, 404);
          return fulfill({
            project: { ...item, project_id: item.id },
            capabilities: {
              can_view_knowledge: true,
              can_upload_material: true,
              can_manage_members: item.can_manage,
              can_manage_kb: false,
              can_confirm_assets: item.can_manage,
            },
            counts: {
              material_count: 1,
              asset_count: 0,
              pending_confirmation_count: 0,
              pending_review_count: 0,
              original_access_request_count: 0,
            },
            knowledge_base: { configured: true, status: "active" },
            members: [],
            recent_activity: [],
          });
        }
        if (requestUrl.pathname === "/api/v1/naming-options") {
          return fulfill({
            required: true,
            rule_version: 8,
            directories: [
              {
                directory_key: "company.methodology",
                scope: "company",
                display_name: "02 方法论",
                description: "模型、工具与可复用方法",
                naming_code: "方法论",
                default_confidentiality: "L2",
                sort_order: 20,
                enabled: true,
              },
            ],
            default_confidentiality: "L2",
            message: null,
          });
        }

        const projectKnowledgeMatch = requestUrl.pathname.match(
          /^\/api\/v1\/projects\/([^/]+)\/knowledge$/,
        );
        if (projectKnowledgeMatch) {
          knowledgeCalls += 1;
          const query = Object.fromEntries(requestUrl.searchParams);
          const requestedProjectId = projectKnowledgeMatch[1];
          if (scenario === "list-failure" && knowledgeCalls === 1) {
            listFailureSeen = true;
            return fulfill({ detail: { message: "storage_ref=s3://secret-upstream" } }, 503);
          }
          if (scenario === "list-failure") retrySucceeded = true;
          if (scenario === "switch-late" && requestedProjectId === projectA) {
            await lateListGate;
            return fulfill({
              items: [knowledgeItem({ title: "华东迟到知识" })],
              total: 1,
              page: 1,
              page_size: 20,
              has_next: false,
            });
          }
          if (scenario === "filtered-empty" && query.keyword) {
            return fulfill({ items: [], total: 0, page: 1, page_size: 20, has_next: false });
          }
          if (scenario === "filters-pagination") {
            if (query.keyword && query.sort_by === "title" && query.asset_status === "active") {
              capturedFilterQuery = query;
            }
            if (query.page === "2") capturedPageQuery = query;
          }
          const isProjectB = requestedProjectId === projectB;
          const currentPage = Number(query.page || 1);
          const items = [
            knowledgeItem({
              id: isProjectB ? assetB : assetA,
              title: isProjectB ? "年度辅导项目知识" : "客户经营诊断与交付复盘框架",
              zone: isProjectB ? "asset" : "material",
              project_name: isProjectB ? "年度辅导项目" : "华东增长项目",
              access_info: {
                discovery: true,
                summary: true,
                original: false,
                effective_source: "internal_access_secret",
                can_request_original: true,
                existing_request_status: null,
                existing_grant_expires_at: null,
                can_delete: isProjectB,
                can_manage_lifecycle: false,
                can_retry_index: false,
              },
            }),
            knowledgeItem({
              id: `${isProjectB ? assetB : assetA}-2`,
              title: "跨部门协同交付模板",
              zone: "material",
              asset_type: "template",
              confidentiality_level: "L3",
              asset_status: "needs_update",
            }),
          ];
          return fulfill({
            items,
            total: scenario === "filters-pagination" ? 42 : items.length,
            page: currentPage,
            page_size: 20,
            has_next: scenario === "filters-pagination" && currentPage === 1,
          });
        }

        if (requestUrl.pathname.endsWith("/qa/model-options")) {
          qaModelCalls += 1;
          if (scenario === "no-model") return fulfill({ items: [], total: 0 });
          return fulfill({
            items: [
              { model_ref: "fallback-secret-79", display_name: "备用问答模型", is_default: false },
              { model_ref: modelRef, display_name: "项目默认问答模型", is_default: true },
            ],
            total: 2,
          });
        }

        if (requestUrl.pathname.endsWith("/qa") && method === "POST") {
          if (scenario === "qa-failure") {
            qaFailureSeen = true;
            return fulfill({ detail: { message: "provider token secret" } }, 503);
          }
          return fulfill(qaResponse);
        }

        if (requestUrl.pathname.endsWith("/upgrade-company-preview") && method === "POST") {
          return fulfill({
            required: true,
            canonical_name: "【公司资产-方法论】年度辅导项目知识_全公司_20260817_V1_L2.docx",
            rule_version: 8,
            fields: { directory_key: "company.methodology" },
            notices: [],
            message: null,
          });
        }

        if (requestUrl.pathname.endsWith("/upgrade-company") && method === "POST") {
          upgradePayload = route.request().postDataJSON();
          if (scenario === "upgrade-failure") {
            upgradeFailureSeen = true;
            return fulfill({ detail: { message: "internal approval secret" } }, 500);
          }
          return fulfill({ status: "pending" });
        }

        return fulfill({ detail: { message: "UI QA route not configured" } }, 404);
      });

      const page = await context.newPage();
      const initialProject = ["manager-list", "upgrade-publication", "upgrade-failure"].includes(
        scenario,
      )
        ? projectB
        : scenario === "inaccessible"
          ? inaccessibleProject
          : projectA;
      await page.goto(`${base}/project/${initialProject}/knowledge`, {
        waitUntil: scenario === "switch-late" ? "domcontentloaded" : "networkidle",
      });
      const modelOptionsLazy = qaModelCalls === 0;

      let filteredEmptyVisible = false;
      let safeAnswerVisible = false;
      let qaFailureVisible = false;
      let noModelVisible = false;
      let upgradeFailureVisible = false;
      let upgradePublicationVisible = false;
      let failureSeen = false;
      let switchedToB = false;
      let lateProjectContentHidden = true;
      let pageRequestCorrect = false;
      let resetToFirstPage = false;
      let initialLayout = {
        domOrderCorrect: false,
        qaEntryCount: 0,
        qaAbsentFromList: false,
        qaInInitialViewport: false,
      };
      let topQaVisible = false;

      if (scenario === "empty-projects") {
        await page.getByText("当前账号无此入口").waitFor();
      } else if (scenario === "inaccessible") {
        await page.getByText("项目不可访问").waitFor();
      } else if (scenario === "list-failure") {
        await page.getByText("项目知识加载失败").waitFor();
        failureSeen = true;
        await page.getByRole("button", { name: "重试" }).click();
        await page.getByText("客户经营诊断与交付复盘框架").waitFor();
      } else if (scenario === "switch-late") {
        const projectSwitcher = page.getByLabel("切换项目");
        await projectSwitcher.waitFor({ state: "attached" });
        if (!(await projectSwitcher.isVisible())) {
          await page.getByRole("button", { name: "项目操作" }).click();
        }
        await projectSwitcher.selectOption(projectB);
        await page.getByText("年度辅导项目知识").waitFor();
        switchedToB = page.url().endsWith(`/project/${projectB}/knowledge`);
        releaseLateList();
        await page.waitForTimeout(120);
        lateProjectContentHidden = !(await page
          .getByText("华东迟到知识")
          .isVisible()
          .catch(() => false));
      } else {
        await page
          .getByText(
            ["manager-list", "upgrade-publication", "upgrade-failure"].includes(scenario)
              ? "年度辅导项目知识"
              : "客户经营诊断与交付复盘框架",
          )
          .waitFor();

        if (["member-list", "manager-list"].includes(scenario)) {
          await auditKnowledgeRowInteraction(page, {
            table: ".pk-table",
            outDir,
            name: `${scenario}-${viewport.name}`,
          });
          initialLayout = await page.evaluate(() => {
            const toolbar = document.querySelector(".pk-filter-form");
            const list = document.querySelector(".pk-list-section");
            const pagination = document.querySelector(".pk-pagination");
            const qa = document.querySelector(".project-workspace-nav a[href$='?view=qa']");
            const follows = (first, second) =>
              Boolean(
                first &&
                second &&
                first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING,
              );
            return {
              domOrderCorrect:
                follows(qa, toolbar) && follows(toolbar, list) && pagination === null,
              qaEntryCount: document.querySelectorAll(".project-workspace-nav a[href$='?view=qa']")
                .length,
              qaAbsentFromList:
                Boolean(qa?.getAttribute("href")?.endsWith("?view=qa")) &&
                !document.querySelector(".pk-qa-body, .project78-assistant"),
              qaInInitialViewport: Boolean(
                qa && qa.getBoundingClientRect().bottom <= window.innerHeight,
              ),
            };
          });
          await auditResponsiveLayout(page, { suite: "project-knowledge", caseName: typeof scenario === "undefined" ? "normal" : typeof scenario === "string" ? scenario : scenario.name || "normal" });
          await page.screenshot({
            path: path.join(outDir, `${scenario}-${viewport.name}-first-fold.png`),
            fullPage: false,
            animations: "disabled",
          });
          topQaVisible = await page
            .getByRole("link", { name: "项目问答", exact: true })
            .isVisible();
          assert.equal(await page.locator(".pk-pagination").count(), 0);
          await page.locator(".pk-list-section").scrollIntoViewIfNeeded();
          await auditResponsiveLayout(page, { suite: "project-knowledge", caseName: typeof scenario === "undefined" ? "normal" : typeof scenario === "string" ? scenario : scenario.name || "normal" });
          await page.screenshot({
            path: path.join(outDir, `${scenario}-${viewport.name}-page-bottom.png`),
            fullPage: false,
            animations: "disabled",
          });
          await page.evaluate(() => window.scrollTo(0, 0));
        }

        if (scenario === "filters-pagination") {
          await page.getByPlaceholder("按标题或标签搜索").fill("交付");
          const filters = page.locator(".pk-more-filters > summary");
          await filters.click();
          await page.getByLabel("资产状态").selectOption("active");
          await page.getByLabel("保密级别").selectOption("L2");
          await page.getByLabel("更新开始").fill("2026-01-01");
          await page.getByLabel("更新结束").fill("2026-07-16");
          await page.getByLabel("排序字段").selectOption("title");
          await page.getByLabel("排序方向").selectOption("asc");
          await filters.click();
          await page.getByRole("button", { name: "搜索" }).click();
          await page.waitForFunction(() => document.body.innerText.includes("共 42 条"));
          await page.getByRole("button", { name: "下一页" }).click();
          await page.waitForFunction(() => document.body.innerText.includes("显示 21-40 条"));
          pageRequestCorrect = capturedPageQuery?.page === "2";
          await filters.click();
          await page.getByLabel("资产状态").selectOption("needs_update");
          await page.waitForFunction(() => document.body.innerText.includes("显示 1-20 条"));
          resetToFirstPage = true;
        }

        if (scenario === "filtered-empty") {
          await page.getByPlaceholder("按标题或标签搜索").fill("不存在");
          await page.getByRole("button", { name: "搜索" }).click();
          await page.getByText("当前条件没有匹配内容").waitFor();
          filteredEmptyVisible = true;
        }

        if (["no-model", "qa-success", "qa-failure"].includes(scenario)) {
          await page.getByRole("link", { name: "项目问答", exact: true }).click();
          await page.waitForURL(`**/project/${initialProject}?view=qa`);
          if (scenario === "no-model") {
            await page.getByText("当前项目暂无可用问答模型").waitFor();
            noModelVisible = true;
          } else {
            await page.getByLabel("问答模型").selectOption(modelRef);
            await page
              .getByRole("textbox", { name: "向项目 AI 助手提问" })
              .fill("项目风险是什么？");
            await page.getByRole("button", { name: "提问", exact: true }).click();
            if (scenario === "qa-success") {
              await page.getByText(qaResponse.response_text).waitFor();
              const references = page.getByRole("button", { name: "查看回答依据与引用" });
              if (await references.isVisible()) {
                await references.click();
                await page.getByRole("dialog", { name: "回答依据" }).waitFor();
              }
              safeAnswerVisible =
                (await page.getByText("客户访谈纪要").filter({ visible: true }).isVisible()) &&
                (await page
                  .getByText("内容待审核，请谨慎参考")
                  .filter({ visible: true })
                  .isVisible());
              const citationDrawer = page.getByRole("dialog", { name: "回答依据" });
              if (await citationDrawer.isVisible()) {
                await citationDrawer.getByRole("button", { name: "关闭详情" }).click();
                await citationDrawer.waitFor({ state: "hidden" });
              }
            } else {
              await page.getByText("暂时无法完成回答，请稍后重试。").waitFor();
              qaFailureVisible = true;
            }
          }
        }

        if (scenario === "manager-list") {
          await page.getByRole("button", { name: "更多操作：年度辅导项目知识" }).click();
          await page.getByRole("button", { name: "发布到公司知识库" }).waitFor();
          await page.getByRole("button", { name: "删除", exact: true }).waitFor();
        }

        if (["upgrade-publication", "upgrade-failure"].includes(scenario)) {
          await page.getByRole("button", { name: "更多操作：年度辅导项目知识" }).click();
          await page.getByRole("button", { name: "发布到公司知识库" }).click();
          const dialog = page.getByRole("dialog", { name: "发布到公司知识库" });
          const directory = dialog.getByRole("combobox", { name: "正式目录" });
          await directory.waitFor();
          if ((await directory.count()) !== 1)
            throw new Error("company publication must expose exactly one formal directory input");
          await directory.selectOption("company.methodology");
          await dialog.getByLabel("主题").fill("年度辅导项目知识");
          await dialog.getByLabel("形成日期").fill("2026-08-17");
          await dialog.getByLabel("版本").fill("V1");
          await dialog.getByLabel("适用对象").fill("全公司");
          await dialog.getByRole("button", { name: "预览目标文件名" }).click();
          await dialog.getByText(/【公司资产-方法论】/).waitFor();
          upgradePreviewScreenshot = path.join(outDir, `${scenario}-preview-${viewport.name}.png`);
          await dialog.screenshot({ path: upgradePreviewScreenshot, animations: "disabled" });
          await dialog.getByRole("button", { name: "提交公司发布申请" }).click();
          if (scenario === "upgrade-failure") {
            await page.getByText("公司发布申请提交失败，请检查目标命名后重试。").waitFor();
            upgradeFailureVisible = true;
          } else {
            await page.getByText("已提交公司发布申请。").waitFor();
            upgradePublicationVisible = true;
          }
        }
      }

      const result = await page.evaluate(
        ({ scenarioName, expectedPath, secrets }) => {
          const root = document.documentElement;
          const rail = document.querySelector(".rail")?.getBoundingClientRect();
          const deck = document.querySelector(".deck")?.getBoundingClientRect();
          const toolbar = document.querySelector(".pk-filter-form")?.getBoundingClientRect();
          const table = document.querySelector(".pk-table-wrap")?.getBoundingClientRect();
          const rows = [...document.querySelectorAll(".pk-table tbody tr")].filter((row) =>
            row.querySelector("td:not(.product-table-state)"),
          );
          const bodyText = document.body.innerText;
          const clippedControls = [...document.querySelectorAll("button, select, input")].filter(
            (element) => element.checkVisibility() && element.scrollWidth > element.clientWidth + 2,
          ).length;
          return {
            scenario: scenarioName,
            overflowX: root.scrollWidth - root.clientWidth,
            shellOverlap:
              window.innerWidth >= 1000 && rail && deck ? Math.max(0, rail.right - deck.left) : 0,
            clippedControls,
            moduleTitle: document.querySelector(".deck-title")?.textContent?.trim() ?? "",
            tableVisible: Boolean(document.querySelector(".pk-table")),
            toolbarBeforeTable: Boolean(toolbar && table && toolbar.bottom <= table.top + 24),
            maxRowHeight: Math.max(0, ...rows.map((row) => row.getBoundingClientRect().height)),
            mobileCards:
              window.innerWidth <= 1100 &&
              rows.every((row) => getComputedStyle(row).display === "grid"),
            cardScrollHintHidden:
              window.innerWidth > 1100 ||
              [...document.querySelectorAll(".pk-list-section .product-table-scroll-hint")].every(
                (hint) => getComputedStyle(hint).display === "none",
              ),
            rowActionsVisible: [...document.querySelectorAll(".pk-row-actions")].every(
              (actions) => {
                const rect = actions.getBoundingClientRect();
                return rect.left >= 0 && rect.right <= window.innerWidth && rect.height > 0;
              },
            ),
            qaAbsentFromList:
              Boolean(document.querySelector(".project-workspace-nav a[href$='?view=qa']")) &&
              !document.querySelector(".project78-assistant"),
            managerActionVisible: Boolean(document.querySelector(".pk-publish-action")),
            sharedQaWorkspace:
              Boolean(document.querySelector(".project78-assistant")) &&
              !document.querySelector("[role=dialog]") &&
              new URLSearchParams(window.location.search).get("view") === "qa",
            qaInputDisabled:
              document.querySelector("#project78-question") instanceof HTMLTextAreaElement &&
              document.querySelector("#project78-question").disabled,
            safeStateVisible: /暂无可访问项目|当前账号无此入口|项目不可访问/.test(bodyText),
            noModelVisible: bodyText.includes("当前项目暂无可用问答模型"),
            safeAnswerVisible:
              bodyText.includes("访谈材料显示，客户当前最关注交付节奏与复盘机制。") &&
              bodyText.includes("内容待审核，请谨慎参考"),
            qaFailureVisible: bodyText.includes("暂时无法完成回答，请稍后重试。"),
            upgradeFailureVisible:
              bodyText.includes("公司发布申请提交失败，请检查目标命名后重试。"),
            filteredEmptyVisible: bodyText.includes("当前条件没有匹配内容"),
            oldImplementationVisible:
              Boolean(document.querySelector(".pj-asset-grid, .lifecycle-row, .risk-list")) ||
              /生命周期阶段|资产沉淀提醒|常用问题/.test(bodyText),
            sensitiveVisible: secrets.some((secret) => bodyText.includes(secret)),
            internalVisible: [
              "internal_phase_secret",
              "internal_access_secret",
              "internal_allowed",
              "storage_ref",
              "provider token",
              "original content",
              "decision_status",
              "used_access_layer",
              "WeKnora",
            ].some((value) => bodyText.includes(value)),
            pathCorrect: (() => {
              const expected = new URL(expectedPath, window.location.origin);
              const actualQuery = new URLSearchParams(window.location.search);
              return window.location.pathname === expected.pathname &&
                actualQuery.size === expected.searchParams.size &&
                [...expected.searchParams].every(([key, value]) => actualQuery.get(key) === value);
            })(),
          };
        },
        {
          scenarioName: scenario,
          expectedPath:
            scenario === "switch-late"
              ? `/project/${projectB}/knowledge`
              : ["no-model", "qa-success", "qa-failure"].includes(scenario)
                ? `/project/${initialProject}?view=qa`
                : scenario === "filters-pagination"
                  ? `/project/${initialProject}/knowledge?${new URLSearchParams({
                      keyword: "交付",
                      asset_status: "needs_update",
                      confidentiality: "L2",
                      updated_from: "2026-01-01",
                      updated_to: "2026-07-16",
                      sort_by: "title",
                      sort_direction: "asc",
                    })}`
                  : scenario === "filtered-empty"
                    ? `/project/${initialProject}/knowledge?${new URLSearchParams({ keyword: "不存在" })}`
                    : `/project/${initialProject}/knowledge`,
          secrets: [
            assetA,
            assetB,
            modelRef,
            "fallback-secret-79",
            "call-secret-79",
            "trace-secret-79",
            "user-secret-79",
            "identity-secret@example.test",
          ],
        },
      );

      Object.assign(result, {
        failureSeen,
        retrySucceeded,
        filterRequestCorrect:
          capturedFilterQuery?.keyword === "交付" &&
          capturedFilterQuery?.zone === undefined &&
          !("asset_type" in capturedFilterQuery) &&
          capturedFilterQuery?.asset_status === "active" &&
          capturedFilterQuery?.confidentiality_level === "L2" &&
          capturedFilterQuery?.updated_from === "2026-01-01T00:00:00+08:00" &&
          capturedFilterQuery?.updated_to === "2026-07-16T23:59:59.999999+08:00" &&
          capturedFilterQuery?.sort_by === "title" &&
          capturedFilterQuery?.sort_direction === "asc",
        pageRequestCorrect,
        resetToFirstPage,
        switchedToB,
        lateProjectContentHidden,
        filteredEmptyVisible,
        noModelVisible,
        safeAnswerVisible,
        qaFailureVisible: qaFailureVisible && qaFailureSeen,
        upgradeFailureVisible: upgradeFailureVisible && upgradeFailureSeen,
        upgradePublicationVisible,
        upgradePayloadValid:
          scenario !== "upgrade-publication" ||
          (upgradePayload?.confidentiality_level === "L2" &&
            upgradePayload?.naming?.directory_key === "company.methodology" &&
            upgradePayload?.naming?.subject === "年度辅导项目知识" &&
            upgradePayload?.naming?.formed_on === "2026-08-17" &&
            upgradePayload?.naming?.version === "V1" &&
            upgradePayload?.naming?.applicable_to === "全公司" &&
            !("category_id" in (upgradePayload?.naming ?? {})) &&
            !("asset_type" in (upgradePayload ?? {}))),
        upgradePreviewScreenshot,
        listFailureSeen,
        knowledgeCalls,
        qaModelCalls,
        modelOptionsLazy,
        topQaVisible,
        ...initialLayout,
      });

      await auditResponsiveLayout(page, { suite: "project-knowledge", caseName: typeof scenario === "undefined" ? "normal" : typeof scenario === "string" ? scenario : scenario.name || "normal" });
      await page.screenshot({
        path: path.join(outDir, `${scenario}-${viewport.name}.png`),
        fullPage: false,
        animations: "disabled",
      });
      results.push({ viewport: viewport.name, ...result, passed: accepted(result) });
      await context.close();
    }
  }
} finally {
  await browser?.close();
  await previewServer?.close();
}

fs.writeFileSync(path.join(outDir, "report.json"), JSON.stringify(results, null, 2));
console.log(JSON.stringify({ port, outDir, results }, null, 2));
const failed = results.filter((result) => !result.passed);
if (failed.length > 0) {
  throw new Error(`PBC-79 project knowledge UI QA failed in ${failed.length} scenario(s)`);
}
