import * as React from "react";
import { useTranslation } from "react-i18next";
import { ArrowLeftRight } from "lucide-react";

import { cn } from "@/lib/utils";

function Table({ className, ...props }: React.ComponentProps<"table">) {
  const containerRef = React.useRef<HTMLDivElement>(null);
  const [isOverflowing, setIsOverflowing] = React.useState(false);
  const { t } = useTranslation();
  const scrollHint = t("common.table_scroll_hint", "左右滑动查看更多列");

  React.useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const measureOverflow = () => {
      setIsOverflowing(container.scrollWidth > container.clientWidth + 1);
    };
    measureOverflow();

    if (typeof ResizeObserver === "undefined") {
      window.addEventListener("resize", measureOverflow);
      return () => window.removeEventListener("resize", measureOverflow);
    }

    const observer = new ResizeObserver(measureOverflow);
    observer.observe(container);
    const table = container.querySelector("table");
    if (table) observer.observe(table);
    return () => observer.disconnect();
  }, []);

  return (
    <div className="w-full">
      {isOverflowing && (
        <p
          aria-hidden="true"
          className="flex items-center justify-end gap-1 px-2 pb-1 text-[11px] text-muted-foreground"
        >
          <ArrowLeftRight size={12} />
          <span>{scrollHint}</span>
        </p>
      )}
      <div
        ref={containerRef}
        data-slot="table-container"
        data-overflowing={isOverflowing}
        role={isOverflowing ? "region" : undefined}
        aria-label={isOverflowing ? scrollHint : undefined}
        tabIndex={isOverflowing ? 0 : undefined}
        className="relative w-full overflow-x-auto focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
      >
        <table
          data-slot="table"
          className={cn("km-ui-table w-full caption-bottom text-sm border-collapse", className)}
          {...props}
        />
      </div>
    </div>
  );
}

function TableHeader({ className, ...props }: React.ComponentProps<"thead">) {
  return (
    <thead
      data-slot="table-header"
      className={cn("km-ui-table-header border-b border-border/80 bg-muted/40 text-[11px]", className)}
      {...props}
    />
  );
}

function TableBody({ className, ...props }: React.ComponentProps<"tbody">) {
  return (
    <tbody
      data-slot="table-body"
      className={cn("km-ui-table-body divide-y divide-border/40 [&_tr:last-child]:border-0", className)}
      {...props}
    />
  );
}


function TableRow({ className, ...props }: React.ComponentProps<"tr">) {
  return (
    <tr
      data-slot="table-row"
      className={cn(
        "km-ui-table-row transition-colors border-b border-border/40 hover:bg-muted/50 data-[state=selected]:bg-muted/60 cursor-pointer select-none",
        className
      )}
      {...props}
    />
  );
}

function TableHead({ className, ...props }: React.ComponentProps<"th">) {
  return (
    <th
      data-slot="table-head"
      className={cn(
        "km-ui-table-head h-10 px-3.5 text-left align-middle font-medium text-[11px] text-muted-foreground uppercase tracking-wider whitespace-nowrap [&:has([role=checkbox])]:pr-0 [&>[role=checkbox]]:translate-y-[2px]",
        className
      )}
      {...props}
    />
  );
}

function TableCell({ className, ...props }: React.ComponentProps<"td">) {
  return (
    <td
      data-slot="table-cell"
      className={cn(
        "km-ui-table-cell px-3.5 py-2.5 align-middle text-sm text-foreground whitespace-nowrap [&:has([role=checkbox])]:pr-0 [&>[role=checkbox]]:translate-y-[2px]",
        className
      )}
      {...props}
    />
  );
}


export {
  Table,
  TableHeader,
  TableBody,
  TableHead,
  TableRow,
  TableCell,
};
