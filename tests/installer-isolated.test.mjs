import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
if (process.platform !== 'win32') throw new Error('Installer isolation test requires Windows and an available Codex CLI.');
const testRoot = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cc-')));
const codexHome = path.join(testRoot, 'codex-home');
const programRoot = path.join(testRoot, 'program');
const overlayRoot = path.join(testRoot, 'overlay');
const counterDataDir = path.join(testRoot, "计数's data 路径");
const powershell = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
fs.mkdirSync(codexHome, { recursive: true });
const env = { ...process.env, CODEX_HOME: codexHome };
function run(name, script, extra = [], expectFailure = false) {
  const result = spawnSync(powershell, ['-NoLogo', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, ...extra], {
    env, encoding: 'utf8', windowsHide: true, timeout: 60000,
  });
  fs.writeFileSync(path.join(testRoot, `${name}.log`), `${result.stdout ?? ''}\n${result.stderr ?? ''}`);
  if (result.error || (expectFailure ? result.status === 0 : result.status !== 0)) {
    throw new Error(`${name} ${expectFailure ? 'unexpectedly succeeded' : 'failed'}: ${result.error ?? result.stderr ?? result.stdout}`);
  }
  return result.stdout;
}
function readJson(file) { return JSON.parse(fs.readFileSync(file, 'utf8')); }
function treeDigest(directory) {
  const hash = crypto.createHash('sha256');
  function walk(current, relative = '') {
    for (const entry of fs.readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const next = path.join(current, entry.name), nextRelative = path.join(relative, entry.name);
      if (entry.isDirectory()) walk(next, nextRelative);
      else { hash.update(nextRelative); hash.update(fs.readFileSync(next)); }
    }
  }
  walk(directory);
  return hash.digest('hex');
}
const extractedRoot = path.join(testRoot, '解压 path with spaces');
const extractScript = path.join(testRoot, 'extract.ps1');
fs.writeFileSync(extractScript, 'param([string]$Archive,[string]$Destination)\n$ErrorActionPreference="Stop"\nAdd-Type -AssemblyName System.IO.Compression.FileSystem\n[IO.Compression.ZipFile]::ExtractToDirectory($Archive,$Destination)\n');
run('extract-archive', extractScript, ['-Archive', path.join(repoRoot, 'dist', 'codex-session-counter-windows.zip'), '-Destination', extractedRoot]);
const bundle = path.join(extractedRoot, 'codex-session-counter');
const installer = path.join(bundle, '安装.ps1');
const installArgs = ['-InstallRoot', programRoot, '-OverlayRoot', overlayRoot, '-CounterDataDir', counterDataDir, '-NoStart', '-NoShortcuts'];
const preflight = JSON.parse(run('preflight', installer, [...installArgs, '-CheckOnly']));
const taskCli = preflight.Codex;
function cli(args) {
  const result = spawnSync(taskCli, args, { env, encoding: 'utf8', windowsHide: true, timeout: 30000 });
  assert.equal(result.status, 0, `${args.join(' ')}: ${result.error?.message || result.stderr}`);
  return JSON.parse(result.stdout);
}
const untouchedByCheck = !fs.existsSync(programRoot) && !fs.existsSync(overlayRoot);
run('install-first', installer, installArgs);
const firstReceipt = readJson(path.join(programRoot, 'install-receipt.json'));
const firstSettings = readJson(path.join(counterDataDir, 'settings.json'));
const initialSettingsCorrect = firstSettings.autoContinue === true && firstSettings.limit === 100 && firstSettings.warn === 70 && firstSettings.handoff === 80;
const preservedSettingsText = JSON.stringify({ limit: 100, warn: 65, handoff: 80, autoContinue: false }, null, 2);
fs.writeFileSync(path.join(counterDataDir, 'settings.json'), preservedSettingsText);
const boundMcp = readJson(path.join(firstReceipt.pluginInstalledPath, '.mcp.json'));
const firstHooks = readJson(path.join(firstReceipt.pluginInstalledPath, 'hooks', 'hooks.json'));
const boundHook = firstHooks.hooks.PreModelRequest[0].hooks[0].commandWindows;
const providerRuntime = readJson(path.join(overlayRoot, 'provider-runtime.json'));
const providerRuntimeBound = providerRuntime.nodePath === firstReceipt.runtimeNode && providerRuntime.counterPath === path.join(firstReceipt.pluginInstalledPath, 'scripts', 'counter.mjs') &&
  providerRuntime.counterDataDir === counterDataDir && providerRuntime.codexHome === codexHome && fs.existsSync(path.join(firstReceipt.pluginInstalledPath, 'scripts', 'provider.mjs'));
run('install-second', installer, installArgs);
const secondReceipt = readJson(path.join(programRoot, 'install-receipt.json'));
const installedDiagnostics = fs.existsSync(path.join(firstReceipt.pluginInstalledPath, 'scripts', 'handoff.mjs'));
const installedExe = ['CodexCounterOverlay.exe', 'CodexCounterWatcher.exe'].every(x => fs.existsSync(path.join(overlayRoot, x)));
const runtimePathBound = path.isAbsolute(boundMcp.mcpServers.session_counter.command) && path.isAbsolute(boundMcp.mcpServers.session_counter.args[0]);
const dataPathBound = boundMcp.mcpServers.session_counter.env.SESSION_COUNTER_DATA_DIR === counterDataDir && boundMcp.mcpServers.session_counter.env.CODEX_HOME === codexHome;
const hookNodeBound = boundHook.startsWith(`& '${firstReceipt.runtimeNode.replaceAll("'", "''")}' `);
const ownershipPreserved = firstReceipt.ownsPlugin && secondReceipt.ownsPlugin && firstReceipt.pluginId === secondReceipt.pluginId;
run('uninstall-first', path.join(programRoot, '卸载.ps1'), ['-InstallRoot', programRoot]);

// Simulate the previous portable install without changing its source or data.
const legacyMarket = path.join(testRoot, "legacy market's 路径");
fs.cpSync(path.join(bundle, 'marketplace'), legacyMarket, { recursive: true });
const legacyManifestPath = path.join(legacyMarket, '.agents', 'plugins', 'marketplace.json');
const legacyManifest = readJson(legacyManifestPath);
legacyManifest.name = 'counter-upgrade-fixture';
fs.writeFileSync(legacyManifestPath, JSON.stringify(legacyManifest));
const legacyPlugin = path.join(legacyMarket, 'plugins', 'codex-session-counter');
const legacyVersionPath = path.join(legacyPlugin, '.codex-plugin', 'plugin.json');
const legacyVersion = readJson(legacyVersionPath);
legacyVersion.version = '0.1.0';
fs.writeFileSync(legacyVersionPath, JSON.stringify(legacyVersion));
fs.rmSync(path.join(legacyPlugin, 'scripts', 'provider.mjs'));
fs.rmSync(path.join(legacyPlugin, 'scripts', 'handoff.mjs'));
const legacySourceBefore = treeDigest(legacyMarket);
const legacySelector = 'codex-session-counter@counter-upgrade-fixture';
const dedicatedSelector = 'codex-session-counter@codex-session-counter-local';
cli(['plugin', 'marketplace', 'add', legacyMarket, '--json']);
cli(['plugin', 'add', legacySelector, '--json']);
const migrationPlan = JSON.parse(run('migration-check', installer, [...installArgs, '-CheckOnly']));
const checkOnlyMigrationCorrect = migrationPlan.PluginAction === 'migrate-to-dedicated-local-marketplace' && migrationPlan.ExistingPlugin === legacySelector &&
  cli(['plugin', 'list', '--json']).installed.filter(x => x.name === 'codex-session-counter')[0].pluginId === legacySelector;

// Inject only the new-selector failure; rollback still uses the real local CLI.
const failingCli = path.join(testRoot, 'fail-new-selector.cmd');
fs.writeFileSync(failingCli, `@echo off\r\nif "%~1"=="plugin" if "%~2"=="add" if "%~3"=="${dedicatedSelector}" exit /b 37\r\n"${taskCli}" %*\r\nexit /b %ERRORLEVEL%\r\n`);
run('migration-failure', installer, [...installArgs, '-CodexPath', failingCli], true);
const afterFailure = cli(['plugin', 'list', '--json']).installed.filter(x => x.name === 'codex-session-counter');
const migrationRollbackCorrect = afterFailure.length === 1 && afterFailure[0].pluginId === legacySelector && treeDigest(legacyMarket) === legacySourceBefore &&
  fs.readFileSync(path.join(counterDataDir, 'settings.json'), 'utf8') === preservedSettingsText;
run('migration-success', installer, installArgs);
const migratedReceipt = readJson(path.join(programRoot, 'install-receipt.json'));
const migratedPlugins = cli(['plugin', 'list', '--json']).installed.filter(x => x.name === 'codex-session-counter');
const expectedVersion = readJson(path.join(bundle, 'marketplace', 'plugins', 'codex-session-counter', '.codex-plugin', 'plugin.json')).version;
const legacyMigrationCorrect = migratedPlugins.length === 1 && migratedPlugins[0].pluginId === dedicatedSelector && migratedPlugins[0].version === expectedVersion &&
  migratedReceipt.migratedFromPluginId === legacySelector && migratedReceipt.ownsPlugin && fs.existsSync(path.join(migratedReceipt.pluginInstalledPath, 'scripts', 'provider.mjs'));
const legacySourceUnchanged = treeDigest(legacyMarket) === legacySourceBefore;

// A later plugin add must preserve the source-bound runtime and custom paths.
const repeated = cli(['plugin', 'add', dedicatedSelector, '--json']);
const repeatedMcp = readJson(path.join(repeated.installedPath, '.mcp.json'));
const repeatedHooks = readJson(path.join(repeated.installedPath, 'hooks', 'hooks.json'));
const repeatedHook = repeatedHooks.hooks.PreModelRequest[0].hooks[0].commandWindows;
const repeatAddBindingsPreserved = repeatedMcp.mcpServers.session_counter.command === firstReceipt.runtimeNode &&
  repeatedMcp.mcpServers.session_counter.env.SESSION_COUNTER_DATA_DIR === counterDataDir && repeatedMcp.mcpServers.session_counter.env.CODEX_HOME === codexHome &&
  repeatedHook.startsWith(`& '${firstReceipt.runtimeNode.replaceAll("'", "''")}' `);
const configFile = path.join(codexHome, 'config.toml');
fs.writeFileSync(configFile, 'model_provider="installer_fixture"\n' + (fs.existsSync(configFile) ? fs.readFileSync(configFile, 'utf8') : '') + '\n[model_providers.installer_fixture]\nname="Installer offline fixture"\nwire_api="responses"\nbase_url="https://api.xingchiapi.com"\n');
const hookEnv = { ...env, CODEX_HOME: path.join(testRoot, 'wrong-app-home'), USERPROFILE: path.join(testRoot, 'profile'), HOME: path.join(testRoot, 'profile'),
  CODEX_THREAD_ID: '', CLAUDE_PLUGIN_ROOT: repeated.installedPath, PATH: path.join(process.env.SystemRoot, 'System32') };
delete hookEnv.PLUGIN_ROOT;
delete hookEnv.PLUGIN_DATA;
const hookResult = spawnSync(powershell, ['-NoProfile', '-NonInteractive', '-Command', repeatedHook], { env: hookEnv, windowsHide: true, encoding: 'utf8', timeout: 10000,
  input: JSON.stringify({ session_id: 'installer-integration', hook_event_name: 'PreModelRequest' }) });
assert.equal(hookResult.status, 0, hookResult.error?.message || hookResult.stderr);
const states = fs.readdirSync(path.join(counterDataDir, 'sessions')).filter(x => x.endsWith('.json')).map(x => readJson(path.join(counterDataDir, 'sessions', x)));
const customDataHookRecorded = states.length === 1 && states[0].modelAttempts === 1 && !fs.existsSync(path.join(testRoot, 'profile', '.codex', 'session-counter-data'));
const existingSettingsPreserved = fs.readFileSync(path.join(counterDataDir, 'settings.json'), 'utf8') === preservedSettingsText;
run('uninstall-final', path.join(programRoot, '卸载.ps1'));
const evidence = { testRoot, codexHome, counterDataDir, extractedRoot, installedFromActualZip: true, unicodeAndSpacePath: true, processEnvironmentScoped: true,
  noStart: true, noShortcuts: true, untouchedByCheck, installedExe, installedDiagnostics, runtimePathBound, dataPathBound, hookNodeBound, providerRuntimeBound, ownershipPreserved,
  initialSettingsCorrect, existingSettingsPreserved, checkOnlyMigrationCorrect, migrationRollbackCorrect, legacyMigrationCorrect, legacySourceUnchanged,
  repeatAddBindingsPreserved, customDataHookRecorded, uninstallCompleted: true };
fs.writeFileSync(path.join(repoRoot, 'dist', 'installer-validation.json'), JSON.stringify(evidence, null, 2));
console.log(JSON.stringify(evidence, null, 2));
for (const [name, value] of Object.entries(evidence)) if (typeof value === 'boolean') assert.equal(value, true, name);
