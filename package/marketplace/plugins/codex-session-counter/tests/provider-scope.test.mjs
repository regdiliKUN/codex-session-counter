import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../scripts/counter.mjs', import.meta.url));
const star = 'model_provider = "custom"\n[model_providers.custom]\nbase_url = "https://api.xingchiapi.com/v1"\n';
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'counter-scope-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const data = path.join(root, 'data');
  const config = path.join(root, 'config.toml');
  fs.writeFileSync(config, star);
  function run(command, input, args = []) {
    const result = spawnSync(process.execPath, [script, command, '--data-dir', data, ...args], {
      input: input ? JSON.stringify(input) : undefined, encoding: 'utf8', windowsHide: true,
      env: { ...process.env, CODEX_HOME: root, CODEX_THREAD_ID: '', PLUGIN_DATA: '' },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, '');
    return JSON.parse(result.stdout);
  }
  const hook = (event, extra = {}) => run('hook', { session_id: 'scope-session', hook_event_name: event, ...extra });
  return { root, data, config, run, hook };
}

test('official mode does not count, open panels, prepare handoffs or block Stop', t => {
  const f = fixture(t);
  f.run('configure', null, ['--warn', '1', '--handoff', '2', '--limit', '4', '--auto-continue', 'true', '--json']);
  f.hook('PreModelRequest'); f.hook('PreModelRequest');
  const before = f.run('status', null, ['--session', 'scope-session', '--json']).state;
  fs.writeFileSync(f.config, 'model_provider = "openai"\n[model_providers.custom]\nbase_url = "https://api.xingchiapi.com/v1"\n');
  for (const event of ['SessionStart', 'UserPromptSubmit', 'PreModelRequest', 'PostModelRequest', 'PreToolUse', 'Stop']) {
    assert.deepEqual(f.hook(event), {}, `official ${event} must be inert`);
  }
  assert.deepEqual(f.run('status', null, ['--session', 'scope-session', '--json']).state, before);
  assert.equal(fs.existsSync(path.join(f.data, 'handoffs')), false);
});

test('star mode resumes counting and handoff after an official interval', t => {
  const f = fixture(t);
  f.run('configure', null, ['--warn', '1', '--handoff', '2', '--limit', '4', '--json']);
  f.hook('PreModelRequest');
  fs.writeFileSync(f.config, 'model_provider = "openai"\n');
  assert.deepEqual(f.hook('PreModelRequest'), {});
  fs.writeFileSync(f.config, star);
  f.hook('PreModelRequest');
  assert.equal(f.run('status', null, ['--session', 'scope-session', '--json']).state.modelAttempts, 2);
  assert.match(f.hook('PreToolUse').hookSpecificOutput.additionalContext, /交接/);
});

test('provider host must match exactly; missing and unreadable configuration is inactive', t => {
  const f = fixture(t);
  for (const config of [
    '', 'model_provider = "deepseek"\n',
    star.replace('api.xingchiapi.com', 'api.xingchiapi.com.evil.test'),
    star.replace('https:', 'http:'), star.replace('api.xingchiapi.com', 'other.test'),
    star.replace('api.xingchiapi.com', 'user:secret@api.xingchiapi.com'),
    star.replace('model_provider = "custom"', 'model_provider = "openai"'),
  ]) {
    fs.writeFileSync(f.config, config);
    assert.deepEqual(f.hook('SessionStart'), {});
    assert.equal(fs.existsSync(path.join(f.data, 'sessions')), false);
  }
  fs.unlinkSync(f.config);
  assert.deepEqual(f.hook('PreModelRequest'), {});
  assert.equal(fs.existsSync(path.join(f.data, 'sessions')), false);
});

test('sub2api alias is recognized by endpoint and commented or unrelated tables cannot enable counting', t => {
  const f = fixture(t);
  fs.writeFileSync(f.config, star.replaceAll('custom', 'sub2api'));
  f.hook('PreModelRequest');
  assert.equal(f.run('status', null, ['--session', 'scope-session', '--json']).state.modelAttempts, 1);
  fs.writeFileSync(f.config, '# model_provider = "custom"\n[projects.example]\nmodel_provider = "custom"\n[model_providers.custom]\nbase_url = "https://api.xingchiapi.com"\n');
  assert.deepEqual(f.hook('UserPromptSubmit'), {});
  assert.equal(f.run('status', null, ['--session', 'scope-session', '--json']).state.userPrompts, 0);
});

test('official event or transcript metadata vetoes an active star configuration', t => {
  const f = fixture(t);
  assert.deepEqual(f.hook('PreModelRequest', { model_provider: 'openai' }), {});
  const transcript = path.join(f.root, 'rollout.jsonl');
  fs.writeFileSync(transcript, JSON.stringify({ type: 'session_meta', payload: { id: 'scope-session', model_provider: 'openai' } }) + '\n');
  assert.deepEqual(f.hook('SessionStart', { transcript_path: transcript }), {});
  assert.equal(fs.existsSync(path.join(f.data, 'sessions')), false);
  fs.writeFileSync(transcript, JSON.stringify({ type: 'session_meta', payload: { id: 'scope-session', model_provider: 'custom' } }) + '\n');
  f.hook('PreModelRequest', { transcript_path: transcript });
  assert.equal(f.run('status', null, ['--session', 'scope-session', '--json']).state.modelAttempts, 1);
  fs.writeFileSync(transcript, JSON.stringify({ type: 'session_meta', payload: { id: 'different-chat', model_provider: 'custom' } }) + '\n');
  assert.deepEqual(f.hook('PreModelRequest', { transcript_path: transcript }), {});
  assert.equal(f.run('status', null, ['--session', 'scope-session', '--json']).state.modelAttempts, 1);
});

test('scope command used by the native overlay rejects official or unknown chats', t => {
  const f = fixture(t), sessions = path.join(f.root, 'sessions', '2026', '12', '07');
  fs.mkdirSync(sessions, { recursive: true });
  const file = path.join(sessions, 'rollout-2026-12-07-scope-session.jsonl');
  assert.equal(f.run('scope').active, true);
  assert.equal(f.run('scope', null, ['--session', 'scope-session']).active, false);
  for (const [provider, expected] of [['openai', false], ['custom', true], ['deepseek', false]]) {
    fs.writeFileSync(file, JSON.stringify({ type: 'session_meta', payload: { id: 'scope-session', model_provider: provider } }) + '\n');
    assert.equal(f.run('scope', null, ['--session', 'scope-session']).active, expected);
  }
  fs.writeFileSync(f.config, 'model_provider="openai"\n');
  assert.equal(f.run('scope').active, false);
  assert.equal(fs.existsSync(f.data), false);
});

test('quoted provider tables, profile selection and multiline unrelated values are handled conservatively', t => {
  const f = fixture(t);
  for (const [text, expected] of [
    ['model_provider = \'custom\' # route\n[model_providers."custom"]\nbase_url = \'https://api.xingchiapi.com/v1\' # endpoint\n', true],
    [star + '[profiles.official]\nmodel_provider="openai"\n', true],
    ['profile="official"\n' + star + '[profiles.official]\nmodel_provider="openai"\n', false],
    ['profile="unknown"\n' + star + '[profiles.unknown]\nmodel_provider=["custom"]\n', false],
    ['notes="""\nmodel_provider="custom"\n[model_providers.custom]\nbase_url="https://api.xingchiapi.com"\n"""\n', false],
    ['notes="""\nignored\n"""\n' + star, true],
  ]) {
    fs.writeFileSync(f.config, text);
    assert.equal(f.run('scope').active, expected);
  }
});

test('star subagent metadata is accepted without admitting unrelated transcript ids', t => {
  const f = fixture(t), transcript = path.join(f.root, 'child.jsonl');
  fs.writeFileSync(transcript, JSON.stringify({ type: 'session_meta', payload: { id: 'child-agent', model_provider: 'custom' } }) + '\n');
  f.hook('PreModelRequest', { transcript_path: transcript, agent_id: 'child-agent' });
  const state = f.run('status', null, ['--session', 'scope-session', '--json']).state;
  assert.equal(state.modelAttempts, 1);
  assert.equal(Object.values(state.agents)[0].modelAttempts, 1);
});
