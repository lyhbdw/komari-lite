import React from "react";
import { useState } from "react";
import { useNodeDetails } from "@/contexts/useNodeDetails";
import { Button, Dialog, Select } from "@/components/ui/radix-shim";
import { Input } from "@/components/ui/input";
import { Plus, Search } from "lucide-react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { UpgradeAgentButton } from "./UpgradeAgentButton";

const TableToolbar = ({
  searchTerm,
  setSearchTerm,
  selectedGroup,
  setSelectedGroup,
  availableGroups,
  selectedStatus,
  setSelectedStatus,
  totalNodes,
  onlineCount,
  offlineCount,
  summary,
}: {
  searchTerm: string;
  setSearchTerm: (term: string) => void;
  selectedGroup: string;
  setSelectedGroup: (group: string) => void;
  availableGroups: string[];
  selectedStatus: "all" | "online" | "offline" | "expiring";
  setSelectedStatus: (status: "all" | "online" | "offline" | "expiring") => void;
  totalNodes: number;
  onlineCount: number;
  offlineCount: number;
  summary?: React.ReactNode;
}) => {
  const { t } = useTranslation();
  const { refresh } = useNodeDetails();
  const [loading, setLoading] = useState(false);
  const [dialogOpen, setDialogOpen] = useState(false);
  const inputRef = React.useRef<HTMLInputElement>(null);

  const statusFilters = [
    { status: "all" as const, label: "全部", count: totalNodes },
    { status: "online" as const, label: "在线", count: onlineCount },
    { status: "offline" as const, label: "离线", count: offlineCount },
  ];

  const handleAddNode = async (name: string | undefined) => {
    setDialogOpen(true);
    setLoading(true);
    try {
      await fetch("/api/admin/client/add", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: name || "" }),
      });
      refresh();
    } catch (error) {
      toast.error(
        `${t("common.error", "Error")}: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
    } finally {
      setLoading(false);
      setDialogOpen(false);
    }
  };

  return (
    <div className="flex flex-col gap-3 pt-0.5">
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <h1 className="shrink-0 text-base font-semibold tracking-tight text-foreground sm:text-lg">
          {t("admin.nodeTable.nodeList", "节点列表")}
        </h1>

        <div className="flex flex-wrap items-center gap-2">
          <UpgradeAgentButton />
          <Dialog.Root open={dialogOpen} onOpenChange={setDialogOpen}>
            <Dialog.Trigger asChild>
              <Button
                type="button"
                size="sm"
                className="h-10 rounded-lg px-3 text-xs sm:h-8"
              >
                <Plus size={14} strokeWidth={2.5} />
                <span>{t("admin.nodeTable.addNode", "添加节点")}</span>
              </Button>
            </Dialog.Trigger>
            <Dialog.Content className="gap-4 p-5 sm:max-w-md">
              <Dialog.Header className="space-y-1.5 text-left">
                <Dialog.Title className="flex items-center gap-2 text-base font-semibold leading-none tracking-tight text-foreground">
                  <Plus size={16} className="shrink-0 text-muted-foreground" />
                  <span>{t("admin.nodeTable.addNode", "添加新服务器节点")}</span>
                </Dialog.Title>
                <Dialog.Description className="text-xs leading-relaxed text-muted-foreground">
                  创建新节点记录。保存后将自动生成专属 Token 令牌，供一键部署脚本接入使用。
                </Dialog.Description>
              </Dialog.Header>
              <div className="my-0.5 space-y-1.5">
                <label htmlFor="new-node-name-input" className="block text-xs font-medium text-foreground">
                  {t("admin.nodeTable.nameOptional", "服务器名称（选填）")}
                </label>
                <Input
                  id="new-node-name-input"
                  ref={inputRef}
                  type="text"
                  placeholder="例如：香港 BGP、东京 CN2..."
                  autoFocus
                  onKeyDown={(event) => {
                    if (event.key === "Enter") {
                      event.preventDefault();
                      handleAddNode(inputRef.current?.value);
                    }
                  }}
                  className="h-10"
                />
              </div>
              <Dialog.Footer className="flex flex-row justify-end gap-2 border-t border-border/50 pt-2">
                <Dialog.Close asChild>
                  <Button variant="outline" type="button" disabled={loading}>
                    {t("common.cancel", "取消")}
                  </Button>
                </Dialog.Close>
                <Button
                  onClick={() => handleAddNode(inputRef.current?.value)}
                  disabled={loading}
                >
                  {loading ? "添加中..." : t("common.confirm", "确认添加")}
                </Button>
              </Dialog.Footer>
            </Dialog.Content>
          </Dialog.Root>
        </div>
      </div>

      {summary}

      <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between">
        <div
          role="group"
          aria-label={t("admin.nodeTable.filterByStatus", "按状态筛选节点")}
          className="inline-flex w-fit items-center gap-0.5 rounded-md border border-border/60 bg-muted/40 p-0.5 text-xs"
        >
          {statusFilters.map(({ status, label, count }) => (
            <Button
              key={status}
              type="button"
              variant={selectedStatus === status ? "secondary" : "ghost"}
              size="sm"
              aria-pressed={selectedStatus === status}
              onClick={() => setSelectedStatus(status)}
              className="h-9 gap-1 px-2.5 text-xs sm:h-8"
            >
              {status === "online" && <span className="size-1.5 rounded-full bg-emerald-500" />}
              {status === "offline" && <span className="size-1.5 rounded-full bg-rose-500" />}
              <span>{label} ({count})</span>
            </Button>
          ))}
        </div>

        <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto sm:flex-nowrap">
          <div className="relative min-w-0 flex-1 basis-full sm:w-52 sm:basis-auto">
            <Search size={15} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground" />
            <Input
              type="search"
              aria-label={t("admin.nodeTable.searchByName", "搜索节点名称或 IP")}
              placeholder={t("admin.nodeTable.searchByName", "搜索节点、IP...")}
              value={searchTerm}
              onChange={(event) => setSearchTerm(event.target.value)}
              className="h-10 rounded-lg pl-9 text-sm sm:h-8 sm:text-xs"
            />
          </div>

          {availableGroups.length > 0 && (
            <div className="min-w-[150px] flex-1 sm:flex-none">
              <label htmlFor="node-group-filter" className="sr-only">
                {t("common.group", "节点分组")}
              </label>
              <Select.Root value={selectedGroup} onValueChange={setSelectedGroup}>
                <Select.Trigger
                  id="node-group-filter"
                  className="h-10 rounded-lg text-sm sm:h-8 sm:text-xs"
                />
                <Select.Content>
                  <Select.Item value="all">{`全部分组 (${totalNodes})`}</Select.Item>
                  {availableGroups.map((group) => (
                    <Select.Item key={group} value={group}>{group}</Select.Item>
                  ))}
                </Select.Content>
              </Select.Root>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

export { TableToolbar };
