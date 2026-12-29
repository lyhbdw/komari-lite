import { Link, useLocation } from "react-router-dom";
import type { LucideIcon } from "lucide-react";

export interface AdminSectionTab {
  path: string;
  label: string;
  icon: LucideIcon;
}

export default function SectionTabs({
  ariaLabel,
  items,
}: {
  ariaLabel: string;
  items: AdminSectionTab[];
}) {
  const { pathname } = useLocation();

  return (
    <nav
      aria-label={ariaLabel}
      className="flex w-fit max-w-full items-center gap-0.5 overflow-x-auto rounded-md border border-border/60 bg-muted/40 p-0.5"
    >
      {items.map(({ path, label, icon: Icon }) => {
        const isActive = pathname.startsWith(path);
        return (
          <Link
            key={path}
            to={path}
            aria-current={isActive ? "page" : undefined}
            className={`flex h-8 shrink-0 items-center gap-1.5 rounded px-2.5 text-xs transition-colors ${
              isActive
                ? "bg-card text-foreground font-medium"
                : "text-muted-foreground hover:bg-card/50 hover:text-foreground"
            }`}
          >
            <Icon aria-hidden="true" size={14} />
            <span>{label}</span>
          </Link>
        );
      })}
    </nav>
  );
}
