import React from "react";
import { createRoot } from "react-dom/client";
import "../../src/styles/tokens.css";
import "../../src/styles/themes.css";
import "../../src/styles.css";

// The whole App on the browser fallback of the desktop API (no Electron), with the workspaces an
// older Athena left behind: two open tabs and a last workspace, but no project catalog yet.
// A reload keeps whatever the App stored, like a restart would.
const tabs = [
  { nativePath: "/srv/work/athena-fork", wslPath: null, displayPath: "/srv/work/athena-fork" },
  { nativePath: "/srv/work/client-portal", wslPath: null, displayPath: "/srv/work/client-portal" },
];
if (localStorage.getItem("context-workspace:workspaces") === null) {
  localStorage.setItem("context-workspace:workspaces", JSON.stringify(tabs));
  localStorage.setItem("context-workspace:lastWorkspace", JSON.stringify(tabs[0]));
}
// What an agent does over the control API: close a workspace (desktop.onWorkspaceClose).
const { desktop } = await import("../../src/electron");
const closeListeners = new Set<(payload: { workspace: (typeof tabs)[number] }) => void>();
desktop.onWorkspaceClose = (listener) => {
  closeListeners.add(listener);
  return () => closeListeners.delete(listener);
};
(window as any).appTest = {
  closeWorkspace(nativePath: string) {
    for (const listener of closeListeners) listener({ workspace: { nativePath, wslPath: null, displayPath: nativePath } });
  },
};
const { App } = await import("../../src/App");
createRoot(document.getElementById("root")!).render(<React.StrictMode><App /></React.StrictMode>);
