import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const pluginRoot = fileURLToPath(new URL('..', import.meta.url));
const installer = fileURLToPath(new URL('../../../../安装.ps1', import.meta.url));

test('installer-bound hooks record real events through PowerShell', { skip: process.platform !== 'win32' }, t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'counter installed 路径 '));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const plugin = path.join(root, 'plugin');
  const counterData = path.join(root, "计数's data 路径");
  const nodeDirectory = path.join(root, "Node's runtime 路径");
  fs.mkdirSync(nodeDirectory);
  const runtimeNode = path.join(nodeDirectory, 'node.exe');
  try { fs.linkSync(process.execPath, runtimeNode); }
  catch { fs.copyFileSync(process.execPath, runtimeNode); }
  const powershell = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  fs.mkdirSync(path.join(plugin, 'scripts'), { recursive: true });
  fs.mkdirSync(path.join(plugin, 'hooks'));
  for (const name of ['counter.mjs', 'provider.mjs', 'handoff.mjs']) fs.copyFileSync(path.join(pluginRoot, 'scripts', name), path.join(plugin, 'scripts', name));
  fs.copyFileSync(path.join(pluginRoot, 'hooks', 'hooks.json'), path.join(plugin, 'hooks', 'hooks.json'));
  fs.writeFileSync(path.join(root, 'config.toml'), 'model_provider="custom"\n[model_providers.custom]\nbase_url="https://api.xingchiapi.com"\n');
  const binder = path.join(root, 'bind.ps1');
  fs.writeFileSync(binder, `param([string]$Installer,[string]$Plugin,[string]$Node,[string]$DataDir)\n$ErrorActionPreference='Stop'\n$ast=[System.Management.Automation.Language.Parser]::ParseFile($Installer,[ref]$null,[ref]$null)\n$functions=$ast.FindAll({param($a) $a -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $a.Name -in @('Write-TaskJson','Set-TaskRuntime')},$false)\nforeach($function in $functions){. ([scriptblock]::Create($function.Extent.Text))}\nSet-TaskRuntime $Plugin $Node $DataDir\n`);
  const env = { ...process.env, CODEX_HOME: root, USERPROFILE: root, HOME: root, CODEX_THREAD_ID: '', CLAUDE_PLUGIN_ROOT: plugin,
    PATH: path.join(process.env.SystemRoot, 'System32') };
  delete env.PLUGIN_ROOT;
  delete env.PLUGIN_DATA;
  const bound = spawnSync(powershell, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', binder, '-Installer', installer, '-Plugin', plugin, '-Node', runtimeNode, '-DataDir', counterData], { env, windowsHide: true, encoding: 'utf8', timeout: 10000 });
  assert.equal(bound.status, 0, bound.stderr);
  const manifest = JSON.parse(fs.readFileSync(path.join(plugin, 'hooks', 'hooks.json'), 'utf8'));
  const mcp = JSON.parse(fs.readFileSync(path.join(plugin, '.mcp.json'), 'utf8'));
  assert.equal(mcp.mcpServers.session_counter.env.SESSION_COUNTER_DATA_DIR,
    path.join(fs.realpathSync.native(root), path.basename(counterData)));
  assert.equal(mcp.mcpServers.session_counter.env.CODEX_HOME, fs.realpathSync.native(root));
  const hookEnv = { ...env, CODEX_HOME: path.join(root, 'wrong-home-after-app-restart') };
  for (const [event, groups] of Object.entries(manifest.hooks)) {
    for (const group of groups) for (const hook of group.hooks) {
      const result = spawnSync(powershell, ['-NoProfile', '-NonInteractive', '-Command', hook.commandWindows], {
        env: hookEnv, encoding: 'utf8', windowsHide: true, timeout: 10000,
        input: JSON.stringify({ session_id: 'installed-powershell-session', hook_event_name: event, turn_id: 'turn-1', status: 'completed' }),
      });
      assert.equal(result.status, 0, `${event}: ${result.error?.message || result.stderr}`);
      assert.equal(result.stderr, '', `${event}: ${result.stderr}`);
    }
  }
  const data = path.join(counterData, 'sessions');
  assert.equal(fs.existsSync(path.join(root, '.codex', 'session-counter-data')), false);
  const files = fs.readdirSync(data);
  assert.equal(files.length, 1);
  const state = JSON.parse(fs.readFileSync(path.join(data, files[0]), 'utf8'));
  assert.equal(state.userPrompts, 1);
  assert.equal(state.modelAttempts, 1);
  assert.equal(state.outcomes.completed, 1);
  assert.equal(state.eventCounts.Stop, 1);
});
