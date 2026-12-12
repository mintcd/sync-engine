"use client";
import { useEffect, useMemo, useState } from "react";
import { createSyncConfig } from "@mintcd/sync-engine-vinext";
import { useSyncEngine } from "../../sync/generated";

export default function HookPage() {
  const [consumers, setConsumers] = useState(2);
  const [accountId, setAccount] = useState("alice");
  const [signIn, setSignIn] = useState(0);
  const [renderCount, setRenderCount] = useState(0);
  const [deploymentVersion, setDeploymentVersion] = useState();
  const config = useMemo(() => createSyncConfig({
    accountId, streamId: `generated-fixture/${accountId}/hooks`, initialize: true, autoSync: false,
    ...(deploymentVersion === undefined ? {} : { deploymentVersion }),
  }), [accountId, signIn, deploymentVersion]);
  const states = useMemo(() => new Map(), []);
  useEffect(() => {
    const readyEngine = () => {
      const engine = [...states.values()].find(state => state.phase === "ready")?.engine;
      if (!engine) throw new Error("Hook engine is not ready.");
      return engine;
    };
    let previous;
    globalThis.generatedHookFixture = {
      consumers: setConsumers,
      switchAccount: setAccount,
      signInAgainSameAccount: () => setSignIn(value => value + 1),
      rerender: () => setRenderCount(value => value + 1),
      switchDeployment: setDeploymentVersion,
      logout: () => states.get("first").logoutSync(),
      snapshot: () => ({
        first: states.get("first")?.phase,
        second: states.get("second")?.phase,
        accountId: states.get("first")?.accountId,
        deploymentVersion: states.get("first")?.deploymentVersion,
        shared: states.get("first")?.engine === states.get("second")?.engine,
        replaced: previous !== undefined && previous !== states.get("first")?.engine,
        errors: [...states.values()].filter(state => state.phase === "error").map(state => String(state.error)),
      }),
      remember: () => { previous = readyEngine(); },
      insert: () => readyEngine().from("notes").insert({ id: "hook-note", title: "Shared hook", folderId: "inbox" }),
      read: () => readyEngine().from("notes").get(["hook-note"]),
      status: () => readyEngine().status(),
      sync: () => readyEngine().sync(),
      sync: () => readyEngine().sync(),
      previousClosed: () => previous.getSnapshot().phase === "closed",
    };
    return () => { delete globalThis.generatedHookFixture; };
  }, [states]);
  return <main data-render-count={renderCount}><h1>Generated hook fixture</h1>
    {consumers >= 1 && <Probe name="first" config={config} states={states} />}
    {consumers >= 2 && <Probe name="second" config={config} states={states} />}
  </main>;
}

function Probe({ name, config, states }) {
  const state = useSyncEngine(config);
  useEffect(() => {
    states.set(name, { ...state, accountId: config.accountId, deploymentVersion: config.deploymentVersion });
    return () => { states.delete(name); };
  }, [name, config.accountId, config.deploymentVersion, state, states]);
  return <output data-testid={`hook-${name}`}>{state.phase}</output>;
}
