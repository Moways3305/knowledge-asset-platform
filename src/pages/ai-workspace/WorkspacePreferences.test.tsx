import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { it, expect, vi } from "vitest";
import * as api from "../../api/aiWorkspace";
import { TaskProgress, WorkspacePreferences } from "./WorkspacePreferences";

vi.mock("../../api/aiWorkspace", () => ({
  readWorkspaceMemory: vi.fn(),
  saveWorkspaceMemory: vi.fn(),
  listSchedules: vi.fn(),
  createSchedule: vi.fn(),
  deleteSchedule: vi.fn(),
}));
const options = {
  contexts: [{ key: "company", label: "公司知识库" }],
  tools: [],
  models: [{ model_ref: "m", display_name: "测试模型", is_default: true }],
};
function mount() {
  render(
    <MemoryRouter>
      <WorkspacePreferences options={options} />
    </MemoryRouter>,
  );
}

it("loads private preferences on demand and clears them with the current revision", async () => {
  vi.mocked(api.readWorkspaceMemory).mockImplementation(async (scope) => ({
    scope,
    enabled: false,
    history: false,
    notes: "",
    revision: 0,
  }));
  vi.mocked(api.saveWorkspaceMemory).mockImplementation(async (row) => ({
    ...row,
    revision: row.revision + 1,
  }));
  mount();
  expect(api.readWorkspaceMemory).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText("记忆管理"));
  fireEvent.click(await screen.findByLabelText("启用个人记忆"));
  fireEvent.change(screen.getByLabelText("常用写作偏好"), { target: { value: "先写结论" } });
  fireEvent.click(screen.getByText("保存记忆"));
  await screen.findByText(/已保存，后续/);
  expect(api.saveWorkspaceMemory).toHaveBeenCalledWith(
    expect.objectContaining({ enabled: true, notes: "先写结论", scope: "" }),
  );
  fireEvent.click(screen.getByText("清空并关闭"));
  await screen.findByText(/已清空并关闭/);
  expect(api.saveWorkspaceMemory).toHaveBeenLastCalledWith({
    scope: "",
    enabled: false,
    history: false,
    notes: "",
    revision: 1,
  });
  fireEvent.change(screen.getByLabelText("适用范围"), { target: { value: "company" } });
  expect(await screen.findByLabelText("当前知识库的工作要求")).toHaveValue("");
});

it("creates and cancels a weekly task without sending a chat message", async () => {
  vi.mocked(api.listSchedules).mockResolvedValue([]);
  vi.mocked(api.createSchedule).mockResolvedValue({
    id: "one",
    instruction: "对比资料",
    interval_days: 7,
    context_key: null,
    next_at: "2099-01-01T00:00:00Z",
    last_session_id: null,
    last_status: null,
  });
  vi.mocked(api.deleteSchedule).mockResolvedValue();
  mount();
  fireEvent.click(screen.getByText("定时任务"));
  fireEvent.change(await screen.findByLabelText("定时任务内容"), { target: { value: "对比资料" } });
  fireEvent.change(screen.getByLabelText("重复频率"), { target: { value: "7" } });
  fireEvent.change(screen.getByLabelText("首次执行"), { target: { value: "2099-01-01T08:00" } });
  const save = screen.getByText("添加定时任务");
  await waitFor(() => expect(save).toBeEnabled());
  fireEvent.click(save);
  const remove = await screen.findByText("删除计划");
  expect(api.createSchedule).toHaveBeenCalledWith(
    expect.objectContaining({ content: "对比资料", interval_days: 7, model_ref: "m" }),
  );
  fireEvent.click(remove);
  await waitFor(() => expect(api.deleteSchedule).toHaveBeenCalledWith("one"));
});

it("only shows the latest visible task plan", () => {
  const actions = ["调查", "复核"].map(
    (title) =>
      ({
        tool: "update_plan",
        observation: { steps: [{ title, status: "in_progress" }] },
      }) as unknown as api.WorkspaceAction,
  );
  render(<TaskProgress actions={actions} />);
  expect(screen.getByText("进行中")).toBeInTheDocument();
  expect(screen.getByText(/复核/)).toBeInTheDocument();
  expect(screen.queryByText(/调查/)).toBeNull();
});
