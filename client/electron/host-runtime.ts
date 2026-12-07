import os from "node:os";
import path from "node:path";

/** The engine's small boundary with its host. Node services need no Electron. */
type HostRuntime = {
  stateDirectory: () => string;
  broadcast: (channel: string, payload: unknown) => void;
};

/** The installed app's state directory, under the user's home. The official ATHENA's is `.context-workspace`. */
export const STATE_DIRECTORY_NAME = ".athena-fork";
/** How the app tells a helper process it starts (the session index host) which state directory it uses. */
export const STATE_DIRECTORY_ENV = "CONTEXT_WORKSPACE_STATE_DIRECTORY";

let runtime: HostRuntime = {
  stateDirectory: () => process.env[STATE_DIRECTORY_ENV] || path.join(os.homedir(), STATE_DIRECTORY_NAME),
  broadcast: () => undefined,
};

export function configureHostRuntime(options: Partial<HostRuntime>): void {
  runtime = { ...runtime, ...options };
}

export const hostStateDirectory = (): string => runtime.stateDirectory();
export const hostStatePath = (name: string): string => path.join(runtime.stateDirectory(), name);
export const broadcastHostEvent = (channel: string, payload: unknown): void => runtime.broadcast(channel, payload);

/** Structural interface implemented by Electron WebContents; no runtime import. */
export type TerminalRenderer = {
  readonly id: number;
  send(channel: string, payload: unknown): void;
  isDestroyed(): boolean;
  on(event: "did-navigate" | "render-process-gone", listener: () => void): unknown;
  once(event: "destroyed", listener: () => void): unknown;
  removeListener(event: "did-navigate" | "render-process-gone", listener: () => void): unknown;
};
