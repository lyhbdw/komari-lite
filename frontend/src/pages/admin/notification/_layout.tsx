import { Outlet } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { MessageSquare, Bell, ZapOff } from "lucide-react";
import SectionTabs, { type AdminSectionTab } from "@/components/admin/SectionTabs";

export default function NotificationLayout() {
  const { t } = useTranslation();

  const tabs: AdminSectionTab[] = [
    {
      path: "/admin/notification/channels",
      label: t("notification.channels.title", "通知渠道"),
      icon: MessageSquare,
    },
    {
      path: "/admin/notification/general",
      label: t("notification.general.title", "通用事件"),
      icon: Bell,
    },
    {
      path: "/admin/notification/offline",
      label: t("notification.offline.title", "离线报警"),
      icon: ZapOff,
    },
  ];

  return (
    <div className="max-w-4xl space-y-3 km-admin-notification-layout">
      <SectionTabs ariaLabel={t("notification.title", "通知")} items={tabs} />
      <Outlet />
    </div>
  );
}
