import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { spawnSync } from "node:child_process";

const source = async (path) => readFile(resolve("src", path), "utf8");

test("overflowing tables expose a scrollable, named region and visible hint", async () => {
  const table = await source("components/ui/table.tsx");
  assert.ok(/ResizeObserver/.test(table), "measures table overflow");
  assert.ok(/role=\{isOverflowing \? "region" : undefined\}/.test(table), "names overflowing region");
  assert.ok(/const scrollHint = t\("common\.table_scroll_hint"/.test(table), "defines translated scroll instruction");
  assert.ok(/aria-label=\{isOverflowing \? scrollHint : undefined\}/.test(table), "announces scroll instruction");
  assert.ok(/tabIndex=\{isOverflowing \? 0 : undefined\}/.test(table), "makes overflow region keyboard-focusable");
  assert.ok(/左右滑动查看更多列/.test(table), "shows a visible scroll hint");
});

test("admin data tables keep their action column visible while horizontally scrolling", async () => {
  for (const path of [
    "pages/admin/servers/NodeTable.tsx",
    "pages/admin/pingTask_Task.tsx",
    "pages/admin/pingTask_Server.tsx",
    "pages/admin/sessions.tsx",
  ]) {
    const text = await source(path);
    const pinnedCells = (text.match(/sticky right-0/g) || []).length;
    assert.ok(pinnedCells >= 2, `${path} pins both the action header and row cell`);
  }
});

test("node selection and settings controls expose their visible names", async () => {
  const nodes = await source("pages/admin/servers/NodeTable.tsx");
  const notifications = await source("pages/admin/notification/channels.tsx");
  const site = await source("pages/admin/settings/site.tsx");
  const account = await source("pages/admin/account.tsx");

  assert.ok(/aria-label=\{t\("admin\.nodeTable\.selectAll"/.test(nodes), "names select-all checkbox");
  assert.ok(/aria-label=\{t\("admin\.nodeTable\.selectNode"/.test(nodes), "names each node checkbox");
  assert.ok(/aria-label=\{t\("settings\.notification\.enable"/.test(notifications), "names notification switch");
  assert.ok(/aria-label=\{t\("settings\.site\.ssrf_protection_enabled"/.test(site), "names SSRF switch");
});

test("ping view controls announce their selected state", async () => {
  const ping = await source("pages/admin/pingTask.tsx");
  assert.ok(/aria-pressed=\{activeTab === "task"\}/.test(ping), "announces task view selection");
  assert.ok(/aria-pressed=\{activeTab === "server"\}/.test(ping), "announces server view selection");
});

test("account username heading is explicitly associated with its input", async () => {
  const account = await source("pages/admin/account.tsx");
  assert.ok(/<label htmlFor="admin-username-input"/.test(account), "uses a bound label instead of a placeholder name");
});

test("zero-result node filters render an explanatory empty state", async () => {
  const nodes = await source("pages/admin/servers/NodeTable.tsx");
  assert.ok(/localNodes\.length === 0/.test(nodes), "branches on an empty filtered node list");
  assert.ok(/当前筛选条件下没有节点/.test(nodes), "explains the zero-result filter state");
});

test("node detail trigger and drawer expose keyboard and dialog semantics", async () => {
  const detail = await source("pages/admin/servers/DetailView.tsx");
  const drawer = await source("components/ui/drawer.tsx");

  assert.ok(detail.includes('admin.nodeDetail.openDetails'), "uses a named native button for node details");
  assert.ok(detail.includes('<DrawerContent aria-labelledby={`node-detail-title-${node.uuid}`}>'), "associates the dialog with its visible title");
  assert.ok(detail.includes('id={`node-detail-title-${node.uuid}`}'), "provides a stable title id per node");
  assert.ok(detail.includes('gpuName.toLowerCase() !== "none"'), "does not render the agent's string sentinel as a GPU model");
  assert.ok(drawer.includes("focusableElements") && drawer.includes("onKeyDown={handleKeyDown}"), "keeps keyboard focus inside the open drawer");
  assert.ok(drawer.includes("previousFocusRef.current") && drawer.includes("previousFocus.focus({ preventScroll: true })"), "restores focus to the opener when the drawer closes");
});

test("mobile node toolbar and row actions have usable names and touch targets", async () => {
  const toolbar = await source("pages/admin/servers/TableToolbar.tsx");
  const nodes = await source("pages/admin/servers/NodeTable.tsx");

  assert.ok(toolbar.includes('aria-label={t("admin.nodeTable.searchByName"'), "gives search an accessible name");
  assert.ok(toolbar.includes("basis-full") && toolbar.includes("lg:basis-auto"), "lets mobile search use a full row");
  assert.ok(nodes.includes('className="size-9 rounded-md border border-border/60'), "makes the mobile action trigger at least 36px");
});

test("table scroll guidance is visible before an overflowing table", async () => {
  const table = await source("components/ui/table.tsx");
  const hint = table.indexOf("{isOverflowing && (");
  const container = table.indexOf("ref={containerRef}");
  assert.ok(hint >= 0 && hint < container, "places the scroll cue beside the table header, not after all rows");
});

test("audit log page exposes a type filter through the supported API query", async () => {
  const logs = await source("pages/admin/log.tsx");
  const router = await readFile(resolve("../web/router/router.go"), "utf8");
  assert.ok(logs.includes('aria-label={t("logs.filter_type"'), "labels the log-type filter");
  assert.ok(logs.includes('params.set("msg_type", msgType)'), "sends the selected type to the API");
  assert.ok(router.includes('WithQuery("limit", "page", "msg_type")'), "allows the logs endpoint to bind the filter");
});

test("Radix compatibility shim has no ESLint errors", async () => {
  const lint = spawnSync(
    process.execPath,
    [resolve("node_modules/eslint/bin/eslint.js"), "src/components/ui/radix-shim.tsx", "--format", "json"],
    { encoding: "utf8" }
  );
  assert.equal(lint.error, undefined, lint.error?.message);
  const [result] = JSON.parse(lint.stdout);
  assert.equal(result.errorCount, 0, result.messages.map((message) => message.message).join("\\n"));
});

test("reported small controls have at least 32px hit-target dimensions", async () => {
  const switchSource = await source("components/ui/switch.tsx");
  const account = await source("pages/admin/account.tsx");
  const providerFields = await source("utils/renderProviders.tsx");
  const ping = await source("pages/admin/pingTask_Task.tsx");
  const logs = await source("pages/admin/log.tsx");

  assert.ok(/h-8 w-11/.test(switchSource), "switch has a minimum 32px height");
  assert.ok(/size-10/.test(account), "password reveal buttons have 40px targets");
  assert.ok(/size-10/.test(providerFields), "secret reveal buttons have 40px targets");
  assert.ok(/size-10/.test(ping), "probe row controls have 40px targets");
  assert.ok(/size-10/.test(logs), "log pagination controls have 40px targets");
});
