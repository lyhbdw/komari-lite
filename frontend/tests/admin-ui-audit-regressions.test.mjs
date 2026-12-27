import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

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
