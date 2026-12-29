import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const source = (path) => readFile(new URL(`../src/${path}`, import.meta.url), "utf8");

test("node management puts the heading and actions before the overview and filters", async () => {
  const toolbar = await source("pages/admin/servers/TableToolbar.tsx");
  const page = await source("pages/admin/index.tsx");
  const heading = toolbar.indexOf('t("admin.nodeTable.nodeList"');
  const add = toolbar.indexOf('t("admin.nodeTable.addNode"');
  const summary = toolbar.indexOf("{summary}");
  const search = toolbar.indexOf('aria-label={t("admin.nodeTable.searchByName"');
  assert.ok(heading >= 0 && heading < add && add < summary && summary < search,
    "reading order is title, add action, summary, search");
  assert.ok(page.includes("summary={"), "the live node overview is passed to the toolbar");
});

test("node overview gives traffic a full phone-width row and spells out both directions", async () => {
  const overview = await source("pages/admin/servers/MetricsOverview.tsx");
  assert.ok(overview.includes("grid-cols-2"), "summary has two columns rather than three cramped cards on phones");
  assert.ok(overview.includes('className="min-w-0 order-3 col-span-2 rounded-lg border border-border/60 bg-card px-2 py-2 sm:order-none sm:col-span-1 sm:px-3 sm:py-2.5"'), "traffic spans the phone summary grid");
  assert.ok(overview.includes('t("admin.overview.upload", "上行")'), "readable upload label");
  assert.ok(overview.includes('t("admin.overview.download", "下行")'), "readable download label");
  assert.doesNotMatch(overview, /text-\[(?:9|10)px\]/, "summary does not rely on undersized labels");
});

test("the fleet upgrade trigger has a visible text label at every width", async () => {
  const upgrade = await source("pages/admin/servers/UpgradeAgentButton.tsx");
  const trigger = upgrade.split("<Dialog.Trigger asChild>")[1]?.split("</Dialog.Trigger>")[0];
  const visibleLabel = trigger?.match(/<span[^>]*>([\s\S]*?)<\/span>/)?.[1] ?? "";
  assert.ok(visibleLabel.includes('t("admin.nodeTable.upgradeAgents"'),
    "the translated action is the visible label");
  assert.doesNotMatch(visibleLabel, /(?:sr-only|hidden)/, "the label is not replaced by an icon on phones");
});

test("mobile navigation uses the existing accessible Drawer with one explicit close control", async () => {
  const panel = await source("components/admin/AdminPanelBar.tsx");
  assert.ok(panel.includes('from "@/components/ui/drawer"'), "reuses the project's Drawer primitive");
  assert.ok(panel.includes("<DrawerTrigger asChild>"), "native trigger opens the modal");
  assert.ok(panel.includes("<DrawerContent") && panel.includes("<DrawerTitle"), "uses the named drawer overlay");
  assert.ok(panel.includes('aria-haspopup={isMobile ? "dialog" : undefined}'), "mobile trigger announces the dialog surface");
  assert.ok(panel.includes('id="admin-panel-navigation-mobile"'), "mobile drawer has its own controlled id");
  assert.ok(panel.includes('aria-labelledby="admin-panel-navigation-title"'), "dialog is labelled by its title");
  assert.equal((panel.match(/<DrawerClose asChild>/g) || []).length, 1, "only one visible close control");
});

test("status and group filters announce their selected values", async () => {
  const toolbar = await source("pages/admin/servers/TableToolbar.tsx");
  assert.ok(toolbar.includes("aria-pressed={selectedStatus === status}"), "status filters expose their pressed state");
  assert.ok(toolbar.includes("<Select.Root value={selectedGroup} onValueChange={setSelectedGroup}>"), "group selection is controlled by the page state");
  assert.ok(toolbar.includes('<label htmlFor="node-group-filter"'), "native group selection has a visible-to-assistive-technology label");
  const allOption = toolbar.match(/<Select\.Item value="all">([\s\S]*?)<\/Select\.Item>/)?.[1] ?? "";
  assert.ok(allOption.includes("{`全部分组 (${totalNodes})`}"), "the shim renders a readable selected label rather than the raw value");
});
