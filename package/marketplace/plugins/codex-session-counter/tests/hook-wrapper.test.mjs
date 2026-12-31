import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const pluginRoot = fileURLToPath(new URL('..', import.meta.url));
const manifest = JSON.parse(fs.readFileSync(path.join(pluginRoot, 'hooks', 'hooks.json'), 'utf8'));

for (const rootVariable of ['CLAUDE_PLUGIN_ROOT', 'PLUGIN_ROOT']) {
  test(`all command hooks record events with only ${rootVariable}`, t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'counter hook 路径 '));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const scripts = path.join(root, 'plugin', 'scripts');
    fs.mkdirSync(scripts, { recursive: true });
    for (const name of ['counter.mjs', 'provider.mjs', 'handoff.mjs']) fs.copyFileSync(path.join(pluginRoot, 'scripts', name), path.join(scripts, name));
    fs.writeFileSync(path.join(root, 'config.toml'), 'model_provider="custom"\n[model_providers.custom]\nbase_url="https://api.xingchiapi.com"\n');
    const env = { ...process.env, CODEX_HOME: root, USERPROFILE: root, HOME: root, CODEX_THREAD_ID: '' };
    delete env.PLUGIN_ROOT;
    delete env.CLAUDE_PLUGIN_ROOT;
    delete env.PLUGIN_DATA;
    env[rootVariable] = path.dirname(scripts);
    let serial = 0;
    for (const [event, groups] of Object.entries(manifest.hooks)) {
      for (const group of groups) for (const hook of group.hooks) {
        for (const field of process.platform === 'win32' ? ['command', 'commandWindows'] : ['command']) {
          const result = spawnSync(hook[field], {
            shell: true, env, encoding: 'utf8', windowsHide: true, timeout: 10000,
            input: JSON.stringify({ session_id: 'wrapper-session', hook_event_name: event, turn_id: `turn-${++serial}`, status: 'completed' }),
          });
          assert.equal(result.status, 0, `${event}/${field}: ${result.error?.message || result.stderr}`);
          assert.equal(result.stderr, '');
        }
      }
    }
    const data = path.join(root, '.codex', 'session-counter-data', 'sessions');
    const files = fs.readdirSync(data);
    assert.equal(files.length, 1);
    const state = JSON.parse(fs.readFileSync(path.join(data, files[0]), 'utf8'));
    const commandsPerHook = process.platform === 'win32' ? 2 : 1;
    assert.equal(state.userPrompts, commandsPerHook);
    assert.equal(state.modelAttempts, commandsPerHook);
    assert.equal(state.eventCounts.Stop, commandsPerHook);
  });
}
