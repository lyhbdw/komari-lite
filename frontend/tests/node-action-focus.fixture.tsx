import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import i18next from "i18next";
import { I18nextProvider } from "react-i18next";
import { NodeDetailsContext, type NodeDetail } from "../src/contexts/node-details-context";
import { ActionButtons } from "../src/pages/admin/servers/NodeTable";
import "../src/global.css";

declare global {
  interface Window {
    __focusTest: {
      requests: string[];
      refreshes: number;
      detachedTrigger?: HTMLButtonElement;
      detachedFocusCalls: number;
      events: string[];
    };
    __focusFixture: { removeRow: () => void };
  }
}

const node: NodeDetail = {
  uuid: "00000000-0000-4000-8000-000000000001",
  token: "fixture-token",
  name: "合成节点",
  cpu_name: "Synthetic CPU",
  virtualization: "kvm",
  arch: "x86_64",
  cpu_cores: 2,
  os: "Linux",
  gpu_name: "",
  ipv4: "192.0.2.1",
  ipv6: "",
  region: "US",
  mem_total: 1024,
  swap_total: 0,
  disk_total: 4096,
  version: "0.0.0-fixture",
  weight: 1,
  price: 0,
  premium: 0,
  premium_currency: "¥",
  public_remark: "",
  group: "fixture",
  billing_cycle: 30,
  expired_at: "2035-01-01T00:00:00.000Z",
  created_at: "2030-01-01T00:00:00.000Z",
  updated_at: "2030-01-01T00:00:00.000Z",
  currency: "$",
  auto_renewal: false,
  tags: "",
};

window.__focusTest = { requests: [], refreshes: 0, detachedFocusCalls: 0, events: [] };
window.addEventListener("keydown", (event) => window.__focusTest.events.push(`keydown:${event.key}`));
window.addEventListener("keyup", (event) => window.__focusTest.events.push(`keyup:${event.key}`));
document.addEventListener("click", (event) => {
  const target = event.target instanceof Element ? event.target : null;
  window.__focusTest.events.push(`click:${target?.closest("button")?.innerText?.trim() || target?.tagName || "unknown"}`);
});
window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  window.__focusTest.requests.push(`${init?.method ?? "GET"} ${url}`);
  return new Response(null, { status: 204 });
};

export function Fixture() {
  const [rowPresent, setRowPresent] = useState(true);
  window.__focusFixture = { removeRow: () => setRowPresent(false) };
  return (
    <NodeDetailsContext.Provider
      value={{
        nodeDetail: [node],
        isLoading: false,
        error: null,
        refresh: () => { window.__focusTest.refreshes += 1; },
      }}
    >
      <I18nextProvider i18n={i18nextInstance}>
        <main className="min-h-screen p-4">
          <h1 className="mb-4 text-base font-semibold">只读节点操作焦点测试</h1>
          {rowPresent ? (
            <div role="row" aria-label={`节点 ${node.name}`} data-testid="node-row" className="w-full max-w-xl">
              <ActionButtons node={node} settings={{ script_domain: "" }} />
            </div>
          ) : (
            <p data-testid="row-removed">合成节点行已卸载</p>
          )}
        </main>
      </I18nextProvider>
    </NodeDetailsContext.Provider>
  );
}

const i18nextInstance = i18next.createInstance();
await i18nextInstance.init({
  lng: "zh-CN",
  fallbackLng: false,
  resources: {},
  interpolation: { escapeValue: false },
});

createRoot(document.getElementById("root")!).render(<Fixture />);
