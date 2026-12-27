import React from "react";
import { toast } from "sonner";
import { copyToClipboard } from "@/utils/clipboard";
import {
  Table,
  TableHeader,
  TableBody,
  TableRow,
  TableHead,
  TableCell,
} from "@/components/ui/table";
import { useTranslation } from "react-i18next";
import { Dialog } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Copy, Info } from "lucide-react";
import { UserAgentHelper } from "@/utils/UserAgentHelper";
import Loading from "@/components/loading";
type Resp = {
  current: string;
  data: Array<{
    uuid: string;
    id: string;
    user_agent: string;
    ip: string;
    login_method: string;
    latest_online: string;
    latest_ip: string;
    latest_user_agent: string;
    expires: string;
    created_at: string;
  }>;
  status: string;
};
export default function Sessions() {
  const [t] = useTranslation();
  const [sessions, setSessions] = React.useState<Resp | null>(null);
  React.useEffect(() => {
    fetch("/api/admin/session/get")
      .then((response) => {
        if (!response.ok) {
          throw new Error(`Error: ${response.status} ${response.statusText}`);
        }
        return response.json();
      })
      .then((data: Resp) => {
        setSessions(data);
      })
      .catch((error) => {
        console.error("Error fetching sessions:", error);
        toast.error(error.message);
      });
  }, []);

  function deleteSession(sessionId: string) {
    const isCurrent = sessionId === sessions?.current;
    fetch("/api/admin/session/remove", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: sessionId }),
    })
      .then((response) => response.json())
      .then((data) => {
        if (data.status === "success") {
          toast.success(t("sessions.deleted_successfully"));
          if (isCurrent) {
            window.location.href = "/"; // 登出
            return;
          }
          setSessions((prev) => ({
            ...prev!,
            data: prev?.data.filter((s) => s.id !== sessionId) || [],
          }));
        } else {
          console.error("Failed to delete session:", data);
          toast.error(t("sessions.delete_failed"));
        }
      })
      .catch((error) => {
        console.error("Error deleting session:", error);
        toast.error(error.message);
      });
  }
  function deleteAllSessions() {
    fetch("/api/admin/session/remove/all", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
    })
      .then((response) => {
        if (!response.ok) {
          toast.error("Error:" + response.status);
          return;
        }
        response
          .json()
          .then(() => {
            window.location.href = "/"; // 登出
          })
          .catch((error) => {
            toast.error("Error parsing JSON:" + error);
          });
      })
      .catch((error) => {
        toast.error(error.message);
      });
  }

  if (!sessions) {
    return <Loading />;
  }

  return (
    <div className="space-y-4 km-page-admin-sessions max-w-7xl">
      <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-2 pb-2 border-b border-border/40">
        <div>
          <div className="flex items-center gap-2">
            <h1 className="text-lg sm:text-xl font-bold tracking-tight text-foreground">
              {t("sessions.title", "登录会话管理")}
            </h1>
            <span className="px-2 py-0.2 text-[11px] font-mono font-medium rounded-full bg-muted text-muted-foreground border border-border">
              {sessions.data.length} 个活动会话
            </span>
          </div>
          <p className="text-xs text-muted-foreground mt-0.5">
            查看当前所有授权登录的管理端设备、浏览器 User-Agent 及来源 IP。
          </p>
        </div>
        <Dialog.Root>
          <Dialog.Trigger asChild>
            <button
              type="button"
              className="h-8 px-3 rounded-lg border border-destructive/30 bg-destructive/10 text-destructive font-medium text-xs flex items-center gap-1.5 shadow-2xs hover:bg-destructive/20 active:scale-[0.98] transition-all cursor-pointer"
            >
              <span>{t("sessions.delete_all", "退出所有会话")}</span>
            </button>
          </Dialog.Trigger>
          <Dialog.Content className="sm:max-w-sm p-6 gap-5">
            <Dialog.Header className="space-y-1.5 text-left">
              <Dialog.Title className="text-base font-semibold leading-none tracking-tight text-destructive">
                {t("sessions.delete_all", "退出所有会话")}
              </Dialog.Title>
              <Dialog.Description className="text-xs text-muted-foreground leading-relaxed">
                {t("sessions.delete_all_desc", "确定要销毁除当前会话外的所有登录状态吗？")}
              </Dialog.Description>
            </Dialog.Header>
            <Dialog.Footer className="pt-2 border-t border-border/50 flex flex-row justify-end gap-2">
              <Dialog.Close asChild>
                <Button variant="outline">{t("common.cancel", "取消")}</Button>
              </Dialog.Close>
              <Button variant="destructive" onClick={deleteAllSessions}>
                {t("common.delete", "确认退出")}
              </Button>
            </Dialog.Footer>
          </Dialog.Content>
        </Dialog.Root>
      </div>
      <div className="km-sessions-table overflow-hidden rounded-lg border border-border bg-card shadow-2xs">
        <Table>
          <TableHeader>
            <TableRow className="bg-muted/40 border-b border-border/80 text-[11px]">
              <TableHead className="font-mono">{t("sessions.session_id")}</TableHead>
              <TableHead>UA</TableHead>
              <TableHead className="font-mono">IP</TableHead>
              <TableHead className="font-mono">Latest IP</TableHead>
              <TableHead>{t("sessions.expires_at")}</TableHead>
              <TableHead>{t("sessions.last_login")}</TableHead>
              <TableHead className="text-right pr-4 sticky right-0 z-20 bg-muted/40">{t("sessions.actions")}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {sessions.data.map((s) => {
              const isCurrent = s.id === sessions.current;
              return (
                <TableRow key={s.uuid} className="km-session-item">
                  <TableCell>
                    <Dialog.Root>
                      <Dialog.Trigger asChild>
                        <button
                          type="button"
                          className="hover:underline cursor-pointer inline-flex items-center gap-1.5 text-left text-xs font-mono group"
                          title="查看会话详情"
                        >
                          <span>{s.id.slice(0, 8)}...</span>
                          <Info size={13} className="text-muted-foreground/60 group-hover:text-foreground transition-colors shrink-0" />
                          {isCurrent && (
                            <span className="ml-1 text-[11px] font-mono px-2 py-0.5 rounded-full bg-foreground text-background font-medium">
                              {t("sessions.current")}
                            </span>
                          )}
                        </button>
                      </Dialog.Trigger>
                      <Dialog.Content className="sm:max-w-lg p-6 gap-5">
                        <Dialog.Header className="space-y-1.5 text-left">
                          <Dialog.Title className="flex items-center gap-2 text-base font-semibold leading-none tracking-tight text-foreground">
                            <Info size={16} className="text-muted-foreground shrink-0" />
                            <span>{t("sessions.active_sessions", "会话详细信息")}</span>
                            {isCurrent && (
                              <span className="ml-1 text-[10px] font-mono px-1.5 py-0.2 rounded bg-foreground text-background font-medium">
                                {t("sessions.current", "当前会话")}
                              </span>
                            )}
                          </Dialog.Title>
                          <Dialog.Description className="text-xs text-muted-foreground leading-relaxed">
                            查看该会话的接入设备、IP 地址及生命周期状态。
                          </Dialog.Description>
                        </Dialog.Header>
                        <div className="flex flex-col gap-3 my-0.5 text-xs">
                          <div className="p-2.5 rounded-lg border border-border/70 bg-muted/30 flex items-start justify-between gap-2">
                            <div className="min-w-0">
                              <span className="text-[11px] font-medium text-muted-foreground block mb-0.5">
                                {t("sessions.session_id")}
                              </span>
                              <span className="font-mono text-foreground select-all break-all text-xs">
                                {s.id}
                              </span>
                            </div>
                            <button
                              type="button"
                              onClick={() => {
                                copyToClipboard(s.id, {
                                  successMessage: t("common.copied", "已复制"),
                                });
                              }}
                              className="p-1.5 rounded-md hover:bg-muted text-muted-foreground hover:text-foreground transition-colors shrink-0 cursor-pointer border border-border/40"
                              title={t("common.copy", "复制会话 ID")}
                            >
                              <Copy size={13} />
                            </button>
                          </div>

                          <div className="grid grid-cols-2 gap-2.5">
                            <div className="p-2.5 rounded-lg border border-border/50 bg-muted/20">
                              <span className="text-[11px] font-medium text-muted-foreground block mb-0.5">
                                IP / {t("sessions.latest_ip")}
                              </span>
                              <span className="font-mono text-foreground text-xs">
                                {s.ip} / {s.latest_ip}
                              </span>
                            </div>
                            <div className="p-2.5 rounded-lg border border-border/50 bg-muted/20">
                              <span className="text-[11px] font-medium text-muted-foreground block mb-0.5">
                                {t("sessions.login_method")}
                              </span>
                              <span className="text-foreground text-xs capitalize">
                                {s.login_method}
                              </span>
                            </div>
                          </div>

                          <div className="p-2.5 rounded-lg border border-border/50 bg-muted/20">
                            <span className="text-[11px] font-medium text-muted-foreground block mb-1">
                              User Agent
                            </span>
                            <div className="font-medium text-foreground text-xs mb-1">
                              {UserAgentHelper.format(s.user_agent, t)}
                            </div>
                            <div className="text-[11px] text-muted-foreground font-mono break-all leading-tight">
                              {s.user_agent}
                            </div>
                            {s.latest_user_agent !== s.user_agent && (
                              <div className="mt-2 pt-2 border-t border-border/40">
                                <span className="text-[11px] font-medium text-muted-foreground block mb-1">
                                  {t("sessions.last_user_agent")}
                                </span>
                                <div className="font-medium text-foreground text-xs mb-1">
                                  {UserAgentHelper.format(s.latest_user_agent, t)}
                                </div>
                                <div className="text-[11px] text-muted-foreground font-mono break-all leading-tight">
                                  {s.latest_user_agent}
                                </div>
                              </div>
                            )}
                          </div>

                          <div className="grid grid-cols-2 gap-2.5 text-[11px]">
                            <div>
                              <span className="text-muted-foreground block">
                                {t("sessions.created_at")}
                              </span>
                              <span className="text-foreground mt-0.5 block font-mono">
                                {new Date(s.created_at).toLocaleString()}
                              </span>
                            </div>
                            <div>
                              <span className="text-muted-foreground block">
                                {t("sessions.expires_at")}
                              </span>
                              <span className="text-foreground mt-0.5 block font-mono">
                                {new Date(s.expires).toLocaleString()}
                              </span>
                            </div>
                            <div className="col-span-2 pt-1.5 border-t border-border/40">
                              <span className="text-muted-foreground block">
                                {t("sessions.latest_online")}
                              </span>
                              <span className="text-foreground mt-0.5 block font-mono">
                                {new Date(s.latest_online).toLocaleString()}{" "}
                                ({formatDuration(Date.now() - new Date(s.latest_online).getTime(), t)})
                              </span>
                            </div>
                          </div>
                        </div>

                        <Dialog.Footer className="pt-2 border-t border-border/50 flex flex-row justify-end gap-2">
                          <Dialog.Close asChild>
                            <Button variant="outline">{t("common.close", "关闭")}</Button>
                          </Dialog.Close>
                        </Dialog.Footer>
                      </Dialog.Content>
                    </Dialog.Root>
                  </TableCell>
                  <TableCell>{UserAgentHelper.format(s.user_agent, t)}</TableCell>
                  <TableCell>{s.ip}</TableCell>
                  <TableCell>{s.latest_ip}</TableCell>
                  <TableCell>{new Date(s.expires).toLocaleString()}</TableCell>
                  <TableCell>
                    {new Date(s.latest_online).toLocaleString()}{" "}
                    ({formatDuration((Date.now() - new Date(s.latest_online).getTime()), t)})
                  </TableCell>
                  <TableCell className="sticky right-0 z-10 bg-card">
                    <Dialog.Root>
                      {!isCurrent && (
                        <Dialog.Trigger asChild>
                          <Button variant="ghost" className="text-destructive hover:text-destructive hover:bg-destructive/10 h-7 px-2">
                            {t("common.delete")}
                          </Button>
                        </Dialog.Trigger>
                      )}
                      <Dialog.Content className="sm:max-w-sm p-6 gap-5">
                        <Dialog.Header className="space-y-1.5 text-left">
                          <Dialog.Title className="text-base font-semibold leading-none tracking-tight text-destructive">
                            {t("common.confirm_delete", "确认删除会话")}
                          </Dialog.Title>
                          <Dialog.Description className="text-xs text-muted-foreground leading-relaxed">
                            {t("sessions.delete_one_desc", "确认注销并删除该登录会话吗？该设备需重新输入密码登录。")}
                          </Dialog.Description>
                        </Dialog.Header>
                        <Dialog.Footer className="pt-2 border-t border-border/50 flex flex-row justify-end gap-2">
                          <Dialog.Close asChild>
                            <Button variant="outline">
                              {t("common.cancel", "取消")}
                            </Button>
                          </Dialog.Close>
                          <Button
                            variant="destructive"
                            onClick={() => deleteSession(s.id)}
                          >
                            {t("common.delete", "确认删除")}
                          </Button>
                        </Dialog.Footer>
                      </Dialog.Content>
                    </Dialog.Root>
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      </div>
    </div>
  );
}

function formatDuration(number: number,t:any ): string {
  const ms = Math.abs(number);
  const seconds = Math.floor(ms / 1000);
  const minutes = Math.floor(seconds / 60);
  const hours = Math.floor(minutes / 60);
  const days = Math.floor(hours / 24);

  if (seconds < 60) {
    return t("just_now");
  }

  if (days > 0) {
    const remainingHours = hours % 24;
    if (remainingHours > 0) {
      return `${days}${t("nodeCard.time_day")}${remainingHours}${t("nodeCard.time_hour")}${t("time.ago")}`;
    }
    return `${days}${t("nodeCard.time_day")} ${t("time.ago")}`;
  }

  if (hours > 0) {
    const remainingMinutes = minutes % 60;
    if (remainingMinutes > 0) {
      return `${hours}${t("nodeCard.time_hour")}${remainingMinutes}${t("nodeCard.time_minute")}${t("time.ago")}`;
    }
    return `${hours}${t("nodeCard.time_hour")}${t("time.ago")}`;
  }

  const remainingSeconds = seconds % 60;
  return `${minutes}${t("nodeCard.time_minute")}${remainingSeconds}${t("nodeCard.time_second")}${t("time.ago")}`;
}