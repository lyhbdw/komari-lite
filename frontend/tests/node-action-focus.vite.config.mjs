import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const frontend = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const localUiDependencies = {
  name: "node-action-focus-local-fixtures",
  enforce: "pre",
  resolveId(source) {
    if (source.includes("theme/src/utils/billingCore")) {
      return resolve(frontend, "tests/node-action-focus.billing-fixture.ts");
    }
    if (source.includes("theme/src/utils/unitCore")) {
      return resolve(frontend, "tests/node-action-focus.unit-fixture.ts");
    }
    if (source.includes("theme/src/utils/regionCore")) {
      return resolve(frontend, "tests/node-action-focus.region-fixture.ts");
    }
    if (source.includes("theme/src/lib/utils")) {
      return resolve(frontend, "tests/node-action-focus.cn-fixture.ts");
    }
    return null;
  },
};

export default defineConfig({
  root: frontend,
  plugins: [localUiDependencies, react(), tailwindcss()],
  resolve: {
    alias: [
      { find: "@", replacement: resolve(frontend, "src") },
      { find: "@radix-ui/themes", replacement: resolve(frontend, "src/components/ui/radix-shim.tsx") },
    ],
  },
  optimizeDeps: {
    entries: [resolve(frontend, "tests/node-action-focus.fixture.html")],
  },
});
