import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import BatchTaskProgress from "./BatchTaskProgress";

describe("BatchTaskProgress", () => {
  it.each([
    ["waiting", "等待"],
    ["processing", "处理中"],
    ["success", "已确认"],
    ["failed", "失败"],
  ] as const)("shows the actual state for %s", (state, label) => {
    render(<BatchTaskProgress state={state} />);
    expect(screen.getByText(label)).toBeVisible();
    expect(screen.queryByRole("progressbar")).not.toBeInTheDocument();
  });
});
