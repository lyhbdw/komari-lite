import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

const source = (path) => readFile(resolve("src", path), "utf8");

test("mobile admin navigation is an accessible drawer that is inert while closed", async () => {
  const panel = await source("components/admin/AdminPanelBar.tsx");
  const drawer = await source("components/ui/drawer.tsx");

  assert.ok(panel.includes('aria-expanded={sidebarOpen}'), "menu button announces whether navigation is open");
  const navigationToggle = panel.split("const navigationToggleButton = (")[1]?.split("const sidebarContent = (")[0] ?? "";
  assert.ok(navigationToggle.includes("<Menu size={16} />"), "the same menu glyph remains when navigation is open and closed");
  assert.doesNotMatch(navigationToggle, /<X\s+size=\{16\}/, "desktop toggle does not look like a separate close-UI control");
  assert.ok(panel.includes('const navigationId = isMobile ? "admin-panel-navigation-mobile" : "admin-panel-navigation-desktop";'), "navigation id follows the active surface");
  assert.ok(panel.includes("aria-controls={navigationId}"), "menu button points to the active navigation region");
  assert.ok(panel.includes('id="admin-panel-navigation-desktop"'), "desktop navigation has a stable controlled id");
  assert.ok(panel.includes('id="admin-panel-navigation-mobile"'), "mobile navigation has a distinct controlled id");
  assert.doesNotMatch(panel, /id="admin-panel-navigation"/, "does not render duplicate navigation ids");
  assert.ok(panel.includes('aria-hidden={!sidebarOpen}'), "closed navigation is hidden from assistive technology");
  assert.ok(panel.includes('inert={!sidebarOpen}'), "closed navigation cannot receive focus");
  assert.ok(panel.includes("open={isMobile && sidebarOpen}"), "drawer visibility follows mobile navigation state");
  assert.ok(drawer.includes('open ? "opacity-100" : "pointer-events-none opacity-0"'), "closed backdrop cannot cover or intercept content");
  assert.ok(panel.includes('setSidebarOpen(false)'), "navigation can close without activating a link");
});

test("compact admin metrics retain finance, live traffic, and expiring-node information", async () => {
  const overview = await source("pages/admin/servers/MetricsOverview.tsx");

  for (const marker of [
    "admin.overview.financial_overview",
    "monthlyCostStats.totalCNY",
    "formatBytes(trafficStats.totalBytes)",
    "formatBytesPerSecond(trafficStats.speedUp)",
    "formatBytesPerSecond(trafficStats.speedDown)",
    "admin.overview.expiring_soon",
    "type=\"button\"",
    "aria-pressed={isExpiringActive}",
    "setSelectedStatus(isExpiringActive ? \"all\" : \"expiring\")",
  ]) {
    assert.ok(overview.includes(marker), `retains metric ${marker}`);
  }
});

test("settings and notification sub-navigation share one compact responsive component", async () => {
  const tabs = await source("components/admin/SectionTabs.tsx");
  const settings = await source("pages/admin/settings/_layout.tsx");
  const notifications = await source("pages/admin/notification/_layout.tsx");

  assert.ok(settings.includes("<SectionTabs"), "settings uses the shared tab bar");
  assert.ok(notifications.includes("<SectionTabs"), "notifications use the shared tab bar");
  assert.ok(tabs.includes("overflow-x-auto"), "narrow screens can reach every tab");
  assert.ok(tabs.includes('aria-current={isActive ? "page" : undefined}'), "current page is announced");
});

test("shared dropdown menu actions remain keyboard-reachable native buttons", async () => {
  const shim = await source("components/ui/radix-shim.tsx");
  const item = shim.slice(shim.indexOf('Item: ({ onClick, className, children }'));

  assert.ok(item.includes('<button'), "menu actions can receive keyboard focus");
  assert.ok(item.includes('type="button"'), "menu actions do not submit surrounding forms");
  assert.ok(item.includes("min-h-9"), "menu actions keep a minimum 36px touch target");
});

test("desktop node actions remain available from the compact per-row action menu", async () => {
  const nodes = await source("pages/admin/servers/NodeTable.tsx");

  for (const marker of [
    "admin.nodeEdit.editInfo",
    "admin.nodeTable.renewOneCycle",
    "admin.nodeTable.billing",
    "admin.nodeTable.installCommand",
    "common.delete",
    "DropdownMenu.Content",
  ]) {
    assert.ok(nodes.includes(marker), `retains node action ${marker}`);
  }
  const actionButtons = nodes.slice(nodes.indexOf("const ActionButtons ="));
  assert.ok(!actionButtons.includes("if (isMobile)"), "desktop and mobile share one overflow menu");
  assert.ok(actionButtons.includes('aria-label={`${t("common.actions", "操作")}：${node.name}`}'), "row action names include the node");
});

test("select options unregister when a dynamic item unmounts", async () => {
  const shim = await source("components/ui/radix-shim.tsx");
  assert.ok(shim.includes("unregisterItem"), "select context exposes option cleanup");
  assert.ok(shim.includes("React.useId()"), "each option has a stable registration id");
  const item = shim.slice(shim.indexOf("Item: ({ value, children }"));
  assert.ok(item.includes("return () => unregisterItem(itemId)"), "unmount removes the option registration");
});
