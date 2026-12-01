import type { LogWindow } from "../../types/ops";

interface Props {
  label: string;
  value: LogWindow;
  onChange: (value: LogWindow) => void;
  disabled?: boolean;
}

export function LogWindowSelect({ label, value, onChange, disabled }: Props) {
  return (
    <label>
      {label}
      <select
        value={value}
        disabled={disabled}
        onChange={(event) => onChange(event.target.value === "archived" ? "archived" : "recent")}
      >
        <option value="recent">近 7 天</option>
        <option value="archived">历史归档</option>
      </select>
    </label>
  );
}
