// Command construction for embedded terminals.
//
// This module owns how an EmbeddedTerminalKind is turned into a concrete
// `{ command, args }` PTY launch, including the per-agent bash and PowerShell
// command strings. It is intentionally free of PTY/session state so the
// security-sensitive command assembly can be unit tested in isolation.
//
// Quoting note: user/workspace-derived values are passed through
// `quoteShell`/`quotePowerShell`, and prompt-file contents are inlined via
// double-quoted `"$(cat ...)"` command substitution. Bash does not re-evaluate
// command-substitution output, so prompt contents cannot inject commands, and
// the PowerShell launch builds an argument array from the UTF-8 prompt file.

import type { AgentMcpLaunch } from "./agent-mcp.js";
import { AGENT_CLIS, missingAgentMessage } from "./agent-cli.js";
import { hostStatePath } from "./host-runtime.js";
import type { EmbeddedTerminalKind } from "./embedded-terminal.js";
import {
  defaultShell,
  isWindows,
  nvmLoadBashCommand,
  preferredWindowsPowerShell,
  quotePowerShell,
  quoteShell,
} from "./platform.js";

export type AgentConfig = {
  label: string;
  executable: string;
  powerShellCommand: string;
  powerShellCommandWithoutPrompt: string;
  resumePowerShellCommand: string;
  // A resume that also sets the model or effort: $modelArgs spliced in. Only the agents that take an effort have it.
  resumeSettingsPowerShellCommand?: string;
  // The same resume, also given $prompt as its first input: how a restarted orchestrator worker gets its task.
  resumeTaskPowerShellCommand?: string;
  args: (cwd: string, promptPath: string | null, shell: "bash", mcp?: AgentMcpLaunch | null, newSessionId?: string | null, model?: string | null, effort?: AgentEffort | null, repliesPath?: string | null) => string;
  resumeArgs: (cwd: string, sessionId: string, shell: "bash", mcp?: AgentMcpLaunch | null, model?: string | null, effort?: AgentEffort | null, repliesPath?: string | null, promptPath?: string | null) => string;
};

// Reasoning effort, as Claude Code (`--effort`), the Antigravity CLI behind Gemini (`--effort`) and Codex
// (`-c model_reasoning_effort="<level>"`) take it. Other agents have no such setting and ignore it.
export const AGENT_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export type AgentEffort = typeof AGENT_EFFORTS[number];

export function isAgentEffort(value: unknown): value is AgentEffort {
  return typeof value === "string" && (AGENT_EFFORTS as readonly string[]).includes(value);
}

// The one folder a launch can let an agent write in without asking: the replies folder of an orchestrator mailbox,
// as its workers see it from the workspace they run in. Nothing else is ever pre-approved.
export function isOrchestratorRepliesPath(value: unknown): value is string {
  return typeof value === "string" && /^\.athena\/orchestrator\/[0-9a-f]{8}\/replies$/.test(value);
}

// An orchestrator worker: a launch with an effort and the replies folder of its mailbox.
function isOrchestratorWorkerLaunch(effort?: AgentEffort | null, repliesPath?: string | null): boolean {
  return Boolean(effort) && isOrchestratorRepliesPath(repliesPath);
}

// The model and effort flags of a launch, as (flag, value) pairs. Without an effort this is exactly the
// `--model <model>` pair every agent took before efforts existed, so those launches stay unchanged.
// A Claude orchestrator worker also gets an allow rule for its replies folder: in Claude Code's default mode every
// file it writes waits for the user's approval, and its reply would never reach the orchestrator on its own.
// Codex and Gemini write theirs under the approval settings the user gave them. The rule goes first, and only with
// an effort after it, because --allowedTools takes every value up to the next flag.
// An orchestrator worker (a launch with a replies folder) also opens trusting `cwd`: see sessionTrustPairs.
function launchSettingPairs(kind: EmbeddedTerminalKind, model?: string | null, effort?: AgentEffort | null, repliesPath?: string | null, cwd?: string | null): Array<[string, string]> {
  const pairs: Array<[string, string]> = model ? [["--model", model]] : [];
  if (!effort) return pairs;
  const worker = isOrchestratorRepliesPath(repliesPath);
  if (kind === "claude" && worker) pairs.unshift(["--allowedTools", `Edit(${repliesPath}/**)`]);
  const trust = worker && cwd ? sessionTrustPairs(kind, cwd) : [];
  if (kind === "claude" || kind === "gemini") return [...pairs, ["--effort", effort], ...trust];
  // A TOML string: its quotes must reach Codex.
  if (kind === "codex") return [...pairs, ["-c", `model_reasoning_effort="${effort}"`], ...trust];
  return pairs;
}

// The flags that make an orchestrator worker open in `cwd` without asking whether the folder is trusted: for that
// session only, nothing saved. The user turned orchestrator mode on in this folder, and a worker stopped at that
// question does nothing until the user finds its pane and answers.
// - Gemini: the Antigravity CLI takes settings "for this session only, never saved".
// - Codex: a config override. Its -c splits the key on dots without reading quotes and takes the value from the
//   first "=", so a folder with either in its path cannot be named; that worker asks, as it always did.
// - Claude Code has no such flag: it trusts a folder the user accepted, or one inside it, and asks otherwise.
function sessionTrustPairs(kind: EmbeddedTerminalKind, cwd: string): Array<[string, string]> {
  if (kind === "gemini") return [["--settings", JSON.stringify({ trustedWorkspaces: [cwd] })]];
  if (kind === "codex" && !/[.=]/.test(cwd)) return [["-c", `projects.${cwd}.trust_level=trusted`]];
  return [];
}

// Bash: the same flags with every value quoted, and a leading space so callers can append directly.
function launchSettingsBash(kind: EmbeddedTerminalKind, model?: string | null, effort?: AgentEffort | null, repliesPath?: string | null, cwd?: string | null): string {
  return launchSettingPairs(kind, model, effort, repliesPath, cwd).map(([flag, value]) => ` ${flag} ${quoteShell(value)}`).join("");
}

// PowerShell: the $modelArgs array spliced into every agent's argument array; @() when nothing was chosen, so the
// agent CLI keeps its own defaults.
function launchSettingsPowerShell(kind: EmbeddedTerminalKind, model?: string | null, effort?: AgentEffort | null, repliesPath?: string | null, cwd?: string | null): string {
  const args = launchSettingPairs(kind, model, effort, repliesPath, cwd).flat();
  return args.length > 0 ? `$modelArgs = @(${args.map(quotePowerShell).join(", ")})` : "$modelArgs = @()";
}

// Bash: render an explicit model selection as ` --model <model>` (leading space
// so callers can append directly). Empty when no model is requested. The value
// is quoted because it originates from a user request. Every supported agent CLI
// (claude, codex, opencode, grok, agy) accepts the same `--model` flag shape.
function modelBashArg(model?: string | null): string {
  return model ? ` --model ${quoteShell(model)}` : "";
}

// Bash: render Codex's MCP overrides as ` -c '<override>'` tokens (leading space
// so the caller can append directly). Empty when no overrides are present.
function codexMcpBashArgs(mcp?: AgentMcpLaunch | null): string {
  const overrides = mcp?.codexConfigArgs;
  if (!overrides || overrides.length === 0) return "";
  return overrides.map((override) => ` -c ${quoteShell(override)}`).join("");
}

type WindowsPowerShell = "pwsh.exe" | "powershell.exe";

// npm generates both .ps1 and .cmd shims. Follow the installed package's bin
// entry so that neither PowerShell 5.1 nor cmd.exe reinterprets its arguments.
function resolveNpmBinary(kind: EmbeddedTerminalKind): string {
  if (kind === "shell") return "";
  const pkg = AGENT_CLIS[kind].npmPackage;
  if (!pkg) return "";
  return String.raw`if ($direct -and $target.Path -match '\.(?:ps1|cmd|bat)$') {
    $prefix = Split-Path -LiteralPath $target.Path
    $modules = if ((Split-Path -Leaf $prefix) -eq '.bin') { Split-Path -Parent $prefix } else { Join-Path $prefix 'node_modules' }
    $manifestPath = Join-Path $modules ${quotePowerShell(`${pkg}/package.json`)}
    if ((Test-Path -LiteralPath $manifestPath -PathType Leaf) -and
        [IO.File]::ReadAllText($target.Path).Replace('\', '/').Contains(${quotePowerShell(`/${pkg}/`)})) {
      $bin = (Get-Content -LiteralPath $manifestPath -Raw -Encoding UTF8 | ConvertFrom-Json).bin
      $relative = if ($bin -is [string]) { $bin } else { $bin.${kind} }
      if ($relative) {
        $entry = Join-Path (Split-Path -LiteralPath $manifestPath) $relative
        if (Test-Path -LiteralPath $entry -PathType Leaf) {
          if ($entry -like '*.exe') {
            $target = Get-Command -Name $entry -CommandType Application
          } else {
            $node = Join-Path $prefix 'node.exe'
            if (!(Test-Path -LiteralPath $node -PathType Leaf)) { $node = 'node' }
            $target = Get-Command -Name $node -CommandType Application | Select-Object -First 1
            $agentArgs = @($entry) + $agentArgs
          }
        }
      }
    }
  }`;
}

// Start the native CLI in the pane's console, with the pane's working directory
// and streams. Modern .NET has ArgumentList; .NET Framework takes one Windows
// command line. In that case double backslash runs before each literal or
// closing quote and put one extra backslash before each literal quote.
function invokePowerShellAgent(kind: EmbeddedTerminalKind, shell: WindowsPowerShell): string {
  const legacy = String.raw`$quoted = foreach ($arg in $agentArgs) {
    '"' + ($arg -replace '(\\*)"', '$1$1\"' -replace '(\\+)\z', '$1$1') + '"'
  }
  $start.Arguments = $quoted -join ' '`;
  // The direct start needs .NET objects, which Constrained Language mode
  // forbids, and a native application. Otherwise PowerShell makes the call: a
  // launcher that is not native (a shim outside npm's layout, a wrapper
  // function) forwards its arguments to one. On that hop Windows PowerShell 5.1
  // quotes an argument that has whitespace, but neither escapes its quotes nor
  // doubles its trailing backslashes.
  const forwarded = shell === "powershell.exe" ? String.raw`$agentArgs = @(foreach ($arg in $agentArgs) {
        $arg = $arg -replace '(\\*)"', '$1$1\"'
        if ($arg -match '\s') { $arg -replace '(\\+)\z', '$1$1' } else { $arg }
      })
      ` : "";
  return String.raw`& {
    $target = Get-Command $agentCommand -ErrorAction Stop
    if ($target -is [Management.Automation.AliasInfo]) { $target = $target.ResolvedCommand }
    $direct = $ExecutionContext.SessionState.LanguageMode -eq 'FullLanguage'
    ${resolveNpmBinary(kind)}
    if ($target.Path -match '\.(cmd|bat)$') {
      if (@($agentArgs -match '^$|[\x00-\x1f"&|<>^()%!]|\s.*\\\z').Count) {
        throw 'This batch launcher cannot pass these arguments literally. Use the native agent or its npm installation.'
      }
      & $target @agentArgs
      return
    }
    if (-not $direct -or $target.CommandType -ne 'Application') {
      ${forwarded}& $target @agentArgs
      return
    }
    $start = [Diagnostics.ProcessStartInfo]::new()
    $start.FileName = $target.Path
    $start.UseShellExecute = $false
    $start.CreateNoWindow = [Console]::IsInputRedirected
    $start.WorkingDirectory = (Get-Location).ProviderPath
    ${shell === "powershell.exe" ? legacy : "foreach ($arg in $agentArgs) { $start.ArgumentList.Add($arg) }"}
    $child = [Diagnostics.Process]::Start($start)
    try { $child.WaitForExit(); $global:LASTEXITCODE = $child.ExitCode } finally { $child.Dispose() }
  }`;
}

function codexMcpPowerShellArray(mcp?: AgentMcpLaunch | null): string {
  return (mcp?.codexConfigArgs ?? []).flatMap(value => ["'-c'", quotePowerShell(value)]).join(", ");
}

export function classifyAgentProcess(command: string): EmbeddedTerminalKind | null {
  const lower = command.toLowerCase();
  if (/^(?:\S*[\\/])?agy(?:\.exe)?(?:\s|$)/.test(lower)) return "gemini";
  if (/\bclaude(\s|$)/.test(lower) || lower.includes("/claude ")) return "claude";
  if (/\bcodex(\s|$)/.test(lower) || lower.includes("/codex ")) return "codex";
  if (/\bgrok(\s|$)/.test(lower) || lower.includes("/grok ")) return "grok";
  if (/\bopencode(\s|$)/.test(lower) || lower.includes("/opencode ")) return "opencode";
  if (/\bhermes(\s|$)/.test(lower) || lower.includes("/hermes") || lower.includes("hermes_cli")) return "hermes";
  return null;
}

export function terminalLaunch(
  kind: EmbeddedTerminalKind,
  cwd: string,
  promptPath: string | null,
  resumeSessionId?: string,
  mcp?: AgentMcpLaunch | null,
  newSessionId?: string | null,
  model?: string | null,
  effort?: AgentEffort | null,
  repliesPath?: string | null,
): { command: string; args: string[] } {
  // A resume takes the model and effort only when an effort was chosen (orchestrator workers); a caller that
  // resumes with a model alone keeps the resume command it always had.
  const resumeModel = effort ? model : null;
  // The same goes for a task: only a resume with an effort (a restarted worker) is given one.
  const resumePromptPath = effort ? promptPath : null;
  // A worker's pane ends when its agent does, so ATHENA can tell its orchestrator; any other pane keeps a shell.
  const worker = isOrchestratorWorkerLaunch(effort, repliesPath);
  if (isWindows) {
    const shell = preferredWindowsPowerShell();
    const agentShellArgs = ["-NoLogo", ...(worker ? [] : ["-NoExit"]), "-ExecutionPolicy", "Bypass", "-Command"];
    if (kind === "hermes" && resumeSessionId) {
      return {
        command: shell,
        args: ["-NoLogo", "-NoExit", "-ExecutionPolicy", "Bypass", "-Command", launchHermesPowerShellCommand(cwd, resumeSessionId, shell)],
      };
    }
    if (kind === "hermes") {
      return {
        command: shell,
        args: ["-NoLogo", "-NoExit", "-ExecutionPolicy", "Bypass", "-Command", launchHermesPowerShellCommand(cwd, undefined, shell)],
      };
    }
    if (kind !== "shell" && resumeSessionId) {
      return {
        command: shell,
        args: [...agentShellArgs, launchResumePowerShellCommand(kind, cwd, resumeSessionId, mcp, shell, resumeModel, effort, repliesPath, resumePromptPath)],
      };
    }
    if (kind !== "shell") {
      return {
        command: shell,
        args: [...agentShellArgs, launchPowerShellCommand(kind, cwd, promptPath, mcp, newSessionId, model, shell, effort, repliesPath)],
      };
    }
    return defaultShell();
  }

  return { command: "bash", args: ["-lc", resumeSessionId ? launchResumeCommand(kind, cwd, resumeSessionId, mcp, resumeModel, effort, repliesPath, resumePromptPath) : launchCommand(kind, cwd, promptPath, mcp, newSessionId, model, effort, repliesPath)] };
}

// What a bash pane does once its agent is gone: a shell for the user, except in a worker's pane, which ends.
function afterAgentBash(worker: boolean, exitCode = 0): string {
  return worker ? `exit ${exitCode}` : "exec bash -l";
}

export function launchCommand(
  kind: EmbeddedTerminalKind,
  cwd: string,
  promptPath: string | null,
  mcp?: AgentMcpLaunch | null,
  newSessionId?: string | null,
  model?: string | null,
  effort?: AgentEffort | null,
  repliesPath?: string | null,
): string {
  if (kind === "hermes") {
    return [
      `cd ${quoteShell(cwd)}`,
      nvmLoadBashCommand(),
      "printf '\\033[36m[Context Workspace] Hermes ready.\\033[0m\\n'",
      `if ! command -v hermes >/dev/null 2>&1; then printf '\\033[31m%s\\033[0m\\n' ${quoteShell(missingAgentMessage("hermes", "hermes", "linux"))}; exec bash -l; fi`,
      "hermes",
      "exec bash -l",
    ].join("; ");
  }

  if (kind !== "shell") {
    const agent = agentConfig(kind);
    const worker = isOrchestratorWorkerLaunch(effort, repliesPath);
    return [
      `cd ${quoteShell(cwd)}`,
      nvmLoadBashCommand(),
      promptPath
        ? `printf '\\033[36m[Context Workspace] %s Athena context: %s\\033[0m\\n' ${quoteShell(agent.label)} ${quoteShell(promptPath)}`
        : `printf '\\033[36m[Context Workspace] Launching %s\\033[0m\\n' ${quoteShell(agent.label)}`,
      `if ! command -v ${quoteShell(agent.executable)} >/dev/null 2>&1; then printf '\\033[31m%s\\033[0m\\n' ${quoteShell(missingAgentMessage(kind, agent.executable, "linux"))}; ${afterAgentBash(worker, 127)}; fi`,
      `${agent.executable} ${agent.args(cwd, promptPath, "bash", mcp, newSessionId, model, effort, repliesPath)}`.trimEnd(),
      worker ? "" : afterAgentBash(false),
    ].filter(Boolean).join("; ");
  }

  return [
    `cd ${quoteShell(cwd)}`,
    "printf '\\033[36m[Context Workspace] Embedded shell ready. Launch Codex with Hermes from the Command Room when needed.\\033[0m\\n'",
    "exec bash -l",
  ].join("; ");
}

export function launchHermesPowerShellCommand(cwd: string, resumeSessionId?: string, shell: WindowsPowerShell = preferredWindowsPowerShell()): string {
  // Hermes now ships a native Windows build, so the embedded terminal launches
  // `hermes` directly from the workspace just like the other agents. The legacy
  // WSL bridge (`wsl.exe -e sh -lc 'cd ... && hermes'`) is no longer used.
  return [
    `$workspace = ${quotePowerShell(cwd)}`,
    resumeSessionId ? `$sessionId = ${quotePowerShell(resumeSessionId)}` : "",
    "Set-Location -LiteralPath $workspace",
    resumeSessionId
      ? "Write-Host \"[Context Workspace] Resuming Hermes session: $sessionId\" -ForegroundColor Cyan"
      : "Write-Host \"[Context Workspace] Hermes ready.\" -ForegroundColor Cyan",
    "$resolvedHermes = Get-Command hermes -ErrorAction SilentlyContinue",
    `if (-not $resolvedHermes) { Write-Host ${quotePowerShell(missingAgentMessage("hermes", "hermes", "win32"))} -ForegroundColor Red; return }`,
    resumeSessionId ? `$agentCommand = 'hermes'; $agentArgs = @('--resume', $sessionId); ${invokePowerShellAgent("hermes", shell)}` : "& hermes",
  ].filter(Boolean).join("; ");
}

export function launchResumeCommand(
  kind: EmbeddedTerminalKind,
  cwd: string,
  resumeSessionId: string,
  mcp?: AgentMcpLaunch | null,
  model?: string | null,
  effort?: AgentEffort | null,
  repliesPath?: string | null,
  promptPath?: string | null,
): string {
  if (kind === "hermes") {
    return [
      `cd ${quoteShell(cwd)}`,
      nvmLoadBashCommand(),
      `printf '\\033[36m[Context Workspace] Resuming Hermes session: %s\\033[0m\\n' ${quoteShell(resumeSessionId)}`,
      `if ! command -v hermes >/dev/null 2>&1; then printf '\\033[31m%s\\033[0m\\n' ${quoteShell(missingAgentMessage("hermes", "hermes", "linux"))}; exec bash -l; fi`,
      `hermes --resume ${quoteShell(resumeSessionId)}`,
      "exec bash -l",
    ].join("; ");
  }
  const agent = agentConfig(kind);
  const worker = isOrchestratorWorkerLaunch(effort, repliesPath);
  return [
    `cd ${quoteShell(cwd)}`,
    nvmLoadBashCommand(),
    `printf '\\033[36m[Context Workspace] Resuming %s session: %s\\033[0m\\n' ${quoteShell(agent.label)} ${quoteShell(resumeSessionId)}`,
    `if ! command -v ${quoteShell(agent.executable)} >/dev/null 2>&1; then printf '\\033[31m%s\\033[0m\\n' ${quoteShell(missingAgentMessage(kind, agent.executable, "linux"))}; ${afterAgentBash(worker, 127)}; fi`,
    agent.resumeArgs(cwd, resumeSessionId, "bash", mcp, model, effort, repliesPath, effort ? promptPath : null),
    worker ? "" : afterAgentBash(false),
  ].filter(Boolean).join("; ");
}

export function launchResumePowerShellCommand(
  kind: EmbeddedTerminalKind,
  cwd: string,
  resumeSessionId: string,
  mcp?: AgentMcpLaunch | null,
  powerShellExecutable: WindowsPowerShell = preferredWindowsPowerShell(),
  model?: string | null,
  effort?: AgentEffort | null,
  repliesPath?: string | null,
  promptPath?: string | null,
): string {
  const agent = agentConfig(kind);
  // Without a model or effort, or for an agent with no settings resume, this is the resume it always was.
  const settings = agent.resumeSettingsPowerShellCommand && launchSettingPairs(kind, model, effort, repliesPath, cwd).length > 0
    ? agent.resumeSettingsPowerShellCommand
    : null;
  // A task goes only to a resume with an effort, for the agents that can take one there.
  const task = settings && effort && promptPath ? agent.resumeTaskPowerShellCommand ?? null : null;
  return [
    `$workspace = ${quotePowerShell(cwd)}`,
    task ? `$promptPath = ${quotePowerShell(promptPath ?? "")}` : "",
    `$sessionId = ${quotePowerShell(resumeSessionId)}`,
    `$agentCommand = ${quotePowerShell(agent.executable)}`,
    `$agentLabel = ${quotePowerShell(agent.label)}`,
    mcp?.configPath ? `$mcpConfigPath = ${quotePowerShell(mcp.configPath)}` : "",
    kind === "codex" ? `$mcpConfigArgs = @(${codexMcpPowerShellArray(mcp)})` : "",
    settings ? launchSettingsPowerShell(kind, model, effort, repliesPath, cwd) : "",
    "Set-Location -LiteralPath $workspace",
    "Write-Host \"[Context Workspace] Resuming $agentLabel session: $sessionId\" -ForegroundColor Cyan",
    "$resolvedAgent = Get-Command $agentCommand -ErrorAction SilentlyContinue",
    `if (-not $resolvedAgent) { Write-Host ${quotePowerShell(missingAgentMessage(kind, agent.executable, "win32"))} -ForegroundColor Red; return }`,
    ...(kind === "opencode" ? [selectOpenCodeBaselinePowerShell()] : []),
    ...(kind === "claude" ? [repairClaudeBinaryPowerShell()] : []),
    task ? "$prompt = [string](Get-Content -LiteralPath $promptPath -Raw -Encoding UTF8 -ErrorAction Stop)" : "",
    task ?? settings ?? agent.resumePowerShellCommand,
    invokePowerShellAgent(kind, powerShellExecutable),
  ].filter(Boolean).join("; ");
}

export function launchPowerShellCommand(
  kind: EmbeddedTerminalKind,
  cwd: string,
  promptPath: string | null,
  mcp?: AgentMcpLaunch | null,
  newSessionId?: string | null,
  model?: string | null,
  powerShellExecutable: WindowsPowerShell = preferredWindowsPowerShell(),
  effort?: AgentEffort | null,
  repliesPath?: string | null,
): string {
  const agent = agentConfig(kind);
  return [
    `$workspace = ${quotePowerShell(cwd)}`,
    promptPath ? `$promptPath = ${quotePowerShell(promptPath)}` : "",
    "Set-Location -LiteralPath $workspace",
    `$agentCommand = ${quotePowerShell(agent.executable)}`,
    `$agentLabel = ${quotePowerShell(agent.label)}`,
    mcp?.configPath ? `$mcpConfigPath = ${quotePowerShell(mcp.configPath)}` : "",
    kind === "codex" ? `$mcpConfigArgs = @(${codexMcpPowerShellArray(mcp)})` : "",
    // $modelArgs is spliced into every agent's argument array: the model and the
    // effort when they were chosen, @() otherwise so the agent CLI keeps its defaults.
    launchSettingsPowerShell(kind, model, effort, repliesPath, cwd),
    newSessionId ? `$newSessionId = ${quotePowerShell(newSessionId)}` : "",
    promptPath
      ? "Write-Host \"[Context Workspace] $agentLabel Athena context: $promptPath\" -ForegroundColor Cyan"
      : "Write-Host \"[Context Workspace] Launching $agentLabel\" -ForegroundColor Cyan",
    "$resolvedAgent = Get-Command $agentCommand -ErrorAction SilentlyContinue",
    `if (-not $resolvedAgent) { Write-Host ${quotePowerShell(missingAgentMessage(kind, agent.executable, "win32"))} -ForegroundColor Red; return }`,
    ...(kind === "opencode" ? [selectOpenCodeBaselinePowerShell()] : []),
    ...(kind === "claude" ? [repairClaudeBinaryPowerShell()] : []),
    promptPath ? "$prompt = [string](Get-Content -LiteralPath $promptPath -Raw -Encoding UTF8 -ErrorAction Stop)" : "",
    promptPath ? agent.powerShellCommand : agent.powerShellCommandWithoutPrompt,
    invokePowerShellAgent(kind, powerShellExecutable),
  ].filter(Boolean).join("; ");
}

export function agentConfig(kind: EmbeddedTerminalKind): AgentConfig {
  if (kind === "gemini") {
    // Google's Antigravity CLI (`agy`), which runs Gemini. It has no flag for the
    // working directory, so it works in the pane's folder; an initial prompt goes
    // through `--prompt-interactive` (the session stays open, like Claude's
    // positional prompt), a saved conversation resumes with `--conversation <id>`,
    // and it accepts the shared `--model` flag, so $modelArgs is reused.
    return {
      label: "Gemini",
      executable: "agy",
      powerShellCommand: "$agentArgs = $modelArgs + @('--prompt-interactive', $prompt)",
      powerShellCommandWithoutPrompt: "$agentArgs = @() + $modelArgs",
      resumePowerShellCommand: "$agentArgs = @('--conversation', $sessionId)",
      resumeSettingsPowerShellCommand: "$agentArgs = $modelArgs + @('--conversation', $sessionId)",
      resumeTaskPowerShellCommand: "$agentArgs = $modelArgs + @('--conversation', $sessionId, '--prompt-interactive', $prompt)",
      args: (cwd, promptPath, _shell, _mcp, _newSessionId, model, effort, repliesPath) => [
        launchSettingsBash("gemini", model, effort, repliesPath, cwd).trim(),
        promptPath ? `--prompt-interactive "$(cat ${quoteShell(promptPath)})"` : "",
      ].filter(Boolean).join(" "),
      resumeArgs: (cwd, sessionId, _shell, _mcp, model, effort, repliesPath, promptPath) =>
        `agy${launchSettingsBash("gemini", model, effort, repliesPath, cwd)} --conversation ${quoteShell(sessionId)}${promptPath ? ` --prompt-interactive "$(cat ${quoteShell(promptPath)})"` : ""}`,
    };
  }
  if (kind === "grok") {
    // xAI's Grok Build CLI: the interactive TUI takes a positional initial prompt
    // and `--cwd <dir>` for the working directory, and resumes a saved session with
    // `-r <id>`. It accepts the shared `--model` flag, so $modelArgs is reused.
    return {
      label: "Grok",
      executable: "grok",
      powerShellCommand: "$agentPrompt = (($prompt -replace '[\\r\\n]+', ' ') -replace '\\s{2,}', ' ').Trim(); $agentArgs = $modelArgs + @('--cwd', $workspace, $agentPrompt)",
      powerShellCommandWithoutPrompt: "$agentArgs = $modelArgs + @('--cwd', $workspace)",
      resumePowerShellCommand: "$agentArgs = @('--cwd', $workspace, '-r', $sessionId)",
      args: (cwd, promptPath, _shell, _mcp, _newSessionId, model) => {
        const base = promptPath
          ? `--cwd ${quoteShell(cwd)} "$(tr '\\r\\n' '  ' < ${quoteShell(promptPath)})"`
          : `--cwd ${quoteShell(cwd)}`;
        return `${modelBashArg(model)} ${base}`.trim();
      },
      resumeArgs: (cwd, sessionId) => `grok --cwd ${quoteShell(cwd)} -r ${quoteShell(sessionId)}`,
    };
  }
  if (kind === "opencode") {
    return {
      label: "OpenCode",
      executable: "opencode",
      powerShellCommand: "$agentPrompt = (($prompt -replace '[\\r\\n]+', ' ') -replace '\\s{2,}', ' ').Trim(); $agentArgs = $modelArgs + @('--prompt', $agentPrompt, $workspace)",
      powerShellCommandWithoutPrompt: "$agentArgs = $modelArgs + @($workspace)",
      resumePowerShellCommand: "$agentArgs = @('--session', $sessionId, $workspace)",
      args: (cwd, promptPath, _shell, _mcp, _newSessionId, model) => {
        const base = promptPath ? `--prompt "$(tr '\\r\\n' '  ' < ${quoteShell(promptPath)})" ${quoteShell(cwd)}` : quoteShell(cwd);
        return `${modelBashArg(model)} ${base}`.trim();
      },
      resumeArgs: (cwd, sessionId) => `opencode --session ${quoteShell(sessionId)} ${quoteShell(cwd)}`,
    };
  }
  if (kind === "claude") {
    // A pre-generated `--session-id` pins the Claude session identity at spawn
    // time so the registry never has to infer it from session-file mtimes,
    // which mis-attaches when two panes share a workspace (issue #137).
    return {
      label: "Claude Code",
      executable: "claude",
      powerShellCommand: "$agentArgs = @() + $modelArgs; if ($newSessionId) { $agentArgs += @('--session-id', $newSessionId) }; if ($mcpConfigPath) { $agentArgs += @('--mcp-config', $mcpConfigPath, '--') }; $agentArgs += $prompt",
      powerShellCommandWithoutPrompt: "$agentArgs = @() + $modelArgs; if ($newSessionId) { $agentArgs += @('--session-id', $newSessionId) }; if ($mcpConfigPath) { $agentArgs += @('--mcp-config', $mcpConfigPath) }",
      resumePowerShellCommand: "$agentArgs = @(); if ($mcpConfigPath) { $agentArgs += @('--mcp-config', $mcpConfigPath) }; $agentArgs += @('--resume', $sessionId)",
      // The settings go first: --mcp-config takes every value that follows it up to the next flag.
      resumeSettingsPowerShellCommand: "$agentArgs = @() + $modelArgs; if ($mcpConfigPath) { $agentArgs += @('--mcp-config', $mcpConfigPath) }; $agentArgs += @('--resume', $sessionId)",
      // `--` ends the flags, so the task is read as the prompt whatever it starts with.
      resumeTaskPowerShellCommand: "$agentArgs = @() + $modelArgs; if ($mcpConfigPath) { $agentArgs += @('--mcp-config', $mcpConfigPath) }; $agentArgs += @('--resume', $sessionId, '--', $prompt)",
      args: (_cwd, promptPath, _shell, mcp, newSessionId, model, effort, repliesPath) => [
        launchSettingsBash("claude", model, effort, repliesPath).trim(),
        newSessionId ? `--session-id ${quoteShell(newSessionId)}` : "",
        mcp?.configPath ? `--mcp-config ${quoteShell(mcp.configPath)}` : "",
        mcp?.configPath && promptPath ? "--" : "",
        promptPath ? `"$(cat ${quoteShell(promptPath)})"` : "",
      ].filter(Boolean).join(" "),
      resumeArgs: (_cwd, sessionId, _shell, mcp, model, effort, repliesPath, promptPath) => [
        "claude",
        launchSettingsBash("claude", model, effort, repliesPath).trim(),
        mcp?.configPath ? `--mcp-config ${quoteShell(mcp.configPath)}` : "",
        "--resume",
        quoteShell(sessionId),
        promptPath ? `-- "$(cat ${quoteShell(promptPath)})"` : "",
      ].filter(Boolean).join(" "),
    };
  }
  return {
    label: "Codex",
    executable: "codex",
    // $mcpConfigArgs is defined by the PowerShell launch builders ('-c <override>'
    // pairs, or @() when MCP is not wired) and spliced into the argument array.
    powerShellCommand: "$agentArgs = @('-c', 'shell_environment_policy.inherit=all') + $mcpConfigArgs + $modelArgs + @('--cd', $workspace, '--', $prompt)",
    powerShellCommandWithoutPrompt: "$agentArgs = @('-c', 'shell_environment_policy.inherit=all') + $mcpConfigArgs + $modelArgs + @('--cd', $workspace)",
    resumePowerShellCommand: "$agentArgs = @('-c', 'shell_environment_policy.inherit=all') + $mcpConfigArgs + @('resume', '--cd', $workspace, $sessionId)",
    // `codex resume` takes its own --model and -c; the settings follow the subcommand.
    resumeSettingsPowerShellCommand: "$agentArgs = @('-c', 'shell_environment_policy.inherit=all') + $mcpConfigArgs + @('resume') + $modelArgs + @('--cd', $workspace, $sessionId)",
    resumeTaskPowerShellCommand: "$agentArgs = @('-c', 'shell_environment_policy.inherit=all') + $mcpConfigArgs + @('resume') + $modelArgs + @('--cd', $workspace, $sessionId, '--', $prompt)",
    args: (cwd, promptPath, _shell, mcp, _newSessionId, model, effort, repliesPath) => {
      const base = `-c shell_environment_policy.inherit=all${codexMcpBashArgs(mcp)}${launchSettingsBash("codex", model, effort, repliesPath, cwd)} --cd ${quoteShell(cwd)}`;
      return promptPath ? `${base} -- "$(cat ${quoteShell(promptPath)})"` : base;
    },
    resumeArgs: (cwd, sessionId, _shell, mcp, model, effort, repliesPath, promptPath) =>
      `codex -c shell_environment_policy.inherit=all${codexMcpBashArgs(mcp)} resume${launchSettingsBash("codex", model, effort, repliesPath, cwd)} --cd ${quoteShell(cwd)} ${quoteShell(sessionId)}${promptPath ? ` -- "$(cat ${quoteShell(promptPath)})"` : ""}`,
  };
}

export function repairClaudeBinaryPowerShell(): string {
  // Recover from an interrupted Claude Code auto-update on Windows. The updater
  // renames the running bin/claude.exe to claude.exe.old.<timestamp> (Windows
  // locks a running binary, so it must be moved aside before the replacement is
  // written) and then drops in the new exe. If that second step fails, bin/ is
  // left with only the backup and no claude.exe. Get-Command still resolves the
  // npm shim (claude.ps1 / claude.cmd), so the "not installed or not on PATH"
  // guard above passes -- but launching the shim then dies with
  // CommandNotFoundException because it forwards to the missing bin/claude.exe.
  // Restore the newest backup so the pane launches instead of failing on every
  // attempt until the user repairs the install by hand.
  return [
    "if ($resolvedAgent.Path) {",
    "  $claudeBinDirs = @()",
    "  $claudeShimDir = Split-Path -Parent $resolvedAgent.Path",
    // The shim lives at the npm prefix root; the exe lives under the package's
    // bin/. Also try the shim dir itself (Get-Command may resolve the exe
    // directly) and the default Windows npm global prefix.
    "  $claudeBinDirs += (Join-Path $claudeShimDir 'node_modules\\@anthropic-ai\\claude-code\\bin')",
    "  $claudeBinDirs += $claudeShimDir",
    "  if ($env:APPDATA) { $claudeBinDirs += (Join-Path $env:APPDATA 'npm\\node_modules\\@anthropic-ai\\claude-code\\bin') }",
    "  foreach ($claudeBinDir in ($claudeBinDirs | Select-Object -Unique)) {",
    "    $claudeExe = Join-Path $claudeBinDir 'claude.exe'",
    "    if ((Test-Path -LiteralPath $claudeBinDir) -and -not (Test-Path -LiteralPath $claudeExe)) {",
    "      $claudeBackup = Get-ChildItem -LiteralPath $claudeBinDir -Filter 'claude.exe.old.*' -ErrorAction SilentlyContinue | Sort-Object LastWriteTime -Descending | Select-Object -First 1",
    "      if ($claudeBackup) {",
    "        try {",
    "          Copy-Item -LiteralPath $claudeBackup.FullName -Destination $claudeExe -Force -ErrorAction Stop",
    "          Write-Host \"[Context Workspace] Restored claude.exe from $($claudeBackup.Name) after an interrupted auto-update.\" -ForegroundColor Yellow",
    "        } catch {",
    "          Write-Host \"[Context Workspace] Could not restore claude.exe after an interrupted auto-update: $_\" -ForegroundColor Red",
    "        }",
    "      }",
    "    }",
    "  }",
    // `claude --version` costs a full CLI start on every launch. Remember the
    // last successful probe keyed by the resolved command plus the write times
    // of the shim, package, and native exe, so it reruns only after an install,
    // update, or repair changes one of them.
    "  $claudeProbeKey = $null",
    "  try {",
    "    $claudeProbeParts = @($resolvedAgent.Path, (Get-Item -LiteralPath $resolvedAgent.Path -ErrorAction Stop).LastWriteTimeUtc.Ticks)",
    "    $claudeProbeFiles = @((Join-Path $claudeShimDir 'node_modules\\@anthropic-ai\\claude-code\\package.json'))",
    "    foreach ($claudeBinDir in ($claudeBinDirs | Select-Object -Unique)) { $claudeProbeFiles += (Join-Path $claudeBinDir 'claude.exe') }",
    "    foreach ($claudeProbeFile in $claudeProbeFiles) {",
    "      $claudeProbeItem = Get-Item -LiteralPath $claudeProbeFile -ErrorAction SilentlyContinue",
    "      if ($claudeProbeItem) { $claudeProbeParts += @($claudeProbeItem.FullName, $claudeProbeItem.LastWriteTimeUtc.Ticks) }",
    "    }",
    "    $claudeProbeKey = $claudeProbeParts -join '|'",
    "  } catch { $claudeProbeKey = $null }",
    `  $claudeProbeCache = ${quotePowerShell(hostStatePath("claude-launch-probe.txt"))}`,
    "  $claudeLaunchReady = $false",
    "  if ($claudeProbeKey -and (Test-Path -LiteralPath $claudeProbeCache)) {",
    "    try { $claudeLaunchReady = ((Get-Content -LiteralPath $claudeProbeCache -Raw -Encoding UTF8 -ErrorAction Stop).Trim() -eq $claudeProbeKey) } catch { $claudeLaunchReady = $false }",
    "  }",
    "  if (-not $claudeLaunchReady) {",
    "    try {",
    "      & $agentCommand --version 2>$null | Out-Null",
    "      $claudeLaunchReady = ($LASTEXITCODE -eq 0)",
    "    } catch { $claudeLaunchReady = $false }",
    "    if ($claudeLaunchReady -and $claudeProbeKey) {",
    "      try {",
    "        New-Item -ItemType Directory -Force -Path (Split-Path -Parent $claudeProbeCache) -ErrorAction Stop | Out-Null",
    "        Set-Content -LiteralPath $claudeProbeCache -Value $claudeProbeKey -Encoding UTF8 -ErrorAction Stop",
    "      } catch { }",
    "    }",
    "  }",
    "  if (-not $claudeLaunchReady) {",
    "    foreach ($claudeCandidate in @(Get-Command claude -All -ErrorAction SilentlyContinue)) {",
    "      if (-not $claudeCandidate.Path) { continue }",
    "      try {",
    "        & $claudeCandidate.Path --version 2>$null | Out-Null",
    "        if ($LASTEXITCODE -eq 0) {",
    "          $agentCommand = $claudeCandidate.Path",
    "          $resolvedAgent = $claudeCandidate",
    "          $claudeLaunchReady = $true",
    "          break",
    "        }",
    "      } catch { continue }",
    "    }",
    "  }",
    "  if (-not $claudeLaunchReady) {",
    "    Write-Host \"Claude Code is installed but not runnable. Repair or reinstall it: https://docs.anthropic.com/en/docs/claude-code/setup\" -ForegroundColor Red",
    "    return",
    "  }",
    "}",
  ].join("\n");
}

function selectOpenCodeBaselinePowerShell(): string {
  return [
    "$baselineCandidates = @()",
    "if ($resolvedAgent.Path) {",
    "  $agentPath = $resolvedAgent.Path",
    "  $agentDir = Split-Path -Parent $agentPath",
    "  $baselineCandidates += Join-Path $agentDir 'node_modules\\opencode-ai\\node_modules\\opencode-windows-x64-baseline\\bin\\opencode.exe'",
    "  if ($agentPath -like '*\\opencode-windows-x64\\bin\\opencode.exe') {",
    "    $baselineCandidates += ($agentPath -replace '\\\\opencode-windows-x64\\\\bin\\\\opencode\\.exe$', '\\opencode-windows-x64-baseline\\bin\\opencode.exe')",
    "  }",
    "  if ($agentPath -like '*\\node_modules\\opencode-ai\\bin\\opencode') {",
    "    $packageRoot = Split-Path -Parent (Split-Path -Parent $agentPath)",
    "    $baselineCandidates += Join-Path $packageRoot 'node_modules\\opencode-windows-x64-baseline\\bin\\opencode.exe'",
    "  }",
    "}",
    "if ($env:APPDATA) {",
    "  $baselineCandidates += Join-Path $env:APPDATA 'npm\\node_modules\\opencode-ai\\node_modules\\opencode-windows-x64-baseline\\bin\\opencode.exe'",
    "}",
    "$baseline = $baselineCandidates | Where-Object { $_ -and (Test-Path -LiteralPath $_) } | Select-Object -First 1",
    "if ($baseline) {",
    "  $agentCommand = $baseline",
    "  $env:OPENCODE_BIN_PATH = $baseline",
    "  Write-Host \"[Context Workspace] OpenCode baseline binary selected to avoid Bun AVX2 crash: $baseline\" -ForegroundColor Yellow",
    "}",
  ].join("\n");
}
