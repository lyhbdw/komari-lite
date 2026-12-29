import React from "react";
import { useEffect, useState } from "react";
import type { NodeDetail } from "@/contexts/node-details-context";
import { useTranslation } from "react-i18next";
import { calculateTrafficAndSpeedFromStatusMap, formatBytes, formatBytesPerSecond } from "@/utils/unitHelper";
import * as financeCore from "../../../../../theme/src/utils/financeCore";

const MetricsOverview = ({
  nodes,
  selectedStatus,
  setSelectedStatus,
  expiringCount,
}: {
  nodes: NodeDetail[];
  selectedStatus: "all" | "online" | "offline" | "expiring";
  setSelectedStatus: (status: "all" | "online" | "offline" | "expiring") => void;
  expiringCount: number;
}) => {
  const { t } = useTranslation();

  const [trafficStats, setTrafficStats] = useState<{
    totalUp: number;
    totalDown: number;
    totalBytes: number;
    speedUp: number;
    speedDown: number;
    isLoading: boolean;
  }>({
    totalUp: 0,
    totalDown: 0,
    totalBytes: 0,
    speedUp: 0,
    speedDown: 0,
    isLoading: true,
  });

  const [exchangeRates, setExchangeRates] = useState<financeCore.ExchangeRates>(
    () => financeCore.getInitialExchangeRates()
  );
  const [baseCurrency, setBaseCurrency] = useState<financeCore.CurrencyCode>(
    () => financeCore.getStoredFinanceCurrency()
  );
  const [excludeFreeNodes, setExcludeFreeNodes] = useState<boolean>(() =>
    financeCore.shouldExcludeFreeNodes()
  );

  useEffect(() => {
    let active = true;
    const syncFinancePrefs = () => {
      setExcludeFreeNodes(financeCore.shouldExcludeFreeNodes());
      setBaseCurrency(financeCore.getStoredFinanceCurrency());
    };
    syncFinancePrefs();
    financeCore.fetchDailyExchangeRates().then(({ rates }) => {
      if (active) {
        setExchangeRates(rates);
      }
    });
    window.addEventListener("storage", syncFinancePrefs);
    return () => {
      active = false;
      window.removeEventListener("storage", syncFinancePrefs);
    };
  }, []);

  const targetExchangeRate = exchangeRates[baseCurrency] || 1;

  const remainingStats = React.useMemo(() => {
    if (!Array.isArray(nodes)) {
      const zeroFmt = financeCore.formatFinanceAmount(0, baseCurrency);
      return { total: `${zeroFmt.symbol}${zeroFmt.value}` };
    }
    const totalRemaining =
      financeCore.calculateTotalRemainingValueCNY(
        nodes,
        exchangeRates,
        excludeFreeNodes
      ) * targetExchangeRate;
    const fmtTotal = financeCore.formatFinanceAmount(totalRemaining, baseCurrency);
    return { total: `${fmtTotal.symbol}${fmtTotal.value}` };
  }, [nodes, exchangeRates, excludeFreeNodes, baseCurrency, targetExchangeRate]);

  const monthlyCostStats = React.useMemo(() => {
    if (!Array.isArray(nodes)) {
      const zeroFmt = financeCore.formatFinanceAmount(0, baseCurrency);
      return { totalCNY: `${zeroFmt.symbol}${zeroFmt.value}/月` };
    }
    const totalAmount =
      financeCore.calculateTotalMonthlyAverageCostCNY(
        nodes,
        exchangeRates,
        excludeFreeNodes
      ) * targetExchangeRate;
    const fmtTotal = financeCore.formatFinanceAmount(totalAmount, baseCurrency);
    return { totalCNY: `${fmtTotal.symbol}${fmtTotal.value}/月` };
  }, [nodes, exchangeRates, excludeFreeNodes, baseCurrency, targetExchangeRate]);

  const nodeUuidsRef = React.useRef<string[]>([]);
  useEffect(() => {
    nodeUuidsRef.current = Array.isArray(nodes)
      ? nodes.map((n) => n.uuid).filter(Boolean)
      : [];
  }, [nodes]);

  useEffect(() => {
    let isMounted = true;
    let inFlight = false;
    const fetchTraffic = async () => {
      if (inFlight || (typeof document !== "undefined" && document.hidden))
        return;
      inFlight = true;
      try {
        const res = await fetch("/api/rpc2", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "common:getNodesLatestStatus",
            params: [],
          }),
        });

        if (!res.ok) return;
        const data = await res.json();
        const stats = calculateTrafficAndSpeedFromStatusMap(
          data.result,
          nodeUuidsRef.current
        );

        if (isMounted) {
          setTrafficStats({
            ...stats,
            isLoading: false,
          });
        }
      } catch {
        // ignore
      } finally {
        inFlight = false;
      }
    };

    fetchTraffic();
    const handleVisibility = () => {
      if (typeof document !== "undefined" && !document.hidden) {
        fetchTraffic();
      }
    };
    const timer = setInterval(fetchTraffic, 5000);
    document.addEventListener("visibilitychange", handleVisibility);
    return () => {
      isMounted = false;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", handleVisibility);
    };
  }, []);

  const isExpiringActive = selectedStatus === "expiring";

  return (
    <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 sm:gap-3">
      <section className="min-w-0 rounded-lg border border-border/60 bg-card px-2 py-2 sm:px-3 sm:py-2.5">
        <div className="truncate text-xs font-medium text-muted-foreground">
          {t("admin.overview.financial_overview", "资产与预算")}
        </div>
        <div className="mt-1 truncate text-sm font-semibold tracking-tight text-foreground sm:text-lg">
          {remainingStats.total}
        </div>
        <div className="mt-0.5 truncate text-[11px] text-muted-foreground">
          支出 {monthlyCostStats.totalCNY}
        </div>
      </section>

      <button
        type="button"
        aria-pressed={isExpiringActive}
        onClick={() => setSelectedStatus(isExpiringActive ? "all" : "expiring")}
        className={`min-w-0 order-2 rounded-lg border px-2 py-2 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:order-none sm:px-3 sm:py-2.5 ${
          isExpiringActive
            ? "border-amber-500/60 bg-amber-500/5 dark:bg-amber-500/10"
            : "border-border/60 bg-card hover:border-amber-500/40"
        }`}
        title={isExpiringActive ? "点击恢复展示全部节点" : "点击在下方列表筛选这批临期节点"}
      >
        <span className="block truncate text-xs font-medium text-muted-foreground">
          {t("admin.overview.expiring_soon", "待续费机器")}
        </span>
        <span className="mt-1 block truncate text-sm font-semibold tracking-tight text-foreground sm:text-lg">
          {expiringCount} 台
        </span>
        <span className={`mt-0.5 block truncate text-[11px] ${
          expiringCount > 0 ? "text-amber-700 dark:text-amber-300" : "text-muted-foreground"
        }`}>
          {expiringCount > 0
            ? isExpiringActive ? "已筛选" : "需要续费"
            : "全部正常"}
        </span>
      </button>

      <section className="min-w-0 order-3 col-span-2 rounded-lg border border-border/60 bg-card px-2 py-2 sm:order-none sm:col-span-1 sm:px-3 sm:py-2.5">
        <div className="truncate text-xs font-medium text-muted-foreground">
          {t("admin.overview.traffic_total", "累计流量与速率")}
        </div>
        <div className="mt-1 truncate text-sm font-semibold tracking-tight text-foreground sm:text-lg">
          {trafficStats.isLoading && trafficStats.totalBytes === 0
            ? "..."
            : formatBytes(trafficStats.totalBytes)}
        </div>
        <div
          className="mt-0.5 grid grid-cols-2 gap-1 overflow-hidden text-[11px] text-muted-foreground"
          title={`累计上行: ${formatBytes(trafficStats.totalUp)} · 累计下行: ${formatBytes(trafficStats.totalDown)}`}
        >
          <span className="flex min-w-0 items-center gap-1">
            <span className="shrink-0">{t("admin.overview.upload", "上行")}</span>
            <span className="truncate font-mono">{trafficStats.isLoading ? "..." : formatBytesPerSecond(trafficStats.speedUp)}</span>
          </span>
          <span className="flex min-w-0 items-center gap-1">
            <span className="shrink-0">{t("admin.overview.download", "下行")}</span>
            <span className="truncate font-mono">{trafficStats.isLoading ? "..." : formatBytesPerSecond(trafficStats.speedDown)}</span>
          </span>
        </div>
      </section>
    </div>
  );
};


export { MetricsOverview };
