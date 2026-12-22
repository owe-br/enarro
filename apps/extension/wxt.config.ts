import { defineConfig } from "wxt";
import { EXTENSION_PUBLIC_KEY, THEME } from "@enarro/shared";
import { themeScript } from "@gusnips/vite/theme";

// The store public key keeps dev, unpacked and store builds on the same identity.
// ENARRO_EXTENSION_KEY is an explicit override for isolated development forks.
const extensionKey = process.env.ENARRO_EXTENSION_KEY?.trim() || EXTENSION_PUBLIC_KEY;

export default defineConfig({
  modules: ["@wxt-dev/module-react"],
  srcDir: "src",
  outDir: "dist",
  zip: { name: "enarro" },
  manifest: {
    name: "__MSG_extName__",
    description: "__MSG_extDescription__",
    default_locale: "en",
    key: extensionKey,
    minimum_chrome_version: "118",
    permissions: [
      "activeTab",
      "alarms",
      "tabs",
      "scripting",
      "debugger",
      "tabCapture",
      "offscreen",
      "sidePanel",
      // Tells the person when an AI app starts a recording or needs them (modules/mcp/notices.ts).
      "notifications",
      "storage",
      "unlimitedStorage",
      // Header rules on the extension's own calls to a connected AI (modules/agent/provider-rules.ts).
      "declarativeNetRequestWithHostAccess",
    ],
    // Only a separate choice in plan review can grant access to Chrome's exact new-tab event.
    optional_permissions: ["webNavigation"],
    optional_host_permissions: ["https://*/*", "http://*/*"],
    icons: { 16: "icons/16.png", 32: "icons/32.png", 48: "icons/48.png", 128: "icons/128.png" },
    action: { default_title: "__MSG_actionTitle__" },
    side_panel: { default_path: "sidepanel.html" },
  },
  vite: () => ({
    build: { modulePreload: false },
    // The person's theme before first paint: one classic script file per page, as the extension CSP needs.
    plugins: [themeScript(THEME)],
  }),
});
