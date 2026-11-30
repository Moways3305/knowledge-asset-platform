import type { ScanRun } from "../api/maintenanceAgent";

const numbers = new Intl.NumberFormat("zh-CN");

export default function MaintenanceRunCounts({ run }: { run: ScanRun }) {
  const processed = run.completed_count + run.incomplete_count + run.skipped_count;
  const remaining = run.target_count - processed;
  return (
    <div className="agent-run-counts">
      <strong>已处理 {numbers.format(processed)} 份</strong>
      <span>共 {numbers.format(run.target_count)} 份</span>
      {remaining > 0 && <span>尚未处理 {numbers.format(remaining)} 份</span>}
      <div className="agent-run-outcomes">
        <span>检查完成 {numbers.format(run.completed_count)} 份</span>
        <span className={run.incomplete_count ? "agent-count-warning" : undefined}>
          检查未完成 {numbers.format(run.incomplete_count)} 份
        </span>
        <span>已跳过 {numbers.format(run.skipped_count)} 份</span>
      </div>
    </div>
  );
}
