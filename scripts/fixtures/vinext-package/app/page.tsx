"use client";
import { useEffect } from "react";
import { mountFixture } from "../offline/ui";
export default function Page() {
  useEffect(() => {
    let close;
    let stopped = false;
    const root = document.querySelector("#fixture");
    mountFixture(root).then(value => { close = value; if (stopped) void close(); })
      .catch(error => { root.textContent = `error: ${error.message}`; });
    return () => { stopped = true; void close?.(); };
  }, []);
  return <main><h1>Generated sync package fixture</h1><output id="fixture" data-testid="package-state">opening</output></main>;
}
