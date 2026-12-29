import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { once } from "node:events";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const frontend = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const evidenceRoot = process.env.FOCUS_EVIDENCE_DIR;
const chromiumBin = process.env.CHROMIUM_BIN || "/usr/bin/chromium";
const fixturePath = "/tests/node-action-focus.fixture.html";
const rowButton = "操作：合成节点";
const actions = [
  { menu: "编辑信息", title: "编辑信息" },
  { menu: "快捷续费 (+30天)", title: "确认节点已续费" },
  { menu: "账单管理", title: "账单管理" },
  { menu: "安装指令", title: "一键部署指令" },
  { menu: "删除节点", title: "删除服务器节点" },
];
const viewports = [390, 640, 1440];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

if (!evidenceRoot) {
  console.error("FOCUS_EVIDENCE_DIR must point to the allowed focus evidence directory");
  process.exit(2);
}

let vite;
let chromium;
let socket;
let sessionId;
let profileDir;
let protocolId = 0;
let requestFailures = [];
let pageExceptions = [];
let chromiumOutput = "";
let viteOutput = "";
let getViteOutput = () => viteOutput;
const pending = new Map();
const results = [];

async function getFreePort() {
  const server = createServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const { port } = server.address();
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return port;
}

async function waitForHttp(url, child, output) {
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`Vite exited early (${child.exitCode}): ${output()}`);
    try {
      const response = await fetch(url);
      if (response.ok) return;
    } catch {
      // Wait for the local Vite listener.
    }
    await sleep(100);
  }
  throw new Error(`Vite did not serve ${url}: ${output()}`);
}

async function waitForDevTools(port) {
  const deadline = Date.now() + 20000;
  let lastError = "DevToolsActivePort not found yet";
  while (Date.now() < deadline) {
    if (chromium.exitCode !== null) throw new Error(`Chromium exited early (${chromium.exitCode}): ${chromiumOutput}`);
    try {
      const activePort = (await readFile(join(profileDir, "DevToolsActivePort"), "utf8")).split("\n")[0].trim();
      const response = await fetch(`http://127.0.0.1:${activePort}/json/version`);
      if (response.ok) return { port: Number(activePort), version: await response.json() };
      lastError = `HTTP ${response.status} from local DevTools endpoint`;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    await sleep(50);
  }
  throw new Error(`Chromium did not publish a DevTools endpoint: ${lastError}; ${chromiumOutput}`);
}

function openProtocol(url) {
  socket = new WebSocket(url);
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("CDP WebSocket open timed out")), 10000);
    socket.addEventListener("open", () => {
      clearTimeout(timeout);
      socket.addEventListener("message", (event) => {
        if (typeof event.data !== "string") return;
        const message = JSON.parse(event.data);
        if (message.method === "Runtime.exceptionThrown") {
          pageExceptions.push(JSON.stringify(message.params?.exceptionDetails || { text: "page exception" }));
        }
        if (message.method === "Network.requestWillBeSent") {
          const requestUrl = message.params?.request?.url || "";
          if (new URL(requestUrl).pathname.startsWith("/api/")) requestFailures.push(requestUrl);
        }
        if (message.id !== undefined) {
          const waiter = pending.get(message.id);
          if (!waiter) return;
          pending.delete(message.id);
          if (message.error) waiter.reject(new Error(`${message.error.message} (${message.error.code})`));
          else waiter.resolve(message.result || {});
        }
      });
      socket.addEventListener("close", () => {
        for (const waiter of pending.values()) waiter.reject(new Error("CDP WebSocket closed"));
        pending.clear();
      });
      resolve();
    });
    socket.addEventListener("error", () => {
      clearTimeout(timeout);
      reject(new Error("CDP WebSocket failed"));
    }, { once: true });
  });
}

function cdp(method, params = {}, targetSessionId) {
  const id = ++protocolId;
  const message = { id, method, params };
  if (targetSessionId) message.sessionId = targetSessionId;
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`CDP timeout: ${method}`));
    }, 10000);
    pending.set(id, {
      resolve: (value) => { clearTimeout(timeout); resolve(value); },
      reject: (error) => { clearTimeout(timeout); reject(error); },
    });
    socket.send(JSON.stringify(message));
  });
}

async function evaluate(expression) {
  const response = await cdp("Runtime.evaluate", {
    expression,
    awaitPromise: true,
    returnByValue: true,
  }, sessionId);
  if (response.exceptionDetails) {
    throw new Error(response.exceptionDetails.exception?.description || response.exceptionDetails.text || "Runtime.evaluate failed");
  }
  return response.result?.value;
}

async function waitForState(predicate, description, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  let current;
  while (Date.now() < deadline) {
    current = await evaluate(`(() => {
      const row = document.querySelector('[data-testid="node-row"]');
      const trigger = row?.querySelector('button[aria-label=${JSON.stringify(rowButton)}]');
      const active = document.activeElement;
      const modal = [...document.querySelectorAll('[data-slot="dialog-content"]')];
      const menu = [...document.querySelectorAll('div')].find((el) => typeof el.className === 'string' && el.className.includes('min-w-[176px]'));
      return {
        href: location.href,
        title: document.title,
        bodyText: (document.body?.innerText || '').slice(0, 160),
        rowPresent: Boolean(row),
        triggerPresent: Boolean(trigger),
        triggerActive: Boolean(trigger && active === trigger),
        activeTag: active?.tagName || null,
        activeLabel: active?.getAttribute?.('aria-label') || null,
        activeText: (active?.innerText || active?.value || '').replace(/\\s+/g, ' ').trim().slice(0, 100),
        activeInDialog: Boolean(modal[0]?.contains(active)),
        activeIsCancel: Boolean(active?.tagName === 'BUTTON' && /^(取消|关闭)$/.test((active.innerText || '').replace(/\\s+/g, ' ').trim())),
        modalCount: modal.length,
        modalRole: modal[0]?.getAttribute('role') || null,
        modalAriaModal: modal[0]?.getAttribute('aria-modal') || null,
        modalTitle: modal[0]?.querySelector('[data-slot="dialog-title"]')?.innerText?.replace(/\\s+/g, ' ').trim() || '',
        menuItems: menu ? [...menu.querySelectorAll('button')].map((button) => button.innerText.replace(/\\s+/g, ' ').trim()) : [],
        events: window.__focusTest?.events?.slice(-12) || [],
      };
    })()`);
    if (predicate(current)) return current;
    await sleep(40);
  }
  throw new Error(`Timed out waiting for ${description}; last state=${JSON.stringify(current)}`);
}

async function pressKey(key) {
  const virtualKeyCode = { Tab: 9, Enter: 13, Escape: 27 }[key];
  if (!virtualKeyCode) throw new Error(`Unsupported key ${key}`);
  await cdp("Input.dispatchKeyEvent", {
    type: key === "Enter" ? "rawKeyDown" : "keyDown",
    key,
    code: key,
    windowsVirtualKeyCode: virtualKeyCode,
    nativeVirtualKeyCode: virtualKeyCode,
  });
  if (key === "Enter") {
    await cdp("Input.dispatchKeyEvent", { type: "char", key, code: key, text: "\r", unmodifiedText: "\r" });
  }
  await cdp("Input.dispatchKeyEvent", {
    type: "keyUp",
    key,
    code: key,
    windowsVirtualKeyCode: virtualKeyCode,
    nativeVirtualKeyCode: virtualKeyCode,
  }, sessionId);
}

async function ensureTriggerFocused() {
  for (let attempt = 0; attempt <= 10; attempt += 1) {
    const state = await evaluate(`(() => {
      const row = document.querySelector('[data-testid="node-row"]');
      const trigger = row?.querySelector('button[aria-label=${JSON.stringify(rowButton)}]');
      return { exists: Boolean(trigger), focused: Boolean(trigger && document.activeElement === trigger) };
    })()`);
    if (!state.exists) throw new Error("Synthetic node action trigger is missing");
    if (state.focused) return;
    await pressKey("Tab");
    await sleep(25);
  }
  throw new Error("Trusted Tab events did not reach the node action button");
}

async function openAction(action) {
  await ensureTriggerFocused();
  await pressKey("Enter");
  let state = await waitForState((value) => value.menuItems.length === actions.length, "row action menu");
  const itemIndex = actions.indexOf(action);
  for (let step = 0; step <= itemIndex; step += 1) await pressKey("Tab");
  state = await waitForState((value) => value.activeText === action.menu, `keyboard focus on ${action.menu}`);
  assert.equal(state.activeText, action.menu, `focused menu item for ${action.menu}`);
  await pressKey("Enter");
  state = await waitForState((value) => value.modalCount === 1 && value.modalTitle.includes(action.title), `${action.title} dialog`);
  assert.equal(state.modalCount, 1, `${action.title} opens one real Radix dialog`);
  assert.ok(state.modalTitle.includes(action.title), `dialog title is ${action.title}`);
}

async function closeWithEscape(action, viewport) {
  await openAction(action);
  await pressKey("Escape");
  await waitForState((value) => value.modalCount === 0, `${action.title} dialog to close`);
  const state = await waitForState((value) => value.triggerPresent, "row action button after close");
  results.push({
    viewport,
    action: action.title,
    close: "Escape",
    dialogOpened: true,
    returnedToRow: state.triggerActive,
    activeTag: state.activeTag,
    activeLabel: state.activeLabel,
    activeText: state.activeText,
  });
}

function startChild(command, args, options) {
  const child = spawn(command, args, { ...options, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  child.stdout.on("data", (chunk) => { output += chunk.toString(); });
  child.stderr.on("data", (chunk) => { output += chunk.toString(); });
  return { child, output: () => output };
}

async function stopChild(child) {
  if (!child || child.exitCode !== null) return;
  try { process.kill(-child.pid, "SIGTERM"); } catch { /* already stopped */ }
  await Promise.race([once(child, "exit").catch(() => {}), sleep(1500)]);
  if (child.exitCode === null) {
    try { process.kill(-child.pid, "SIGKILL"); } catch { /* already stopped */ }
  }
}

async function main() {
  await import("node:fs/promises").then(({ mkdir }) => mkdir(evidenceRoot, { recursive: true }));
  const port = await getFreePort();
  const localUrl = `http://127.0.0.1:${port}${fixturePath}`;
  const viteEntry = resolve(frontend, "node_modules/vite/bin/vite.js");
  const viteProcess = startChild(process.execPath, [
    viteEntry,
    "--config", resolve(frontend, "tests/node-action-focus.vite.config.mjs"),
    "--force",
    "--host", "127.0.0.1", "--port", String(port), "--strictPort",
  ], {
    cwd: frontend,
    env: { ...process.env, VITE_API_TARGET: "http://127.0.0.1:9" },
  });
  vite = viteProcess.child;
  getViteOutput = viteProcess.output;
  await waitForHttp(localUrl, vite, viteProcess.output);

  profileDir = await mkdtemp(join(evidenceRoot, ".node-focus-chromium-"));
  chromium = spawn(chromiumBin, [
    "--headless=new",
    "--no-sandbox",
    "--disable-gpu",
    "--disable-dev-shm-usage",
    "--disable-background-networking",
    "--disable-component-update",
    "--no-first-run",
    "--no-default-browser-check",
    "--remote-debugging-address=127.0.0.1",
    "--remote-debugging-port=0",
    `--user-data-dir=${profileDir}`,
    "about:blank",
  ], { detached: true, stdio: ["ignore", "pipe", "pipe"] });
  chromium.stdout.on("data", (chunk) => { chromiumOutput += chunk.toString(); });
  chromium.stderr.on("data", (chunk) => { chromiumOutput += chunk.toString(); });
  const devtools = await waitForDevTools(0);
  const targetsResponse = await fetch(`http://127.0.0.1:${devtools.port}/json/list`);
  assert.equal(targetsResponse.ok, true, "local Chromium exposes its page target list");
  const targets = await targetsResponse.json();
  const pageTarget = targets.find((target) => target.type === "page");
  assert.ok(pageTarget?.webSocketDebuggerUrl, "Chromium has a page-level CDP endpoint");
  await openProtocol(pageTarget.webSocketDebuggerUrl);
  sessionId = undefined;
  await cdp("Page.enable");
  await cdp("Runtime.enable");
  await cdp("Network.enable");

  for (const width of viewports) {
    await cdp("Emulation.setDeviceMetricsOverride", {
      width,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    });
    if (width === viewports[0]) {
      await cdp("Page.navigate", { url: `${localUrl}?viewport=${width}` });
      await waitForState((value) => value.triggerPresent, `fixture at ${width}px`);
    }
    for (const action of actions) await closeWithEscape(action, width);
  }

  // Exercise a visible Cancel button with trusted Tab/Enter events as well as Escape.
  await cdp("Emulation.setDeviceMetricsOverride", { width: 390, height: 900, deviceScaleFactor: 1, mobile: false });
  await openAction(actions[0]);
  let cancel = await waitForState((value) => value.activeIsCancel, "edit dialog Cancel button").catch(() => null);
  for (let attempt = 0; !cancel && attempt < 40; attempt += 1) {
    await pressKey("Tab");
    cancel = await evaluate(`(() => {
      const active = document.activeElement;
      return Boolean(active?.tagName === 'BUTTON' && /^(取消|关闭)$/.test((active.innerText || '').replace(/\\s+/g, ' ').trim()) && active.closest('[role="dialog"]'));
    })()`);
  }
  assert.ok(cancel, "trusted Tab reaches the visible edit dialog Cancel button");
  await pressKey("Enter");
  await waitForState((value) => value.modalCount === 0, "edit dialog Cancel to close");
  const cancelState = await waitForState((value) => value.triggerPresent, "row action button after Cancel");
  results.push({
    viewport: 390,
    action: actions[0].title,
    close: "Cancel via Tab/Enter",
    dialogOpened: true,
    returnedToRow: cancelState.triggerActive,
    activeTag: cancelState.activeTag,
    activeLabel: cancelState.activeLabel,
    activeText: cancelState.activeText,
  });

  // A detached row is a local lifecycle probe only; no delete confirmation is submitted.
  await openAction(actions[4]);
  await evaluate(`(() => {
    const trigger = document.querySelector('[data-testid="node-row"] button[aria-label=${JSON.stringify(rowButton)}]');
    window.__focusTest.detachedTrigger = trigger;
    const nativeFocus = trigger.focus.bind(trigger);
    trigger.focus = (...args) => {
      window.__focusTest.detachedFocusCalls += 1;
      return nativeFocus(...args);
    };
    window.__focusFixture.removeRow();
  })()`);
  const detached = await waitForState((value) => !value.rowPresent && value.modalCount === 0, "synthetic row unmount");
  const detachedState = await evaluate(`(() => ({
    triggerDisconnected: Boolean(window.__focusTest.detachedTrigger && !window.__focusTest.detachedTrigger.isConnected),
    detachedFocusCalls: window.__focusTest.detachedFocusCalls,
  }))()`);
  assert.equal(detachedState.triggerDisconnected, true, "synthetic row trigger is actually detached");
  assert.equal(detachedState.detachedFocusCalls, 0, "no focus() call is made on an unmounted row trigger");

  const apiRequests = await evaluate("window.__focusTest.requests");
  const refreshes = await evaluate("window.__focusTest.refreshes");
  assert.deepEqual(apiRequests, [], "read-only traces make no API requests");
  assert.equal(refreshes, 0, "read-only traces do not refresh or mutate node state");
  assert.deepEqual(requestFailures, [], "no browser request reached an /api endpoint");
  assert.deepEqual(pageExceptions, [], "fixture has no uncaught page exceptions");

  const focusFailures = results.filter((result) => !result.returnedToRow);
  console.log(JSON.stringify({
    status: focusFailures.length === 0 ? "PASS" : "FAIL_FOCUS_RETURN",
    browser: "headless Chromium via CDP Input.dispatchKeyEvent",
    viewportWidths: viewports,
    attachedDialogTraces: results.length,
    passedFocusTraces: results.length - focusFailures.length,
    focusFailures,
    detachedTrigger: detachedState,
    apiRequests,
    refreshes,
    networkApiRequests: requestFailures,
    pageExceptions,
    traces: results,
  }, null, 2));
  process.exitCode = focusFailures.length === 0 ? 0 : 1;
}

try {
  await main();
} catch (error) {
  console.error(JSON.stringify({
    status: "HARNESS_ERROR",
    error: error instanceof Error ? error.stack : String(error),
    pageExceptions,
    networkApiRequests: requestFailures,
    viteOutput: getViteOutput(),
    chromiumOutput,
  }, null, 2));
  process.exitCode = 2;
} finally {
  if (socket?.readyState === WebSocket.OPEN) socket.close();
  await stopChild(chromium);
  await stopChild(vite);
  if (profileDir) await rm(profileDir, { recursive: true, force: true });
}
