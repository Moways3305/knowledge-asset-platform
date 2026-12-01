import WorkspaceOutline from "../components/WorkspaceOutline";
import WorkbuddyAccessCard from "../components/WorkbuddyAccessCard";
import McpOAuthGrants from "../components/McpOAuthGrants";
import { PageHeader, ProductPage } from "../components/ProductLayout";

export default function WorkbuddyAccessPage() {
  return (
    <ProductPage className="workbuddy-access-page">
      <PageHeader
        title="个人工具接入"
        description="连接你的智能体工具，选择可使用的查询或操作权限。"
      />
      <WorkspaceOutline
        items={[
          { id: "mcp-connection", label: "连接配置" },
          { id: "mcp-authorizations", label: "授权管理" },
        ]}
      >
        <section id="mcp-connection" tabIndex={-1} className="settings-content-section">
          <WorkbuddyAccessCard />
        </section>
        <section id="mcp-authorizations" tabIndex={-1} className="settings-content-section">
          <McpOAuthGrants />
        </section>
      </WorkspaceOutline>
    </ProductPage>
  );
}
