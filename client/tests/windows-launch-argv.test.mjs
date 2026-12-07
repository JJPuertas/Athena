import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { quotePowerShell } from "../dist-electron/platform.js";
import {
  launchHermesPowerShellCommand, launchPowerShellCommand, launchResumePowerShellCommand,
} from "../dist-electron/terminal-launch.js";

const windows = process.platform === "win32";
const cases = [
  ["Spanish", "Revisa el año y el café."],
  ["double quote", 'read "two words" and continue'],
  ["unbalanced double quote", 'one" two'],
  ["backslashes before quotes", String.raw`two \\"quoted words\"`],
  ["trailing backslash", "a path with spaces\\"],
  ["line breaks and whitespace", " first  line\r\nsecond\nthird\t "],
  ["dollar and backtick", "$HOME `literal`"],
  ["straight apostrophe", "l'outil"],
  ["typographic apostrophes", "A‘B’C‚D‛E"],
  ["JSON", JSON.stringify({ title: 'lee "esto"', folder: "C:\\Mis proyectos\\" })],
];

function installReceiver(folder) {
  const sink = path.join(folder, windows ? "receiver.exe" : "receiver");
  if (windows) {
    const framework = path.join(process.env.SystemRoot, "Microsoft.NET");
    const compiler = ["Framework64", "Framework"].map(dir => path.join(framework, dir, "v4.0.30319", "csc.exe")).find(fs.existsSync);
    const src = path.join(folder, "Receiver.cs");
    fs.writeFileSync(src, `using System;
using System.IO;
using System.Web.Script.Serialization;
class Receiver {
  static void Main(string[] args) {
    File.AppendAllText(Environment.GetEnvironmentVariable("ATHENA_TEST_ARGV"),
      new JavaScriptSerializer().Serialize(args) + Environment.NewLine);
  }
}`);
    execFileSync(compiler, ["/nologo", "/r:System.Web.Extensions.dll", `/out:${sink}`, src], { windowsHide: true });
  } else {
    fs.writeFileSync(sink, '#!/usr/bin/env node\nrequire("node:fs").appendFileSync(process.env.ATHENA_TEST_ARGV, JSON.stringify(process.argv.slice(2)) + "\\n");\n', { mode: 0o755 });
  }
  return sink;
}

for (const shell of windows ? ["powershell.exe", "pwsh.exe"] : ["pwsh"]) {
  const options = { encoding: "utf8", windowsHide: true, timeout: 30_000 };
  const builderShell = shell.startsWith("pwsh") ? "pwsh.exe" : "powershell.exe";
  const probe = spawnSync(shell, ["-NoProfile", "-Command", "$PSVersionTable.PSVersion.ToString()"], options);
  const skip = probe.error?.code === "ENOENT" ? "PowerShell unavailable" :
    shell.startsWith("pwsh") && /^7\.[012](?:\.|$)|^6\./.test(probe.stdout?.trim()) ? "requires PowerShell 7.3+" : false;

  test(`${shell} preserves native argv through launch, resume and npm forwarding`, { skip }, async t => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), "athena-argv-"));
    t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
    const sink = installReceiver(folder);
    const output = path.join(folder, "received.jsonl");
    const runner = path.join(folder, "launch.ps1");
    const prompt = path.join(folder, "prompt.txt");
    const shim = path.join(folder, "codex.ps1");
    const pkg = path.join(folder, "node_modules", "@openai", "codex");
    fs.mkdirSync(pkg, { recursive: true });
    fs.writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ bin: { codex: "codex.cjs" } }));
    fs.writeFileSync(path.join(pkg, "codex.cjs"),
      'require("node:fs").appendFileSync(process.env.ATHENA_TEST_ARGV, JSON.stringify(process.argv.slice(2)) + "\\n");\n');
    fs.writeFileSync(shim, '& node "$PSScriptRoot/node_modules/@openai/codex/codex.cjs" $args\n');
    const setup = [
      "$ErrorActionPreference = 'Stop'",
      ...["agy", "grok", "opencode", "claude", "hermes"].map(name => `Set-Alias ${name} ${quotePowerShell(sink)}`),
      `Set-Alias codex ${quotePowerShell(shim)}`,
    ];
    await t.test("the supplied punctuation stays inside a single literal AST", () => {
      const value = "a’; Write-Output INYECTADO; ’b";
      const source = Buffer.from(quotePowerShell(value), "utf8").toString("base64");
      const inspect = [
        `$source = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${source}'))`,
        "$tokens = $null; $errors = $null",
        "$ast = [Management.Automation.Language.Parser]::ParseInput($source, [ref]$tokens, [ref]$errors)",
        "if ($errors.Count -or $ast.EndBlock.Statements.Count -ne 1) { exit 1 }",
        "$expr = $ast.EndBlock.Statements[0].PipelineElements[0].Expression",
        "if ($expr -isnot [Management.Automation.Language.StringConstantExpressionAst]) { exit 2 }",
        "[Console]::WriteLine([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($expr.Value)))",
      ].join("\n");
      const encoded = Buffer.from(inspect, "utf16le").toString("base64");
      const received = execFileSync(shell, ["-NoProfile", "-EncodedCommand", encoded], options);
      assert.equal(Buffer.from(received.trim(), "base64").toString("utf8"), value);
    });
    function receive(commands) {
      fs.writeFileSync(output, "");
      fs.writeFileSync(runner, "\uFEFF" + [...setup, ...commands.map(cmd => `& {\n${cmd}\n}`)].join("\n"), "utf8");
      const result = spawnSync(shell, ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", runner], {
        ...options, env: { ...process.env, ATHENA_TEST_ARGV: output, APPDATA: folder },
      });
      assert.ifError(result.error);
      assert.equal(result.status, 0, result.stderr);
      return fs.readFileSync(output, "utf8").trimEnd().split(/\r?\n/).map(line => JSON.parse(line));
    }
    await t.test("task, model and resume ID", () => {
      const commands = [];
      const expected = [];
      for (const [label, value] of cases) {
        const file = path.join(folder, label + ".md");
        fs.writeFileSync(file, value, "utf8");
        commands.push(launchPowerShellCommand("gemini", folder, file, null, null, value, builderShell),
          launchResumePowerShellCommand("gemini", folder, value, null, builderShell));
        expected.push(["--model", value, "--prompt-interactive", value], ["--conversation", value]);
      }
      assert.deepEqual(receive(commands), expected);
    });
    await t.test("shared agent builders and PowerShell forwarding shim", () => {
      const text = cases.map(([, value]) => value).join("\n");
      // OpenCode and Grok take the task on one line, as their bash builders do.
      const flat = text.replace(/[\r\n]+/g, " ").replace(/\s{2,}/g, " ").trim();
      const override = 'mcp_servers.example.args=["a b"]';
      fs.writeFileSync(prompt, text);
      const launches = ["claude", "opencode", "grok", "codex"].map(kind =>
        launchPowerShellCommand(kind, folder, prompt, { codexConfigArgs: [override] }, null, "stable", builderShell));
      launches.push(launchHermesPowerShellCommand(folder, text, builderShell));
      assert.deepEqual(receive(launches), [
        ["--model", "stable", text], ["--model", "stable", "--prompt", flat, folder],
        ["--model", "stable", "--cwd", folder, flat],
        ["-c", "shell_environment_policy.inherit=all", "-c", override, "--model", "stable", "--cd", folder, "--", text],
        ["--resume", text],
      ]);
    });
    await t.test("model and effort reach each agent, fresh and resumed, with Codex's TOML quotes intact", () => {
      const text = 'revisa el año y "dos palabras"';
      fs.writeFileSync(prompt, text);
      assert.deepEqual(receive([
        launchPowerShellCommand("claude", folder, prompt, null, null, "opus", builderShell, "high"),
        launchPowerShellCommand("gemini", folder, prompt, null, null, "gemini-4-neon-high", builderShell, "xhigh"),
        launchPowerShellCommand("codex", folder, prompt, null, null, "gpt-x", builderShell, "max"),
        launchResumePowerShellCommand("claude", folder, "s-1", null, builderShell, "opus", "low"),
        launchResumePowerShellCommand("gemini", folder, "c-1", null, builderShell, null, "medium"),
        launchResumePowerShellCommand("codex", folder, "r-1", null, builderShell, "gpt-x", "xhigh"),
        // An orchestrator worker: the grant for its replies folder reaches Claude whole, ahead of the other flags.
        launchPowerShellCommand("claude", folder, prompt, null, null, "opus", builderShell, "high", ".athena/orchestrator/0a1b2c3d/replies"),
        launchResumePowerShellCommand("claude", folder, "s-1", null, builderShell, null, "low", ".athena/orchestrator/0a1b2c3d/replies"),
        // Workers of Gemini and Codex: the session trust for their folder arrives whole, quotes and backslashes included.
        launchPowerShellCommand("gemini", folder, prompt, null, null, null, builderShell, "low", ".athena/orchestrator/0a1b2c3d/replies"),
        launchResumePowerShellCommand("codex", folder, "r-1", null, builderShell, null, "low", ".athena/orchestrator/0a1b2c3d/replies"),
        // A restarted worker: the conversation it reopens and its next task, both in one launch.
        launchResumePowerShellCommand("claude", folder, "s-1", null, builderShell, null, "low", ".athena/orchestrator/0a1b2c3d/replies", prompt),
        launchResumePowerShellCommand("gemini", folder, "c-1", null, builderShell, null, "medium", null, prompt),
        launchResumePowerShellCommand("codex", folder, "r-1", null, builderShell, "gpt-x", "xhigh", null, prompt),
      ]), [
        ["--model", "opus", "--effort", "high", text],
        ["--model", "gemini-4-neon-high", "--effort", "xhigh", "--prompt-interactive", text],
        ["-c", "shell_environment_policy.inherit=all", "--model", "gpt-x", "-c", 'model_reasoning_effort="max"', "--cd", folder, "--", text],
        ["--model", "opus", "--effort", "low", "--resume", "s-1"],
        ["--effort", "medium", "--conversation", "c-1"],
        ["-c", "shell_environment_policy.inherit=all", "resume", "--model", "gpt-x", "-c", 'model_reasoning_effort="xhigh"', "--cd", folder, "r-1"],
        ["--allowedTools", "Edit(.athena/orchestrator/0a1b2c3d/replies/**)", "--model", "opus", "--effort", "high", text],
        ["--allowedTools", "Edit(.athena/orchestrator/0a1b2c3d/replies/**)", "--effort", "low", "--resume", "s-1"],
        ["--effort", "low", "--settings", JSON.stringify({ trustedWorkspaces: [folder] }), "--prompt-interactive", text],
        ["-c", "shell_environment_policy.inherit=all", "resume", "-c", 'model_reasoning_effort="low"',
          ...(/[.=]/.test(folder) ? [] : ["-c", `projects.${folder}.trust_level=trusted`]), "--cd", folder, "r-1"],
        ["--allowedTools", "Edit(.athena/orchestrator/0a1b2c3d/replies/**)", "--effort", "low", "--resume", "s-1", "--", text],
        ["--effort", "medium", "--conversation", "c-1", "--prompt-interactive", text],
        ["-c", "shell_environment_policy.inherit=all", "resume", "--model", "gpt-x", "-c", 'model_reasoning_effort="xhigh"', "--cd", folder, "r-1", "--", text],
      ]);
    });
    await t.test("Codex's quoted effort override survives a custom PowerShell launcher", () => {
      const wrapper = path.join(folder, "custom-effort.ps1");
      fs.writeFileSync(wrapper, `& "$PSScriptRoot/${path.basename(sink)}" custom $args\n`);
      const alias = `Set-Alias codex ${quotePowerShell(wrapper)}`;
      assert.deepEqual(receive([
        `${alias}; ${launchPowerShellCommand("codex", folder, null, null, null, null, builderShell, "high")}`,
        `${alias}; ${launchResumePowerShellCommand("codex", folder, "r-1", null, builderShell, "gpt-x", "low")}`,
      ]), [
        ["custom", "-c", "shell_environment_policy.inherit=all", "-c", 'model_reasoning_effort="high"', "--cd", folder],
        ["custom", "-c", "shell_environment_policy.inherit=all", "resume", "--model", "gpt-x", "-c", 'model_reasoning_effort="low"', "--cd", folder, "r-1"],
      ]);
    });
    await t.test("local npm installation", () => {
      const bin = path.join(folder, "node_modules", ".bin");
      fs.mkdirSync(bin);
      const localShim = path.join(bin, "codex.ps1");
      fs.writeFileSync(localShim, '& node "$PSScriptRoot/../@openai/codex/codex.cjs" $args\n');
      const id = 'a "quoted id"';
      assert.deepEqual(receive([`Set-Alias codex ${quotePowerShell(localShim)}; ${launchResumePowerShellCommand("codex", folder, id, null, builderShell)}`]),
        [["-c", "shell_environment_policy.inherit=all", "resume", "--cd", folder, id]]);
    });
    await t.test("a custom PowerShell launcher beside an npm installation is honored", () => {
      // Shaped like the shims of pnpm or a hand-written wrapper: a script
      // outside npm's layout that forwards its arguments to a native process.
      // Not covered: on that hop Windows PowerShell 5.1 still splits an
      // argument whose only whitespace sits between quotes, such as a TOML
      // list holding a path with spaces.
      const wrapper = path.join(folder, "custom.ps1");
      fs.writeFileSync(wrapper, `& "$PSScriptRoot/${path.basename(sink)}" custom $args\n`);
      const text = cases.map(([, value]) => value).join("\n");
      const override = 'mcp_servers.example.command="python3"';
      const id = "C:\\Mis proyectos\\";
      fs.writeFileSync(prompt, text);
      const alias = `Set-Alias codex ${quotePowerShell(wrapper)}`;
      assert.deepEqual(receive([
        `${alias}; ${launchPowerShellCommand("codex", folder, prompt, { codexConfigArgs: [override] }, null, null, builderShell)}`,
        `${alias}; ${launchResumePowerShellCommand("codex", folder, id, null, builderShell)}`,
      ]), [
        ["custom", "-c", "shell_environment_policy.inherit=all", "-c", override, "--cd", folder, "--", text],
        ["custom", "-c", "shell_environment_policy.inherit=all", "resume", "--cd", folder, id],
      ]);
    });
    await t.test("Constrained Language mode, which cannot create .NET objects, still launches the agent", () => {
      const file = path.join(folder, "restricted.md");
      const value = 'lee "dos palabras" del año';
      fs.writeFileSync(file, value, "utf8");
      const restrict = "$ExecutionContext.SessionState.LanguageMode = 'ConstrainedLanguage'";
      assert.deepEqual(receive([`${restrict}; ${launchPowerShellCommand("gemini", folder, file, null, null, null, builderShell)}`]),
        [["--prompt-interactive", value]]);
    });
    await t.test("standalone batch wrapper with an ordinary multiword argument", { skip: !windows }, () => {
      const wrapper = path.join(folder, "forward.cmd");
      fs.writeFileSync(wrapper, '@"%~dp0receiver.exe" %*\r\n');
      const id = "un año más";
      assert.deepEqual(receive([`Set-Alias agy ${quotePowerShell(wrapper)}; ${launchResumePowerShellCommand("gemini", folder, id, null, builderShell)}`]),
        [["--conversation", id]]);
    });
  });
}

test("quotePowerShell doubles each single quote recognized by the PowerShell lexer", () => {
  for (const mark of ["'", "‘", "’", "‚", "‛"]) {
    assert.equal(quotePowerShell(`a${mark}b`), `'a${mark}${mark}b'`);
  }
});
