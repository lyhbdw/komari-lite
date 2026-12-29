import { Outlet } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { Globe, Shield, Users } from "lucide-react";
import SectionTabs, { type AdminSectionTab } from "@/components/admin/SectionTabs";

export default function SettingLayout() {
  const { t } = useTranslation();

  const tabs: AdminSectionTab[] = [
    {
      path: "/admin/settings/site",
      label: t("settings.site.title", "站点设置"),
      icon: Globe,
    },
    {
      path: "/admin/settings/general",
      label: t("settings.general.title", "网络与安全"),
      icon: Shield,
    },
    {
      path: "/admin/settings/sessions",
      label: t("sessions.title", "会话管理"),
      icon: Users,
    },
  ];

  return (
    <div className="max-w-4xl space-y-3 km-admin-settings-layout">
      <SectionTabs ariaLabel={t("settings.title", "设置")} items={tabs} />
      <Outlet />
    </div>
  );
}
