import { openClient } from "../sync/client";

export async function mountFixture(root, options = {}) {
  const fixture = await openClient(options);
  globalThis.pwaFixture = {
    ...fixture,
    forceForeground: async () => { await fixture.close(); await mountFixture(root, { foreground: true }); },
    lazy: async () => (await import("./lazy")).loadLazyScreen(fixture),
    offlineReady: async () => {
      const registration = await navigator.serviceWorker.ready;
      if (!navigator.serviceWorker.controller || !registration.active) return false;
      const channel = new MessageChannel();
      return await new Promise((resolve, reject) => {
        const timer = setTimeout(() => { channel.port1.close(); reject(new Error("Readiness handshake timed out.")); }, 3_000);
        channel.port1.onmessage = event => { clearTimeout(timer); channel.port1.close(); resolve(event.data.ok === true && event.data.shellReady === true); };
        registration.active.postMessage({ type: "sync-engine:pwa", version: 1, contractVersion: "vinext-notes/1",
          replicaKey: "main", id: crypto.randomUUID(), command: "hello" }, [channel.port2]);
      });
    },
  };
  root.textContent = "PWA fixture ready";
  root.setAttribute("data-testid", "pwa-state");
  return fixture.close;
}
