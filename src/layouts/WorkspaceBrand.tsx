import type { MouseEventHandler, ReactNode } from "react";
import { PanelLeftClose, PanelLeftOpen } from "lucide-react";
import { Link } from "react-router-dom";

export function WorkspaceLogo({ className }: { className?: string }) {
  return (
    <img
      className={className}
      src="/moways-logo.png"
      alt="MOWAYS 博维咨询"
      width={984}
      height={327}
    />
  );
}

type RailBrandProps = {
  collapsed: boolean;
  controls: string;
  onToggle: () => void;
  onHome?: MouseEventHandler<HTMLAnchorElement>;
  children?: ReactNode;
};

export function RailBrand({ collapsed, controls, onToggle, onHome, children }: RailBrandProps) {
  const label = collapsed ? "展开主导航" : "折叠主导航";
  return (
    <div className="rail-brand">
      <div className="rail-brand-row">
        <Link to="/" className="rail-mark" onClick={onHome}>
          <WorkspaceLogo />
        </Link>
        {children ?? (
          <button
            className="rail-collapse"
            type="button"
            onClick={onToggle}
            aria-label={label}
            aria-expanded={!collapsed}
            aria-controls={controls}
            title={label}
          >
            {collapsed ? <PanelLeftOpen size={17} /> : <PanelLeftClose size={17} />}
          </button>
        )}
      </div>
      <span className="rail-sub">博维知识资产平台</span>
    </div>
  );
}
