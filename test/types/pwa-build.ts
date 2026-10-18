import { syncEnginePwa } from "@mintcd/sync-engine/integrations/vinext/pwa";
import type { SyncEnginePwaOptions, VinextPwaConfig } from "@mintcd/sync-engine/integrations/vinext/pwa";
import type { VinextGeneratorConfig } from "@mintcd/sync-engine/integrations/vinext";
import type { Plugin, UserConfig } from "vite";

// Consumer compilation and node --test both load this module; construction stays explicit.
function configurePwaBuild(): UserConfig {
  const pwa: VinextPwaConfig = {
    appId: "notes", workerModule: "sync/worker.ts", offlineEntry: "offline/entry.tsx",
    scope: "/notes/", navigationPaths: ["/notes/", "/notes/edit"],
    publicAssets: ["/notes/font.woff2"],
    manifest: {
      id: "/notes/", name: "Offline notes", shortName: "Notes", startUrl: "/notes/",
      scope: "/notes/", display: "standalone", backgroundColor: "#ffffff", themeColor: "#112233",
      icons: [
        { src: "/notes/icon-192.png", sizes: "192x192", type: "image/png" },
        { src: "/notes/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
      ],
    },
  };
  const config: VinextGeneratorConfig = { version: 1, contractVersion: "notes/1", pwa };
  const options: SyncEnginePwaOptions = { config, register: "auto" };
  const plugin: Plugin = syncEnginePwa(options);
  const manual: Plugin = syncEnginePwa({ config: "./sync.config.json", register: "manual" });
  // @ts-expect-error Registration policy is explicit; arbitrary strings are unsupported.
  syncEnginePwa({ config, register: "background-only" });
  // @ts-expect-error This plugin does not accept arbitrary credentials in build configuration.
  syncEnginePwa({ config, token: "private" });
  return { plugins: [plugin, manual] };
}
void configurePwaBuild;
