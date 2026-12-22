import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { chromium } from "playwright";
import { auditResponsiveLayout } from "./responsive-layout-audit.mjs";
import { auditKnowledgeRowInteraction } from "./knowledge-row-interaction.ui-qa.mjs";

const base = process.env.UI_QA_BASE || "http://localhost:5179";
const outRoot = process.env.UI_QA_OUT_DIR || path.join(os.tmpdir(), "kap-ui-qa");
const outDir = path.join(outRoot, "knowledge-list");
fs.mkdirSync(outDir, { recursive: true });

const projectId = "00000000-0000-0000-0000-000000000075";
const assetId = "00000000-0000-0000-0000-0000000000a1";
const companyDirectoryKey = "company.methodology";
const projectDirectoryKey = "project.deliverables";
const scenarios = ["company", "project", "empty", "retry", "pure-admin"];
const scenarioFilter = new Set(
  (process.env.UI_QA_SCENARIOS || "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean),
);
const viewportFilter = new Set(
  (process.env.UI_QA_VIEWPORTS || "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean),
);
const viewports = [
  { name: "1920", width: 1920, height: 1080 },
  { name: "1440", width: 1440, height: 1000 },
  { name: "1280", width: 1280, height: 900 },
  { name: "1024", width: 1024, height: 800 },
  { name: "390", width: 390, height: 844 },
];

const asset = (overrides = {}) => ({
  id: assetId,
  title: "客户经营诊断方法论与跨部门交付复盘框架",
  canonical_name: "【公司介绍】博维咨询2026_通用_20260416_V1_L2.pdf",
  scope: "company",
  zone: "asset",
  asset_type: "methodology",
  confidentiality_level: "L4",
  ai_access_level: "A3",
  asset_status: "active",
  visibility: "confidential",
  tags: ["经营诊断"],
  summary_text: "当前身份可查看的安全摘要，不包含客户敏感原文或内部存储信息。介绍企业的业务范围，包括战略规划、人力资源、企业辅导和股权激励等咨询服务，验证完整文件名和多行摘要不会与来源、日期重叠。",
  project_name: null,
  lifecycle_phase: null,
  confidence: null,
  last_called_at: null,
  updated_at: "2026-07-15T08:00:00Z",
  access_info: {
    discovery: true,
    summary: true,
    original: false,
    effective_source: "company_role",
    can_request_original: true,
    existing_request_status: null,
    existing_grant_expires_at: null,
    can_delete: false,
    can_retry_index: false,
  },
  index_status: "indexed",
  weknora_parse_status: null,
  index_error_message: null,
  indexed_at: null,
  ...overrides,
});

const browser = await chromium.launch({ args: ["--disable-gpu"] });
const results = [];

for (const scenario of scenarios) {
  if (scenarioFilter.size > 0 && !scenarioFilter.has(scenario)) continue;
  for (const viewport of viewports) {
    if (viewportFilter.size > 0 && !viewportFilter.has(viewport.name)) continue;
    let knowledgeCalls = 0;
    let retried = false;
    let allowRetrySuccess = false;
    let projectQuery = null;
    const context = await browser.newContext({ viewport });
    await context.route("**/api/v1/**", async (route) => {
      const requestUrl = new URL(route.request().url());
      const fulfill = (body, status = 200) =>
        route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });

      if (requestUrl.pathname === "/api/v1/auth/me") {
        const pureAdmin = scenario === "pure-admin";
        return fulfill({
          user_id: "00000000-0000-0000-0000-000000000099",
          name: pureAdmin ? "系统管理员验收用户" : "知识顾问验收用户",
          email: "identity-not-rendered@example.test",
          status: "active",
          company_roles: pureAdmin ? ["admin"] : ["consultant"],
          active_company_role: pureAdmin ? "admin" : "consultant",
          is_business_user: !pureAdmin,
          can_discover_l5: false,
          project_memberships: pureAdmin
            ? []
            : [
                {
                  project_id: projectId,
                  project_name: "华东交付项目",
                  project_role: "consultant",
                  status: "active",
                },
              ],
        });
      }

      if (requestUrl.pathname === "/api/v1/knowledge") {
        knowledgeCalls += 1;
        if (requestUrl.searchParams.get("project_id")) {
          projectQuery = Object.fromEntries(requestUrl.searchParams);
        }
        if (scenario === "retry" && !allowRetrySuccess) {
          return fulfill({ detail: { message: "upstream detail must stay hidden" } }, 503);
        }
        if (scenario === "retry") retried = true;
        if (scenario === "empty") {
          return fulfill({ items: [], total: 0, page: 1, page_size: 20, has_next: false });
        }
        const projectMode = requestUrl.searchParams.get("scope") === "project";
        const items = [
          asset(
            projectMode
              ? {
                  scope: "project",
                  project_name: "华东交付项目",
                  confidentiality_level: "L2",
                  access_info: {
                    ...asset().access_info,
                    original: true,
                    effective_source: "project_membership",
                  },
                }
              : {},
          ),
          asset({
            id: "00000000-0000-0000-0000-0000000000a2",
            title:
              "用于验证紧凑表格在超长知识资产名称与多行安全摘要情况下仍不撑破页面边界的交付模板",
            asset_type: "template",
            confidentiality_level: "L2",
            summary_text: "长文本会在资产主列内稳定换行，其余列和详情操作保持可见。",
            ...(projectMode ? { scope: "project", project_name: "华东交付项目" } : {}),
            access_info: {
              ...asset().access_info,
              original: true,
              effective_source: projectMode ? "project_membership" : "company_role",
            },
          }),
        ];
        return fulfill({ items, total: 42, page: 1, page_size: 20, has_next: true });
      }

      if (requestUrl.pathname === "/api/v1/knowledge/directories") {
        const rows = [
          {
            directory_key: companyDirectoryKey,
            name: "01 公司方法论",
            description: "公司级方法与标准资产",
            scope: "company",
            display_path: "公司库 / 01 公司方法论",
            parent_key: null,
            project_id: null,
            project_name: null,
          },
          {
            directory_key: projectDirectoryKey,
            name: "03 交付成果",
            description: "正式项目交付成果",
            scope: "project",
            display_path: "项目库 / 华东交付项目 / 03 交付成果",
            parent_key: null,
            project_id: projectId,
            project_name: "华东交付项目",
          },
        ];
        if (scenario === "company") {
          rows.push({
            ...rows[0],
            directory_key: "company.templates",
            parent_key: companyDirectoryKey,
            name: "方法模板",
            display_path: "公司库 / 01 公司方法论 / 方法模板",
          });
        }
        const scope = requestUrl.searchParams.get("scope");
        const requestedProject = requestUrl.searchParams.get("project_id");
        return fulfill({
          items: rows.filter(
            (row) =>
              (!scope || row.scope === scope) &&
              (!requestedProject || row.project_id === requestedProject),
          ),
        });
      }

      if (requestUrl.pathname === "/api/v1/knowledge/projects") {
        return fulfill({
          items: [
            {
              project_id: projectId,
              name: "华东交付项目",
              status: "active",
              access_mode: "member",
              access_label: "可查看资料",
            },
          ],
        });
      }

      if (requestUrl.pathname === "/api/v1/knowledge/search") {
        const payload = route.request().postDataJSON();
        assert.equal(payload.intent, "search");
        assert.equal(Boolean(payload.filters.include_descendants), scenario === "company");
        assert.equal(
          payload.filters.directory_key,
          scenario === "project" ? projectDirectoryKey : companyDirectoryKey,
        );
        assert.equal(payload.filters.project_id, scenario === "project" ? projectId : null);
        return fulfill({
          intent: "search",
          cards: [],
          answer: null,
          citations: [],
          original: null,
          trace_id: null,
        });
      }

      if (requestUrl.pathname === `/api/v1/knowledge/${assetId}`) {
        return fulfill({
          ...asset(),
          scope: scenario === "project" ? "project" : "company",
          project_id: scenario === "project" ? projectId : null,
          project_name: scenario === "project" ? "华东交付项目" : null,
          maintainer: { id: "qa-user", name: "资料维护人" },
          summary: {
            one_liner: "（脱敏）经营诊断方法。",
            detailed: "（脱敏）介绍诊断流程、访谈方法和复盘步骤，不包含客户敏感原文。",
            key_points: [],
            status: "ready",
          },
          current_version: null,
          safe_version: "V1",
          directory_path: "公司库 / 01 公司方法论",
        });
      }
      return fulfill({ detail: { message: "UI QA route not configured" } }, 404);
    });

    const page = await context.newPage();
    await page.goto(`${base}/knowledge`, { waitUntil: "networkidle" });

    if (scenario === "pure-admin") {
      await page.getByText("当前账号无此入口").waitFor();
    } else {
      await page.getByLabel("正文关键词或内容描述", { exact: true }).waitFor();
      assert.equal(
        await page.getByRole("button", { name: "检索内容", exact: true }).isDisabled(),
        true,
      );
      assert.equal(
        knowledgeCalls,
        0,
        "Opening the workspace must not request an unscoped asset list",
      );
    }
    if (scenario === "project") {
      await page.getByRole("button", { name: /项目库/ }).click();
      if (viewport.width <= 700) {
        await page.getByRole("button", { name: "选择项目与目录", exact: true }).click();
      }
      await page.getByRole("button", { name: /华东交付项目/ }).click();
      await page.getByRole("button", { name: /03 交付成果/ }).click();
      await page.waitForFunction(() => document.body.innerText.includes("可查看摘要与原文"));
    } else if (scenario !== "pure-admin") {
      await page.getByRole("button", { name: /公司库/ }).click();
      if (viewport.width <= 700) {
        await page.getByRole("button", { name: "选择目录", exact: true }).click();
      }
      await page.getByRole("button", { name: /01 公司方法论/ }).click();
    }

    if (scenario === "empty") {
      await page.getByText("暂无可复用资料").waitFor();
    } else if (scenario === "retry") {
      const failureState = page.getByRole("alert").filter({ hasText: "知识资产加载失败" });
      await failureState.waitFor();
      allowRetrySuccess = true;
      // The reusable LoadingError component has a focused unit test for its
      // retry button.  This browser smoke test verifies the page-level failure
      // state and recovery contract.  Reloading the current directory route
      // avoids a Playwright locator race while React replaces the error card.
      await page.reload({ waitUntil: "networkidle" });
      await page.getByText("客户经营诊断方法论与跨部门交付复盘框架").waitFor();
    } else if (scenario !== "pure-admin" && scenario !== "project") {
      await page.getByText("客户经营诊断方法论与跨部门交付复盘框架").waitFor();
      await page.getByText("可查看摘要，原文受限").waitFor();
    }

    if (scenario === "company") {
      const toggle = page.getByRole("checkbox", { name: "包含子目录" });
      assert.equal(await toggle.isChecked(), false);
      const included = page.waitForResponse((response) => {
        const url = new URL(response.url());
        return (
          url.pathname === "/api/v1/knowledge" &&
          url.searchParams.get("include_descendants") === "true"
        );
      });
      // The checked state follows the router's committed search parameters.
      await toggle.click();
      await included;
      await page.getByRole("checkbox", { name: "包含子目录", checked: true }).waitFor();
      await page.getByText("客户经营诊断方法论与跨部门交付复盘框架").waitFor();
    }
    await page.waitForTimeout(180);
    await auditResponsiveLayout(page, { suite: "knowledge-list", caseName: scenario });
    const metrics = await page.evaluate(() => {
      const root = document.documentElement;
      const rail = document.querySelector(".rail")?.getBoundingClientRect();
      const deck = document.querySelector(".deck")?.getBoundingClientRect();
      const tableWrap = document.querySelector(".kbl-table-wrap");
      const filterFields = document
        .querySelector(".product-filter-fields")
        ?.getBoundingClientRect();
      const tableActuallyOverflows = tableWrap
        ? tableWrap.scrollWidth > tableWrap.clientWidth + 2
        : false;
      const scrollGuide = [
        ...document.querySelectorAll(".kbl-scroll-guide, .product-table-scroll-hint"),
      ].find((node) => node.getBoundingClientRect().height > 0);
      const scrollGuideVisible = Boolean(
        scrollGuide && scrollGuide.getBoundingClientRect().height > 0,
      );
      const mobile =
        innerWidth <= 700 ||
        getComputedStyle(document.querySelector(".kbl-table tbody tr") ?? document.body).display ===
          "grid";
      const assetRows = [...document.querySelectorAll(".kbl-table tbody tr")].filter(
        (row) => !row.querySelector("td[colspan]"),
      );
      const mobileRowsReflowed =
        !mobile ||
        (!tableActuallyOverflows &&
          assetRows.every(
            (row) =>
              getComputedStyle(row).display === "grid" &&
              [...row.querySelectorAll(".kbl-mobile-label")].length === 4 &&
              [...row.querySelectorAll(".kbl-mobile-label")].every(
                (label) => getComputedStyle(label).display !== "none",
              ),
          ));
      const bodyText = document.body.innerText;
      const clippedActions = [...document.querySelectorAll("button, a.product-button")].filter(
        (element) => element.scrollWidth > element.clientWidth + 2,
      ).length;
      return {
        overflowX: root.scrollWidth - root.clientWidth,
        shellOverlap: rail && deck ? Math.max(0, rail.right - deck.left) : 1,
        compactRows: mobile,
        tableOverflowMode: tableWrap ? getComputedStyle(tableWrap).overflowX : "missing",
        filterFieldsHeight: filterFields?.height ?? 999,
        tableActuallyOverflows,
        scrollGuideVisible,
        scrollGuideMatchesOverflow: tableActuallyOverflows === scrollGuideVisible,
        mobileRowsReflowed,
        scopeNavigationVisible: Boolean(document.querySelector('nav[aria-label="资料范围"]')),
        directoryNavigationVisible: Boolean(document.querySelector('nav[aria-label="知识目录"]')),
        clippedActions,
        moduleTitle: document.querySelector(".deck-title")?.textContent?.trim() ?? "",
        forbiddenFeatureVisible: /批量导入|导出|新建项目|运营洞察|全局搜索/.test(bodyText),
        sensitiveTextVisible:
          bodyText.includes("00000000-0000-0000-0000-0000000000a1") ||
          /storage_ref|SECRET-LIKE|upstream detail|WeKnora|fetch token|api[_ -]?key/i.test(
            bodyText,
          ),
        tableVisible: Boolean(document.querySelector(".kbl-table")),
        brandVisible: [...document.querySelectorAll('img[alt="MOWAYS 博维咨询"]')].some((img) => {
          const rect = (img.closest(".rail-mark") ?? img).getBoundingClientRect();
          return (
            img.naturalWidth > 0 && rect.width > 0 && rect.left >= 0 && rect.right <= innerWidth
          );
        }),
        mobileNavDoesNotCoverContent:
          innerWidth > 860 ||
          document.querySelector(".app-content").getBoundingClientRect().bottom <=
            document.querySelector(".mobile-workspace-nav").getBoundingClientRect().top + 1,
        semanticTitleEntry: Boolean(document.querySelector("button.kbl-title-link")),
      };
    });

    await page.screenshot({
      path: path.join(outDir, `${scenario}-${viewport.name}.png`),
      fullPage: false,
      animations: "disabled",
    });

    if (scenario === "company" || scenario === "project") {
      metrics.rowInteraction = await auditKnowledgeRowInteraction(page, {
        table: ".kbl-table",
        outDir,
        name: `${scenario}-${viewport.name}`,
      });
      const originalUrl = page.url();
      await page.getByRole("button", { name: `快速查看《${asset().title}》` }).click();
      const drawer = page.getByRole("dialog", { name: asset().title });
      await drawer.waitFor();
      await drawer.getByRole("heading", { name: "核心信息" }).waitFor();
      await page.screenshot({
        path: path.join(outDir, `${scenario}-${viewport.name}-drawer.png`),
        animations: "disabled",
      });
      await drawer.getByRole("button", { name: "关闭详情" }).click();
      if (page.url() !== originalUrl) throw new Error("Drawer changed list location");
      await page.getByRole("button", { name: "正文与摘要", exact: true }).click();
      await page.getByRole("table", { name: "知识资产列表" }).waitFor({ state: "detached" });
      assert.equal(await page.getByRole("table", { name: "知识资产列表" }).count(), 0);
      await page.getByLabel("正文关键词或内容描述", { exact: true }).fill("BODY-MARKER-20261030");
      await page.getByRole("button", { name: "检索内容", exact: true }).click();
      await page.getByText("当前检索没有匹配结果", { exact: true }).waitFor();
      const contentMetrics = await page.evaluate(() => ({
        overflow: document.documentElement.scrollWidth - innerWidth,
        clipped: [...document.querySelectorAll(".kbl-semantic-form button")].some(
          (b) => b.scrollWidth > b.clientWidth + 2,
        ),
      }));
      assert(contentMetrics.overflow <= 2 && !contentMetrics.clipped);
      await page.screenshot({
        path: path.join(outDir, `${scenario}-${viewport.name}-content.png`),
        animations: "disabled",
      });
      await page.getByRole("button", { name: "标题与标签", exact: true }).click();
      await page.getByRole("table", { name: "知识资产列表" }).waitFor();
    }
    let collapsedMetrics = {};
    if (scenario === "company" && viewport.width > 700) {
      await page.getByRole("button", { name: "折叠主导航" }).click();
      await page.getByRole("button", { name: "展开主导航" }).waitFor();
      await page.waitForTimeout(160);
      collapsedMetrics = await page.evaluate(() => ({
        collapsedOverflowX:
          document.documentElement.scrollWidth - document.documentElement.clientWidth,
        collapsedButtonName:
          document.querySelector(".rail-collapse")?.getAttribute("aria-label") ?? "",
        collapsedKnowledgeTooltip:
          document.querySelector('.rail a[aria-label="知识库"]')?.getAttribute("title") ?? "",
      }));
      await page.screenshot({
        path: path.join(outDir, `company-${viewport.name}-collapsed.png`),
        fullPage: false,
        animations: "disabled",
      });
    }

    results.push({
      scenario,
      viewport: viewport.name,
      knowledgeCalls,
      retried,
      projectQuery,
      ...metrics,
      ...collapsedMetrics,
    });
    await context.close();
  }
}

await browser.close();
fs.writeFileSync(path.join(outDir, "report.json"), JSON.stringify(results, null, 2));
console.log(JSON.stringify({ outDir, results }, null, 2));

if (
  results.some(
    (result) =>
      result.overflowX > 2 ||
      result.shellOverlap > 1 ||
      result.clippedActions > 0 ||
      result.moduleTitle !== "知识资产库" ||
      result.forbiddenFeatureVisible ||
      result.sensitiveTextVisible ||
      !result.scrollGuideMatchesOverflow ||
      !result.mobileRowsReflowed ||
      !result.brandVisible ||
      !result.mobileNavDoesNotCoverContent ||
      (result.scenario !== "pure-admin" &&
        (!(result.compactRows ? ["visible"] : ["auto", "scroll"]).includes(
          result.tableOverflowMode,
        ) ||
          !result.scopeNavigationVisible ||
          !result.directoryNavigationVisible ||
          !result.tableVisible ||
          (result.scenario !== "empty" && !result.semanticTitleEntry))) ||
      (result.scenario === "pure-admin" && (result.knowledgeCalls !== 0 || result.tableVisible)) ||
      (result.scenario === "retry" && (!result.retried || result.knowledgeCalls < 2)) ||
      (result.scenario === "project" &&
        (result.projectQuery?.scope !== "project" ||
          result.projectQuery?.project_id !== projectId ||
          result.projectQuery?.directory_key !== projectDirectoryKey)) ||
      (typeof result.collapsedOverflowX === "number" &&
        (result.collapsedOverflowX > 2 ||
          result.collapsedButtonName !== "展开主导航" ||
          result.collapsedKnowledgeTooltip !== "知识库")),
  )
) {
  process.exit(1);
}
