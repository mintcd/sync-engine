# Company PWA Example

A self-contained runnable example proving the full `sync-engine` stack:

- Shared [sync.config.ts](./sync.config.ts) (`defineSchema` + `defineSyncConfig`)
- Fail-closed `HttpOnly` cookie authorization ([authorize.ts](./authorize.ts))
- Generated Cloudflare Worker `/sync` endpoint backed by local Miniflare D1
- Generated browser Service Worker (`/sync-sw.js`)
- Live queries (`engine.watch()`), cyclic atomic transactions, cross-row constraint checks (`Employee.salary ≤ Employee.manager.salary`), and multi-tab `BroadcastChannel` updates ([app.ts](./app.ts))

## Run locally in your browser

From the repository root (Node.js 24, no extra dependencies required):

```powershell
node examples/company-pwa/dev.ts
```

Open **`http://127.0.0.1:8787`** in **two browser tabs**:

1. Click **1. Seed cyclic company** in Tab 1—both tabs populate live.
2. Open DevTools → **Network → Offline** in Tab 1 and click **2. Raise Sam +10**—Tab 1 updates optimistically (`pending: 1`) while offline.
3. Click **3. Lower Ada to 60**—rejected immediately because `Sam.salary ≤ Sam.manager.salary` would fail.
4. Go back **Online**—the Service Worker / reconnect syncs pending writes to D1 and updates Tab 2 live.

## Run automated end-to-end self-check

```powershell
node examples/company-pwa/dev.ts --check
```
