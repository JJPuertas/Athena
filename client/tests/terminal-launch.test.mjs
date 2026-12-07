import assert from "node:assert/strict";
import test from "node:test";

import {
  AGENT_EFFORTS,
  agentConfig,
  classifyAgentProcess,
  isAgentEffort,
  isOrchestratorRepliesPath,
  launchCommand,
  launchHermesPowerShellCommand,
  launchPowerShellCommand,
  launchResumeCommand,
  launchResumePowerShellCommand,
  repairClaudeBinaryPowerShell,
  terminalLaunch,
} from "../dist-electron/terminal-launch.js";
import { quoteShell } from "../dist-electron/platform.js";

test("the Gemini process diagnostic matches the executable, including when a task mentions another agent", () => {
  for (const [command, kind] of [
    ["/usr/bin/opencode run revisar agy hoy", "opencode"],
    ["/opt/hermes/bin/hermes revisar agy hoy", "hermes"],
    ["bash -lc 'echo agy hoy'", null],
    ["/usr/local/bin/agy revisar codex hoy", "gemini"],
    ["agy", "gemini"],
  ]) assert.equal(classifyAgentProcess(command), kind, command);
});

// quoteShell wraps a value in single quotes and escapes embedded single quotes
// as '\'' . A dangerous payload must therefore never appear unescaped.
const INJECTION = "'; rm -rf ~; echo '";

test("terminalLaunch uses the platform launch shell", () => {
  const launch = terminalLaunch("codex", "/home/dev/project", "/tmp/prompt.md");
  if (process.platform === "win32") {
    assert.equal(["pwsh.exe", "powershell.exe"].includes(launch.command), true);
    assert.equal(launch.args[0], "-NoLogo");
    assert.equal(launch.args[4], "-Command");
    assert.equal(typeof launch.args[5], "string");
    return;
  }
  assert.equal(launch.command, "bash");
  assert.equal(launch.args[0], "-lc");
  assert.equal(typeof launch.args[1], "string");
});

test("launchCommand cd's into the workspace and execs a login shell for plain shells", () => {
  const command = launchCommand("shell", "/home/dev/project", null);
  assert.match(command, /^cd '\/home\/dev\/project'/);
  assert.match(command, /exec bash -l$/);
});

test("launchCommand for an agent guards on command availability before launching", () => {
  const command = launchCommand("codex", "/home/dev/project", "/tmp/prompt.md");
  // Codex runs from npm's machine-wide install: no private prefix of Athena's own (see terminal-env.ts)
  assert.doesNotMatch(command, /NPM_CONFIG_PREFIX|\.npm-global/);
  assert.match(command, /command -v 'codex'/);
  // a missing CLI says how to install it
  assert.match(command, /npm install -g @openai\/codex@latest/);
  assert.match(command, /codex -c shell_environment_policy.inherit=all --cd '\/home\/dev\/project' -- "\$\(cat '\/tmp\/prompt.md'\)"/);
});

test("launchCommand loads nvm before the command-availability guard", () => {
  // Agents installed via nvm (codex/claude/...) live under a node version bin
  // that only lands on PATH when ~/.bashrc runs. `bash -lc` is login but NOT
  // interactive, so ~/.bashrc returns early and nvm never loads. We must source
  // nvm ourselves, and crucially BEFORE the `command -v` check, or the guard
  // false-negatives and the pane dies with "not installed or not on PATH".
  const command = launchCommand("codex", "/home/dev/project", null);
  const nvmIndex = command.indexOf('$NVM_DIR/nvm.sh');
  const guardIndex = command.indexOf("command -v 'codex'");
  assert.ok(nvmIndex >= 0, "expected nvm load in the launch command");
  assert.ok(guardIndex >= 0, "expected the command -v guard");
  assert.ok(nvmIndex < guardIndex, "nvm must load before the command -v guard");
});

test("launchResumeCommand loads nvm before the command-availability guard", () => {
  const command = launchResumeCommand("codex", "/home/dev/project", "abc-123");
  const nvmIndex = command.indexOf('$NVM_DIR/nvm.sh');
  const guardIndex = command.indexOf("command -v 'codex'");
  assert.ok(nvmIndex >= 0 && guardIndex >= 0 && nvmIndex < guardIndex);
});

test("launchCommand single-quote-escapes a malicious workspace path", () => {
  const command = launchCommand("codex", INJECTION, null);
  // The payload appears only in fully quoteShell-escaped form, so the embedded
  // "; rm -rf ~" stays inert inside single quotes and cannot break out.
  assert.ok(command.includes(`cd ${quoteShell(INJECTION)}`));
});

test("launchResumeCommand wires the provider resume invocation with quoted ids", () => {
  const command = launchResumeCommand("claude", "/home/dev/project", "sess-123");
  assert.match(command, /claude .*--resume 'sess-123'/);
  const codex = launchResumeCommand("codex", "/home/dev/project", "abc-1");
  assert.doesNotMatch(codex, /NPM_CONFIG_PREFIX|\.npm-global/);
  assert.match(codex, /codex -c shell_environment_policy.inherit=all resume --cd '\/home\/dev\/project' 'abc-1'/);
});

test("launchResumeCommand escapes a malicious session id", () => {
  const command = launchResumeCommand("codex", "/home/dev/project", INJECTION);
  // The session id is only ever present as its quoteShell-escaped form.
  assert.ok(command.includes(quoteShell(INJECTION)));
});

test("agentConfig codex args inline the prompt via double-quoted command substitution", () => {
  const codex = agentConfig("codex");
  assert.equal(codex.executable, "codex");
  // Double-quoted $(...) is safe: bash does not re-evaluate the substituted text.
  assert.equal(codex.args("/ws", "/tmp/p.md", "bash"), `-c shell_environment_policy.inherit=all --cd '/ws' -- "$(cat '/tmp/p.md')"`);
  assert.equal(codex.args("/ws", null, "bash"), `-c shell_environment_policy.inherit=all --cd '/ws'`);
});

test("agentConfig claude args include the mcp config flag and quote the prompt path", () => {
  const claude = agentConfig("claude");
  assert.equal(
    claude.args("/ws", "/tmp/p.md", "bash", { configPath: "/tmp/mcp.json" }),
    `--mcp-config '/tmp/mcp.json' -- "$(cat '/tmp/p.md')"`,
  );
  assert.equal(claude.resumeArgs("/ws", "s1", "bash", { configPath: "/tmp/mcp.json" }), `claude --mcp-config '/tmp/mcp.json' --resume 's1'`);
});

test("agentConfig claude args pin a pre-assigned session id ahead of the other flags", () => {
  const claude = agentConfig("claude");
  assert.equal(
    claude.args("/ws", "/tmp/p.md", "bash", { configPath: "/tmp/mcp.json" }, "11111111-2222-3333-4444-555555555555"),
    `--session-id '11111111-2222-3333-4444-555555555555' --mcp-config '/tmp/mcp.json' -- "$(cat '/tmp/p.md')"`,
  );
  assert.equal(
    claude.args("/ws", null, "bash", null, "11111111-2222-3333-4444-555555555555"),
    `--session-id '11111111-2222-3333-4444-555555555555'`,
  );
});

test("launchCommand for claude threads the new session id through fully quoted", () => {
  const command = launchCommand("claude", "/home/dev/project", null, null, "abc-123");
  assert.match(command, /claude --session-id 'abc-123'/);
  // A malicious session id must only ever appear quoteShell-escaped.
  const hostile = launchCommand("claude", "/home/dev/project", null, null, INJECTION);
  assert.ok(hostile.includes(`--session-id ${quoteShell(INJECTION)}`));
});

test("launchCommand without a new session id matches the legacy claude launch", () => {
  const command = launchCommand("claude", "/home/dev/project", null, { configPath: "/tmp/mcp.json" });
  assert.doesNotMatch(command, /--session-id/);
  assert.match(command, /claude --mcp-config '\/tmp\/mcp.json'/);
});

test("PowerShell builder splats the new claude session id without string interpolation", () => {
  const command = launchPowerShellCommand("claude", "C:\\ws", null, null, "sess'9");
  // quotePowerShell doubles single quotes: ' -> ''
  assert.match(command, /\$newSessionId = 'sess''9'/);
  assert.match(command, /if \(\$newSessionId\) \{ \$agentArgs \+= @\('--session-id', \$newSessionId\) \}/);

  const withoutId = launchPowerShellCommand("claude", "C:\\ws", null, null);
  assert.doesNotMatch(withoutId, /\$newSessionId = /);
});

test("PowerShell claude builder separates variadic mcp config from the prompt", () => {
  const command = launchPowerShellCommand("claude", "C:\\ws", "C:\\tmp\\p.md", { configPath: "C:\\tmp\\mcp.json" });
  assert.match(command, /\$mcpConfigPath = 'C:\\tmp\\mcp\.json'/);
  assert.match(command, /\$agentArgs \+= @\('--mcp-config', \$mcpConfigPath, '--'\)/);
});

test("agentConfig codex injects MCP servers as quoted -c overrides", () => {
  const codex = agentConfig("codex");
  const mcp = {
    codexConfigArgs: [
      `mcp_servers.context_workspace.command="python3"`,
      `mcp_servers.context_workspace.args=["/opt/app/mcp_server/server.py"]`,
    ],
  };
  assert.equal(
    codex.args("/ws", "/tmp/p.md", "bash", mcp),
    `-c shell_environment_policy.inherit=all -c 'mcp_servers.context_workspace.command="python3"' -c 'mcp_servers.context_workspace.args=["/opt/app/mcp_server/server.py"]' --cd '/ws' -- "$(cat '/tmp/p.md')"`,
  );
  assert.equal(
    codex.resumeArgs("/ws", "s1", "bash", mcp),
    `codex -c shell_environment_policy.inherit=all -c 'mcp_servers.context_workspace.command="python3"' -c 'mcp_servers.context_workspace.args=["/opt/app/mcp_server/server.py"]' resume --cd '/ws' 's1'`,
  );
  // Without MCP wiring the codex command is byte-for-byte the legacy launch.
  assert.equal(codex.args("/ws", "/tmp/p.md", "bash"), `-c shell_environment_policy.inherit=all --cd '/ws' -- "$(cat '/tmp/p.md')"`);
});

test("PowerShell claude builders restore claude.exe after an interrupted auto-update", () => {
  // The npm shim (claude.ps1/.cmd) still resolves via Get-Command even when the
  // auto-updater left bin/ with only claude.exe.old.<ts>, so the launch must
  // restore the newest backup before invoking the shim. Both fresh and resume
  // paths need the repair; the other agents must not get it.
  for (const command of [
    launchPowerShellCommand("claude", "C:\\ws", null, null, "abc-123"),
    launchResumePowerShellCommand("claude", "C:\\ws", "sess-1", null),
  ]) {
    assert.match(command, /node_modules\\@anthropic-ai\\claude-code\\bin/);
    assert.match(command, /Get-ChildItem -LiteralPath \$claudeBinDir -Filter 'claude\.exe\.old\.\*'/);
    assert.match(command, /Copy-Item -LiteralPath \$claudeBackup\.FullName -Destination \$claudeExe -Force/);
  }

  // Repair is claude-only: codex/opencode launches never reference the backup.
  const codex = launchPowerShellCommand("codex", "C:\\ws", null, null);
  assert.doesNotMatch(codex, /claude\.exe\.old/);
});

test("repairClaudeBinaryPowerShell only restores when the exe is missing but a backup exists", () => {
  const snippet = repairClaudeBinaryPowerShell();
  // Guarded on a missing exe so a healthy install is left untouched.
  assert.match(snippet, /-not \(Test-Path -LiteralPath \$claudeExe\)/);
  // Picks the newest backup deterministically.
  assert.match(snippet, /Sort-Object LastWriteTime -Descending \| Select-Object -First 1/);
  // Verify the restored/current shim and fall back to another runnable install.
  assert.match(snippet, /\& \$agentCommand --version/);
  assert.match(snippet, /Get-Command claude -All/);
  assert.match(snippet, /Claude Code is installed but not runnable/);
});

test("repairClaudeBinaryPowerShell only reruns the --version probe when the install changed", () => {
  const snippet = repairClaudeBinaryPowerShell();
  // The probe result is cached per resolved command and install write times.
  assert.match(snippet, /\$claudeProbeParts = @\(\$resolvedAgent\.Path, .*LastWriteTimeUtc\.Ticks\)/);
  assert.match(snippet, /claude-launch-probe\.txt/);
  const cacheCheck = snippet.indexOf("-eq $claudeProbeKey");
  const probe = snippet.indexOf("& $agentCommand --version");
  const cacheWrite = snippet.indexOf("Set-Content -LiteralPath $claudeProbeCache");
  assert.ok(cacheCheck > 0 && cacheCheck < probe, "cache is consulted before probing");
  assert.ok(probe < cacheWrite, "only a successful probe is cached");
  assert.match(snippet, /if \(\$claudeLaunchReady -and \$claudeProbeKey\)/);
});

test("agentConfig opencode collapses prompt whitespace and quotes the path", () => {
  const opencode = agentConfig("opencode");
  assert.equal(
    opencode.args("/ws", "/tmp/p.md", "bash"),
    `--prompt "$(tr '\\r\\n' '  ' < '/tmp/p.md')" '/ws'`,
  );
});

test("agentConfig grok passes the workspace via --cwd and resumes with -r", () => {
  const grok = agentConfig("grok");
  assert.equal(grok.executable, "grok");
  assert.equal(
    grok.args("/ws", "/tmp/p.md", "bash"),
    `--cwd '/ws' "$(tr '\\r\\n' '  ' < '/tmp/p.md')"`,
  );
  assert.equal(grok.args("/ws", null, "bash"), `--cwd '/ws'`);
  assert.equal(grok.args("/ws", "/tmp/p.md", "bash", null, null, "grok-4"), `--model 'grok-4' --cwd '/ws' "$(tr '\\r\\n' '  ' < '/tmp/p.md')"`);
  assert.equal(grok.resumeArgs("/ws", "s1", "bash"), `grok --cwd '/ws' -r 's1'`);
});

test("launchCommand treats Grok as a PATH-installed agent", () => {
  const command = launchCommand("grok", "/home/dev/project", null);
  assert.match(command, /command -v 'grok'/);
  assert.match(command, /grok --cwd '\/home\/dev\/project'/);
  assert.match(command, /https:\/\/docs\.x\.ai\/build\/overview/);
});

test("agentConfig gemini runs agy in the pane's folder, starts a task interactively and resumes with --conversation", () => {
  const gemini = agentConfig("gemini");
  assert.equal(gemini.executable, "agy");
  assert.equal(gemini.label, "Gemini");
  assert.equal(gemini.args("/ws", "/tmp/p.md", "bash"), `--prompt-interactive "$(cat '/tmp/p.md')"`);
  assert.equal(gemini.args("/ws", null, "bash"), "");
  assert.equal(
    gemini.args("/ws", "/tmp/p.md", "bash", null, null, "gemini-4-neon-high"),
    `--model 'gemini-4-neon-high' --prompt-interactive "$(cat '/tmp/p.md')"`,
  );
  assert.equal(gemini.resumeArgs("/ws", "c1", "bash"), `agy --conversation 'c1'`);
});

test("launchCommand treats Gemini as a PATH-installed agent", () => {
  const command = launchCommand("gemini", "/home/dev/project", null);
  assert.match(command, /cd '\/home\/dev\/project'/);
  assert.match(command, /command -v 'agy'/);
  assert.match(command, /curl -fsSL https:\/\/antigravity\.google\/cli\/install\.sh \| bash/);
  assert.match(command, /; agy; exec bash -l$/);
  const resume = launchResumeCommand("gemini", "/home/dev/project", "c1");
  assert.match(resume, /cd '\/home\/dev\/project'/);
  assert.match(resume, /agy --conversation 'c1'/);
});

test("PowerShell gemini builders assemble the prompt, model and conversation argv", () => {
  const fresh = launchPowerShellCommand("gemini", "C:\\ws", "C:\\tmp\\p.md", null);
  assert.match(fresh, /\$agentCommand = 'agy'/);
  assert.match(fresh, /Set-Location -LiteralPath \$workspace/);
  assert.match(fresh, /\$agentArgs = \$modelArgs \+ @\('--prompt-interactive', \$prompt\)/);
  assert.match(fresh, /winget install --id Google\.AntigravityCLI -e/);

  const bare = launchPowerShellCommand("gemini", "C:\\ws", null, null);
  assert.match(bare, /\$modelArgs = @\(\)/);
  assert.match(bare, /\$agentArgs = @\(\) \+ \$modelArgs/);

  const model = launchPowerShellCommand("gemini", "C:\\ws", null, null, null, "gemini-4-neon-high");
  assert.match(model, /\$modelArgs = @\('--model', 'gemini-4-neon-high'\)/);

  const resume = launchResumePowerShellCommand("gemini", "C:\\ws", "c'1");
  assert.match(resume, /\$sessionId = 'c''1'/);
  assert.match(resume, /\$agentArgs = @\('--conversation', \$sessionId\)/);
});

test("Gemini panes never skip agy's permission prompts, like the other agents", () => {
  for (const command of [
    launchCommand("gemini", "/ws", "/tmp/p.md"),
    launchResumeCommand("gemini", "/ws", "c1"),
    launchPowerShellCommand("gemini", "C:\\ws", "C:\\tmp\\p.md", null),
    launchResumePowerShellCommand("gemini", "C:\\ws", "c1"),
  ]) {
    assert.doesNotMatch(command, /dangerously|--mode/);
  }
});

test("PowerShell builders pass values through quotePowerShell, not raw interpolation", () => {
  const command = launchPowerShellCommand("codex", "C:\\Users\\dev\\proj", "C:\\tmp\\p.md", null);
  assert.match(command, /\$workspace = 'C:\\Users\\dev\\proj'/);
  assert.match(command, /Set-Location -LiteralPath \$workspace/);
  // Codex prompt is splatted as an array element ($prompt), never string-built.
  assert.match(command, /@\('-c', 'shell_environment_policy.inherit=all'\) \+ \$mcpConfigArgs \+ \$modelArgs \+ @\('--cd', \$workspace, '--', \$prompt\)/);
  // With no MCP wiring the spliced array is empty.
  assert.match(command, /\$mcpConfigArgs = @\(\)/);
  // With no explicit model the spliced model array is empty too.
  assert.match(command, /\$modelArgs = @\(\)/);
});

test("PowerShell builders keep Codex TOML values intact until native argument serialization", () => {
  for (const shell of ["powershell.exe", "pwsh.exe"]) {
    const override = 'mcp_servers.context_workspace.command="python3"';
    const command = launchPowerShellCommand("codex", "C:\\ws", null, { codexConfigArgs: [override] }, null, null, shell);
    assert.ok(command.includes(`$mcpConfigArgs = @('-c', '${override}')`));
  }
});

test("PowerShell OpenCode and Grok builders put the task on one line, like their bash builders", () => {
  const flatten = "$agentPrompt = (($prompt -replace '[\\r\\n]+', ' ') -replace '\\s{2,}', ' ').Trim()";
  const opencode = launchPowerShellCommand("opencode", "C:\\ws", "C:\\tmp\\p.md", null);
  assert.ok(opencode.includes(`${flatten}; $agentArgs = $modelArgs + @('--prompt', $agentPrompt, $workspace)`));
  const grok = launchPowerShellCommand("grok", "C:\\ws", "C:\\tmp\\p.md", null);
  assert.ok(grok.includes(`${flatten}; $agentArgs = $modelArgs + @('--cwd', $workspace, $agentPrompt)`));
});

test("PowerShell resume builder quotes the session id", () => {
  const command = launchResumePowerShellCommand("claude", "C:\\ws", "sess'9", null);
  // quotePowerShell doubles single quotes: ' -> ''
  assert.match(command, /\$sessionId = 'sess''9'/);
});

test("PowerShell codex panes use npm's machine-wide install, never a private prefix", () => {
  // Setting NPM_CONFIG_PREFIX in Codex panes sent Codex's self-updates (npm install -g) to ~/.npm-global, so the
  // copy Athena ran and the one every other terminal ran drifted apart.
  for (const command of [
    launchPowerShellCommand("codex", "C:\\ws", null, null),
    launchResumePowerShellCommand("codex", "C:\\ws", "abc123"),
  ]) {
    assert.doesNotMatch(command, /NPM_CONFIG_PREFIX|\.npm-global/);
  }
});

test("PowerShell missing-agent guidance gives the Windows install command for every agent", () => {
  assert.match(launchPowerShellCommand("claude", "C:\\ws", null, null), /npm install -g @anthropic-ai\/claude-code@latest/);
  assert.match(launchPowerShellCommand("opencode", "C:\\ws", null, null), /npm install -g opencode-ai@latest/);
  assert.match(launchHermesPowerShellCommand("C:\\ws"), /hermes-agent\.nousresearch\.com\/install\.ps1/);
});

test("agentConfig args omit --model unless a model is explicitly requested", () => {
  // The default (no model) launch must be byte-for-byte the legacy command so
  // unspecified spawns keep using each agent CLI's own default model.
  assert.equal(agentConfig("codex").args("/ws", null, "bash"), `-c shell_environment_policy.inherit=all --cd '/ws'`);
  assert.equal(agentConfig("claude").args("/ws", null, "bash"), "");
  assert.equal(agentConfig("opencode").args("/ws", "/tmp/p.md", "bash"), `--prompt "$(tr '\\r\\n' '  ' < '/tmp/p.md')" '/ws'`);
});

test("agentConfig threads an explicit model through as a quoted --model flag", () => {
  // claude/codex take a bare model id; opencode takes provider/model.
  assert.equal(
    agentConfig("claude").args("/ws", "/tmp/p.md", "bash", null, null, "opus"),
    `--model 'opus' "$(cat '/tmp/p.md')"`,
  );
  assert.equal(
    agentConfig("codex").args("/ws", null, "bash", null, null, "gpt-5-codex"),
    `-c shell_environment_policy.inherit=all --model 'gpt-5-codex' --cd '/ws'`,
  );
  assert.equal(
    agentConfig("opencode").args("/ws", "/tmp/p.md", "bash", null, null, "anthropic/claude-opus-4-8"),
    `--model 'anthropic/claude-opus-4-8' --prompt "$(tr '\\r\\n' '  ' < '/tmp/p.md')" '/ws'`,
  );
});

test("launchCommand quote-escapes a hostile model value", () => {
  const command = launchCommand("claude", "/home/dev/project", null, null, null, INJECTION);
  assert.ok(command.includes(`--model ${quoteShell(INJECTION)}`));
});

test("PowerShell builders splice an explicit model array, empty by default", () => {
  const codex = launchPowerShellCommand("codex", "C:\\ws", "C:\\tmp\\p.md", null, null, "gpt-5-codex");
  assert.match(codex, /\$modelArgs = @\('--model', 'gpt-5-codex'\)/);
  assert.match(codex, /\$mcpConfigArgs \+ \$modelArgs \+ @\('--cd', \$workspace, '--', \$prompt\)/);

  const claude = launchPowerShellCommand("claude", "C:\\ws", null, null, null, "opus");
  assert.match(claude, /\$modelArgs = @\('--model', 'opus'\)/);
  assert.match(claude, /\$agentArgs = @\(\) \+ \$modelArgs/);

  const opencode = launchPowerShellCommand("opencode", "C:\\ws", null);
  assert.match(opencode, /\$modelArgs = @\(\)/);
  assert.match(opencode, /\$agentArgs = \$modelArgs \+ @\(\$workspace\)/);
});

test("the five effort levels are the only valid ones", () => {
  assert.deepEqual(AGENT_EFFORTS, ["low", "medium", "high", "xhigh", "max"]);
  for (const level of AGENT_EFFORTS) assert.equal(isAgentEffort(level), true, level);
  for (const invalid of ["HIGH", "minimal", "", null, "high "]) assert.equal(isAgentEffort(invalid), false, String(invalid));
});

test("bash launches pass an effort to Claude and Gemini as --effort and to Codex as a quoted TOML override", () => {
  const ws = "/home/dev/project";
  assert.match(launchCommand("claude", ws, "/tmp/p.md", null, null, "opus", "high"),
    /claude --model 'opus' --effort 'high' "\$\(cat '\/tmp\/p\.md'\)"/);
  assert.match(launchCommand("gemini", ws, "/tmp/p.md", null, null, "gemini-4-neon-high", "xhigh"),
    /agy --model 'gemini-4-neon-high' --effort 'xhigh' --prompt-interactive "\$\(cat '\/tmp\/p\.md'\)"/);
  assert.ok(launchCommand("codex", ws, "/tmp/p.md", null, null, "gpt-x", "low").includes(
    `codex -c shell_environment_policy.inherit=all --model 'gpt-x' -c 'model_reasoning_effort="low"' --cd '/home/dev/project' -- "$(cat '/tmp/p.md')"`));
  // An effort with the agent's default model.
  assert.ok(launchCommand("codex", ws, null, null, null, null, "max").includes(
    `codex -c shell_environment_policy.inherit=all -c 'model_reasoning_effort="max"' --cd '/home/dev/project'`));
  assert.match(launchCommand("claude", ws, null, null, null, null, "low"), /claude --effort 'low'(;|$)/);
});

test("bash resumes take a model and an effort, kept away from Claude's variadic MCP flag", () => {
  const ws = "/home/dev/project";
  assert.ok(launchResumeCommand("claude", ws, "s-1", { configPath: "/tmp/m.json" }, "opus", "high").includes(
    "claude --model 'opus' --effort 'high' --mcp-config '/tmp/m.json' --resume 's-1'"));
  assert.ok(launchResumeCommand("gemini", ws, "c-1", null, "gemini-4-neon-low", "low").includes(
    "agy --model 'gemini-4-neon-low' --effort 'low' --conversation 'c-1'"));
  assert.ok(launchResumeCommand("codex", ws, "r-1", null, "gpt-x", "xhigh").includes(
    `codex -c shell_environment_policy.inherit=all resume --model 'gpt-x' -c 'model_reasoning_effort="xhigh"' --cd '/home/dev/project' 'r-1'`));
  assert.ok(launchResumeCommand("codex", ws, "r-1", null, null, null).includes(
    "codex -c shell_environment_policy.inherit=all resume --cd '/home/dev/project' 'r-1'"));
});

test("PowerShell launches add the effort to the spliced model array", () => {
  const claude = launchPowerShellCommand("claude", "C:\ws", null, null, null, "opus", "powershell.exe", "high");
  assert.ok(claude.includes("$modelArgs = @('--model', 'opus', '--effort', 'high')"));
  const gemini = launchPowerShellCommand("gemini", "C:\ws", null, null, null, null, "pwsh.exe", "low");
  assert.ok(gemini.includes("$modelArgs = @('--effort', 'low')"));
  const codex = launchPowerShellCommand("codex", "C:\ws", "C:\tmp\p.md", null, null, "gpt-x", "powershell.exe", "max");
  assert.ok(codex.includes(`$modelArgs = @('--model', 'gpt-x', '-c', 'model_reasoning_effort="max"')`));
  assert.ok(codex.includes("$mcpConfigArgs + $modelArgs + @('--cd', $workspace, '--', $prompt)"));
});

test("PowerShell resumes take a model and an effort; Codex gets them after resume", () => {
  const codex = launchResumePowerShellCommand("codex", "C:\ws", "r-1", null, "powershell.exe", "gpt-x", "high");
  assert.ok(codex.includes(`$modelArgs = @('--model', 'gpt-x', '-c', 'model_reasoning_effort="high"')`));
  assert.ok(codex.includes("$mcpConfigArgs + @('resume') + $modelArgs + @('--cd', $workspace, $sessionId)"));
  const claude = launchResumePowerShellCommand("claude", "C:\ws", "s-1", { configPath: "C:\tmp\m.json" }, "pwsh.exe", "opus", "xhigh");
  assert.ok(claude.includes("$modelArgs = @('--model', 'opus', '--effort', 'xhigh')"));
  assert.ok(claude.includes("$agentArgs = @() + $modelArgs; if ($mcpConfigPath) { $agentArgs += @('--mcp-config', $mcpConfigPath) }; $agentArgs += @('--resume', $sessionId)"));
  const gemini = launchResumePowerShellCommand("gemini", "C:\ws", "c-1", null, "pwsh.exe", "gemini-4-neon-low", "low");
  assert.ok(gemini.includes("$agentArgs = $modelArgs + @('--conversation', $sessionId)"));
});

test("an effort changes nothing for agents that take none, and a launch without one is unchanged", () => {
  for (const kind of ["opencode", "grok", "hermes", "shell"]) {
    assert.equal(launchCommand(kind, "/ws", "/tmp/p.md", null, null, "m", "high"), launchCommand(kind, "/ws", "/tmp/p.md", null, null, "m"), kind);
    assert.equal(launchResumeCommand(kind === "shell" ? "codex" : kind, "/ws", "r", null), launchResumeCommand(kind === "shell" ? "codex" : kind, "/ws", "r", null, null, null), kind);
  }
  for (const kind of ["opencode", "grok"]) {
    assert.equal(launchPowerShellCommand(kind, "C:\ws", null, null, null, "m", "pwsh.exe", "high"), launchPowerShellCommand(kind, "C:\ws", null, null, null, "m", "pwsh.exe"), kind);
    assert.equal(launchResumePowerShellCommand(kind, "C:\ws", "r", null, "pwsh.exe", "m", "high"), launchResumePowerShellCommand(kind, "C:\ws", "r", null, "pwsh.exe"), kind);
  }
});

test("terminalLaunch applies a model to a resume only together with an effort", () => {
  const command = (launch) => launch.args.at(-1);
  // Callers that resume with a model but no effort keep today's resume command.
  assert.equal(command(terminalLaunch("claude", "/ws", null, "s-1", null, null, "opus")), command(terminalLaunch("claude", "/ws", null, "s-1")));
  const withEffort = command(terminalLaunch("claude", "/ws", null, "s-1", null, null, "opus", "high"));
  assert.match(withEffort, /opus/);
  assert.match(withEffort, /high/);
  assert.match(withEffort, /s-1/);
});

test("Hermes PowerShell builder launches native hermes without WSL", () => {
  const resume = launchHermesPowerShellCommand("C:\\ws", "h-1");
  // The native Windows Hermes build is invoked directly; no WSL bridge remains.
  assert.doesNotMatch(resume, /wsl/i);
  assert.match(resume, /\$workspace = 'C:\\ws'/);
  assert.match(resume, /Set-Location -LiteralPath \$workspace/);
  assert.match(resume, /Get-Command hermes -ErrorAction SilentlyContinue/);
  assert.match(resume, /\$agentArgs = @\('--resume', \$sessionId\)/);
  assert.match(resume, /\$sessionId = 'h-1'/);

  const fresh = launchHermesPowerShellCommand("C:\\ws");
  assert.doesNotMatch(fresh, /wsl/i);
  assert.doesNotMatch(fresh, /--resume/);
  assert.match(fresh, /& hermes$/);
});

test("a hostile model value stays quoted in every settings position", () => {
  const hostile = "-x'; rm -rf ~; echo '";
  for (const command of [
    launchCommand("codex", "/ws", null, null, null, hostile, "high"),
    launchCommand("gemini", "/ws", null, null, null, hostile, "high"),
    launchResumeCommand("claude", "/ws", "s-1", null, hostile, "high"),
  ]) assert.ok(command.includes(`--model ${quoteShell(hostile)}`), command);
});

const REPLIES = ".athena/orchestrator/0a1b2c3d/replies";
const REPLIES_GRANT = "Edit(.athena/orchestrator/0a1b2c3d/replies/**)";

test("a Claude orchestrator worker is launched able to write in its replies folder without asking", () => {
  const ws = "/home/dev/project";
  assert.ok(launchCommand("claude", ws, "/tmp/p.md", null, null, "opus", "high", REPLIES).includes(
    `claude --allowedTools '${REPLIES_GRANT}' --model 'opus' --effort 'high' "$(cat '/tmp/p.md')"`));
  assert.ok(launchResumeCommand("claude", ws, "s-1", null, "opus", "high", REPLIES).includes(
    `claude --allowedTools '${REPLIES_GRANT}' --model 'opus' --effort 'high' --resume 's-1'`));
  assert.ok(launchPowerShellCommand("claude", "C:/ws", null, null, null, null, "powershell.exe", "low", REPLIES).includes(
    `$modelArgs = @('--allowedTools', '${REPLIES_GRANT}', '--effort', 'low')`));
  assert.ok(launchResumePowerShellCommand("claude", "C:/ws", "s-1", null, "pwsh.exe", "opus", "xhigh", REPLIES).includes(
    `$modelArgs = @('--allowedTools', '${REPLIES_GRANT}', '--model', 'opus', '--effort', 'xhigh')`));
  const resumed = terminalLaunch("claude", ws, null, "s-1", null, null, "opus", "high", REPLIES);
  assert.ok(resumed.args.join(" ").includes(REPLIES_GRANT));
});

test("the replies grant is Claude's alone, and always has a flag after it", () => {
  const ws = "/home/dev/project";
  // Codex and Gemini have no such flag, and write their replies under their own approval settings.
  for (const kind of ["codex", "gemini"]) {
    assert.equal(launchCommand(kind, ws, null, null, null, null, "low", REPLIES).includes("allowedTools"), false, kind);
    assert.equal(launchPowerShellCommand(kind, "C:/ws", null, null, null, null, "pwsh.exe", "low", REPLIES).includes("allowedTools"), false, kind);
  }
  // --allowedTools takes every value up to the next flag: without the effort after it, it would swallow the task.
  assert.equal(launchCommand("claude", ws, "/tmp/p.md", null, null, null, null, REPLIES).includes("allowedTools"), false);
});

test("only the replies folder of an orchestrator mailbox can be granted", () => {
  assert.equal(isOrchestratorRepliesPath(REPLIES), true);
  for (const invalid of ["**", ".athena", ".athena/orchestrator/0a1b2c3d", ".athena/orchestrator/0a1b2c3d/replies/..",
    ".athena/orchestrator/../../replies", ".athena/orchestrator/XYZ/replies", "/home/dev/.athena/orchestrator/0a1b2c3d/replies",
    ".athena\\orchestrator\\0a1b2c3d\\replies", `${REPLIES})`, `${REPLIES} Bash`, "", null, 7]) {
    assert.equal(isOrchestratorRepliesPath(invalid), false, String(invalid));
    assert.equal(launchCommand("claude", "/ws", null, null, null, null, "low", invalid).includes("allowedTools"), false, String(invalid));
  }
});

test("an orchestrator worker of Gemini or Codex opens trusting its folder, for that session only", () => {
  const ws = "/home/dev/project";
  // Gemini: the Antigravity CLI takes settings for one session, never saved.
  assert.ok(launchCommand("gemini", ws, "/tmp/p.md", null, null, "gemini-4-neon-low", "low", REPLIES).includes(
    `agy --model 'gemini-4-neon-low' --effort 'low' --settings '{"trustedWorkspaces":["/home/dev/project"]}' --prompt-interactive "$(cat '/tmp/p.md')"`));
  assert.ok(launchResumeCommand("gemini", ws, "c-1", null, null, "low", REPLIES).includes(
    `agy --effort 'low' --settings '{"trustedWorkspaces":["/home/dev/project"]}' --conversation 'c-1'`));
  // Codex: a config override for one run.
  assert.ok(launchCommand("codex", ws, null, null, null, null, "low", REPLIES).includes(
    `-c 'model_reasoning_effort="low"' -c 'projects./home/dev/project.trust_level=trusted' --cd '/home/dev/project'`));
  assert.ok(launchResumeCommand("codex", ws, "r-1", null, "gpt-x", "high", REPLIES).includes(
    `resume --model 'gpt-x' -c 'model_reasoning_effort="high"' -c 'projects./home/dev/project.trust_level=trusted' --cd '/home/dev/project' 'r-1'`));
  // A Windows folder keeps its backslashes: the JSON escapes them, the Codex key takes them as they are.
  const gemini = launchPowerShellCommand("gemini", "C:\\Work\\my app", null, null, null, null, "pwsh.exe", "low", REPLIES);
  assert.ok(gemini.includes(`$modelArgs = @('--effort', 'low', '--settings', '{"trustedWorkspaces":["C:\\\\Work\\\\my app"]}')`), gemini);
  const codex = launchResumePowerShellCommand("codex", "C:\\Work\\my app", "r-1", null, "powershell.exe", null, "high", REPLIES);
  assert.ok(codex.includes(`$modelArgs = @('-c', 'model_reasoning_effort="high"', '-c', 'projects.C:\\Work\\my app.trust_level=trusted')`), codex);
  const launched = terminalLaunch("gemini", ws, null, undefined, null, null, null, "low", REPLIES);
  assert.ok(launched.args.join(" ").includes("trustedWorkspaces"));
});

test("session trust is for orchestrator workers alone, and Codex goes without it when its key cannot name the folder", () => {
  // No replies folder, no worker: every other launch asks about the folder as it always did.
  for (const kind of ["gemini", "codex", "claude"]) {
    assert.equal(/trustedWorkspaces|trust_level/.test(launchCommand(kind, "/home/dev/project", "/tmp/p.md", null, null, "m", "low")), false, kind);
    assert.equal(/trustedWorkspaces|trust_level/.test(launchPowerShellCommand(kind, "C:\\Work\\app", null, null, null, "m", "pwsh.exe", "low")), false, kind);
  }
  // Codex splits a -c key on dots without reading quotes, and its value starts at the first "=".
  for (const folder of ["/home/dev/my.project", "/home/dev/a=b", "/home/jane.doe/app"]) {
    assert.equal(launchCommand("codex", folder, null, null, null, null, "low", REPLIES).includes("trust_level"), false, folder);
  }
  // Claude Code has no flag for it: it trusts a folder the user accepted, or one inside it.
  assert.equal(/trustedWorkspaces|trust_level/.test(launchCommand("claude", "/home/dev/project", null, null, null, null, "low", REPLIES)), false);
});

test("a resume with an effort takes a task at launch, the way each CLI wants it", () => {
  const ws = "/home/dev/project";
  // Claude: a positional prompt, kept apart from the flags that take several values.
  assert.ok(launchResumeCommand("claude", ws, "s-1", { configPath: "/tmp/m.json" }, "opus", "high", REPLIES, "/tmp/p.md").includes(
    `--effort 'high' --mcp-config '/tmp/m.json' --resume 's-1' -- "$(cat '/tmp/p.md')"`));
  assert.ok(launchResumeCommand("gemini", ws, "c-1", null, null, "low", REPLIES, "/tmp/p.md").includes(
    `--conversation 'c-1' --prompt-interactive "$(cat '/tmp/p.md')"`));
  assert.ok(launchResumeCommand("codex", ws, "r-1", null, "gpt-x", "high", REPLIES, "/tmp/p.md").includes(
    `--cd '/home/dev/project' 'r-1' -- "$(cat '/tmp/p.md')"`));

  const claude = launchResumePowerShellCommand("claude", "C:/ws", "s-1", { configPath: "C:/tmp/m.json" }, "pwsh.exe", "opus", "xhigh", REPLIES, "C:/tmp/p.md");
  assert.ok(claude.includes("$promptPath = 'C:/tmp/p.md'"), claude);
  assert.ok(claude.includes("$prompt = [string](Get-Content -LiteralPath $promptPath -Raw -Encoding UTF8 -ErrorAction Stop)"), claude);
  assert.ok(claude.includes("$agentArgs += @('--resume', $sessionId, '--', $prompt)"), claude);
  const gemini = launchResumePowerShellCommand("gemini", "C:/ws", "c-1", null, "pwsh.exe", null, "low", REPLIES, "C:/tmp/p.md");
  assert.ok(gemini.includes("$agentArgs = $modelArgs + @('--conversation', $sessionId, '--prompt-interactive', $prompt)"), gemini);
  const codex = launchResumePowerShellCommand("codex", "C:/ws", "r-1", null, "powershell.exe", null, "high", REPLIES, "C:/tmp/p.md");
  assert.ok(codex.includes("@('resume') + $modelArgs + @('--cd', $workspace, $sessionId, '--', $prompt)"), codex);
});

test("a resume without an effort, or of an agent that takes none, never carries a task", () => {
  const ws = "/home/dev/project";
  const command = (launch) => launch.args.at(-1);
  for (const kind of ["claude", "codex", "gemini", "opencode", "grok"]) {
    assert.equal(command(terminalLaunch(kind, ws, "/tmp/p.md", "s-1")), command(terminalLaunch(kind, ws, null, "s-1")), kind);
    assert.equal(launchResumeCommand(kind, ws, "s-1", null, null, null, null, null), launchResumeCommand(kind, ws, "s-1"), kind);
  }
  for (const kind of ["opencode", "grok"]) {
    assert.equal(command(terminalLaunch(kind, ws, "/tmp/p.md", "s-1", null, null, null, "low")), command(terminalLaunch(kind, ws, null, "s-1")), kind);
  }
  // With an effort (an orchestrator worker), the task reaches the resume.
  for (const kind of ["claude", "codex", "gemini"]) {
    assert.ok(command(terminalLaunch(kind, ws, "/tmp/p.md", "s-1", null, null, null, "low", REPLIES)).includes("/tmp/p.md"), kind);
  }
});

test("an orchestrator worker's pane ends when its agent does; every other pane keeps its shell", () => {
  const ws = process.platform === "win32" ? "C:\\Work\\app" : "/home/dev/project";
  // On Windows the pane's shell is told to stay (-NoExit); elsewhere the launch ends by starting a new shell.
  const staysOpen = (launch) => launch.args.includes("-NoExit") || /exec bash -l$/.test(launch.args.at(-1));
  for (const kind of ["claude", "codex", "gemini"]) {
    assert.equal(staysOpen(terminalLaunch(kind, ws, "/tmp/p.md", undefined, null, null, null, "low", REPLIES)), false, `${kind} worker`);
    assert.equal(staysOpen(terminalLaunch(kind, ws, null, "s-1", null, null, null, "low", REPLIES)), false, `${kind} worker, resumed`);
    assert.equal(staysOpen(terminalLaunch(kind, ws, "/tmp/p.md")), true, kind);
    assert.equal(staysOpen(terminalLaunch(kind, ws, null, "s-1")), true, `${kind}, resumed`);
    assert.equal(staysOpen(terminalLaunch(kind, ws, null, undefined, null, null, "m", "low")), true, `${kind} with an effort but no mailbox`);
  }
  // A worker whose CLI is not installed ends too, instead of leaving a shell behind.
  assert.equal(launchCommand("codex", "/ws", null, null, null, null, "low", REPLIES).includes("exec bash -l"), false);
  assert.equal(launchResumeCommand("codex", "/ws", "r-1", null, null, "low", REPLIES).includes("exec bash -l"), false);
  assert.equal(launchCommand("codex", "/ws", null).endsWith("exec bash -l"), true);
});
