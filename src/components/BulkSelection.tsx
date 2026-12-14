import { ActionMenu } from "./ActionLayout";
import { Children, useEffect, useRef, useSyncExternalStore, type ReactNode } from "react";
import "./BulkSelection.css";

export function SelectionCheckbox({
  checked,
  indeterminate = false,
  disabled = false,
  label,
  onChange,
}: {
  checked: boolean;
  indeterminate?: boolean;
  disabled?: boolean;
  label: string;
  onChange: () => void;
}) {
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (ref.current) ref.current.indeterminate = indeterminate;
  }, [indeterminate]);
  return (
    <input
      ref={ref}
      aria-label={label}
      checked={checked}
      disabled={disabled}
      onChange={onChange}
      type="checkbox"
    />
  );
}

const compactQuery = "(max-width: 900px)";
function watchWidth(update: () => void) {
  const query = window.matchMedia?.(compactQuery);
  query?.addEventListener?.("change", update);
  return () => query?.removeEventListener?.("change", update);
}

export function BulkSelectionRail({
  selectedCount,
  pageSelectedCount,
  matchingCount,
  allMatchingSelected,
  matchingPending = false,
  idleLabel,
  compactActions = idleLabel !== undefined,
  busy,
  onSelectAllMatching,
  onClear,
  children,
}: {
  selectedCount: number;
  pageSelectedCount: number;
  matchingCount: number;
  allMatchingSelected: boolean;
  matchingPending?: boolean;
  idleLabel?: string;
  compactActions?: boolean;
  busy?: boolean;
  onSelectAllMatching?: () => void;
  onClear: () => void;
  children: ReactNode;
}) {
  const narrow = useSyncExternalStore(
    watchWidth,
    () => Boolean(window.matchMedia?.(compactQuery).matches),
    () => false,
  );
  const compact = narrow && compactActions;
  const actions = Children.toArray(children);
  const selectionControls = (
    <>
      {!allMatchingSelected && matchingCount > pageSelectedCount && onSelectAllMatching && (
        <button disabled={busy} onClick={onSelectAllMatching} type="button">
          选择全部符合当前筛选条件的 {matchingCount} 项
        </button>
      )}
      <button disabled={busy} onClick={onClear} type="button">
        清除选择
      </button>
    </>
  );
  if (!selectedCount && idleLabel === undefined) return null;
  const count = allMatchingSelected
    ? `已选择全部符合当前筛选条件的 ${selectedCount} 项`
    : `已选择本页 ${pageSelectedCount} 项`;
  return (
    <div
      className={`bulk-selection-rail${compactActions ? " has-toolbar-slot" : ""}${selectedCount ? " has-selection" : " is-idle"}`}
      role={selectedCount ? "region" : undefined}
      aria-label={selectedCount ? "批量操作" : undefined}
    >
      {!selectedCount ? (
        idleLabel
      ) : (
        <>
          <div className="bulk-selection-copy" aria-live="polite">
            <strong title={count}>{compact ? `已选 ${selectedCount} 项` : count}</strong>
            {matchingPending && <span>正在核对筛选结果中的可操作项…</span>}
            {!compact && selectionControls}
          </div>
          <div className="bulk-selection-actions">
            {compact ? (
              <>
                {actions[0]}
                <ActionMenu label="更多" ariaLabel="更多批量操作">
                  {actions.slice(1)}
                  {selectionControls}
                </ActionMenu>
              </>
            ) : (
              children
            )}
          </div>
        </>
      )}
    </div>
  );
}
