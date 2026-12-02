import { Check, CircleAlert, LoaderCircle } from "lucide-react";

export type BatchTaskState = "waiting" | "processing" | "success" | "failed";

export default function BatchTaskProgress({
  state,
  actionLabel = "批量确认",
}: {
  state: BatchTaskState;
  actionLabel?: string;
}) {
  const label = {
    waiting: "等待",
    processing: "处理中",
    failed: "失败",
    success: actionLabel === "批量拒绝" ? "已拒绝" : "已确认",
  }[state];
  const Icon = { waiting: null, processing: LoaderCircle, success: Check, failed: CircleAlert }[
    state
  ];
  return (
    <span className={`upload77-batch-progress is-${state}`}>
      <span className="upload77-batch-state" aria-label={`${actionLabel}：${label}`}>
        {Icon && <Icon size={14} aria-hidden="true" />} {label}
      </span>
    </span>
  );
}
