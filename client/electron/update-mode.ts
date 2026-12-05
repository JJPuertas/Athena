// Pure decision logic for the in-app updater, split out so tests can run it
// without loading Electron.

export type UpdateMode = "auto-install" | "notify-only" | "disabled";

export function resolveUpdateMode(_platform: NodeJS.Platform, _isPackaged: boolean): UpdateMode {
  // This build is an independent version. The update feed (`publish` in electron-builder.yml) still points at the
  // upstream project, whose next release would otherwise download itself and replace this build on quit.
  return "disabled";
}
