import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';

const script = fileURLToPath(new URL('../scripts/counter.mjs', import.meta.url));
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-session-counter-'));
  fs.mkdirSync(path.join(dir, 'codex-home'));
  fs.writeFileSync(path.join(dir, 'codex-home', 'config.toml'), 'model_provider="custom"\n[model_providers.custom]\nbase_url="https://api.xingchiapi.com"\n');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function run(dir, command, input, options = []) {
  const result = spawnSync(process.execPath, [script, command, '--data-dir', dir, ...options], { input: input ? JSON.stringify(input) : undefined, encoding: 'utf8', env: { ...process.env, CODEX_THREAD_ID: '', CODEX_HOME: path.join(dir, 'codex-home') } });
  assert.equal(result.status, 0, result.stderr || result.error?.message);
  return result.stdout.trim() ? JSON.parse(result.stdout) : null;
}
function hook(dir, session, event, extra = {}) { return run(dir, 'hook', { session_id: session, hook_event_name: event, ...extra }); }
function state(dir, session) { return run(dir, 'status', null, ['--session', session, '--json']).state; }
function attempt(dir, session, count, extra = {}) { for (let i = 0; i < count; i += 1) hook(dir, session, 'PreModelRequest', extra); }
function concurrentHook(dir, input) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script, 'hook', '--data-dir', dir], { env: { ...process.env, CODEX_THREAD_ID: '', CODEX_HOME: path.join(dir, 'codex-home') } });
    let stdout = '', stderr = '';
    child.stdout.on('data', data => { stdout += data; });
    child.stderr.on('data', data => { stderr += data; });
    child.once('error', reject);
    child.once('close', code => {
      if (code !== 0 || stderr) reject(new Error(`Hook failed (${code}): ${stderr}`));
      else { try { resolve(JSON.parse(stdout)); } catch (error) { reject(error); } }
    });
    child.stdin.end(JSON.stringify(input));
  });
}
function allText(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).map(entry => entry.isDirectory() ? allText(path.join(dir, entry.name)) : fs.readFileSync(path.join(dir, entry.name), 'utf8')).join('\n');
}

test('session isolation, resume and compact preserve counts; fork starts a new session', t => {
  const dir = fixture(t);
  hook(dir, 'session-a', 'SessionStart', { source: 'startup' });
  attempt(dir, 'session-a', 3);
  hook(dir, 'session-a', 'SessionStart', { source: 'resume' });
  hook(dir, 'session-a', 'SessionStart', { source: 'compact' });
  hook(dir, 'session-b', 'SessionStart', { source: 'fork' });
  assert.equal(state(dir, 'session-a').modelAttempts, 3);
  assert.equal(state(dir, 'session-b').modelAttempts, 0);
  assert.equal(state(dir, 'session-a').eventCounts.SessionStart, 3);
});

test('PostModelRequest records outcomes without increasing attempts; prompts dedupe by turn', t => {
  const dir = fixture(t);
  attempt(dir, 'outcomes', 4);
  for (const status of ['completed', 'failed', 'cancelled', 'other']) hook(dir, 'outcomes', 'PostModelRequest', { status, error: 'secret-error' });
  hook(dir, 'outcomes', 'UserPromptSubmit', { turn_id: 'same-turn', prompt: 'secret-prompt' });
  hook(dir, 'outcomes', 'UserPromptSubmit', { turn_id: 'same-turn' });
  hook(dir, 'outcomes', 'UserPromptSubmit');
  const value = state(dir, 'outcomes');
  assert.equal(value.modelAttempts, 4);
  assert.deepEqual(value.outcomes, { completed: 1, failed: 1, cancelled: 1, unknown: 1 });
  assert.equal(value.userPrompts, 2);
  assert.equal(value.eventCounts.UserPromptSubmit, 3);
});

test('parent session aggregates agent requests and keeps per-agent counters', t => {
  const dir = fixture(t);
  attempt(dir, 'parent', 1);
  attempt(dir, 'parent', 2, { agent_id: 'agent-child' });
  const value = state(dir, 'parent');
  assert.equal(value.modelAttempts, 3);
  assert.equal(value.agents.main.modelAttempts, 1);
  const child = Object.values(value.agents).find(agent => agent.agentId === 'agent-child');
  assert.equal(child.modelAttempts, 2);
});

test('concurrent processes do not lose increments or corrupt state', async t => {
  const dir = fixture(t);
  await Promise.all(Array.from({ length: 28 }, (_, index) => concurrentHook(dir, { session_id: 'parallel', hook_event_name: 'PreModelRequest', turn_id: `turn-${index}`, agent_id: index % 2 ? 'agent-1' : 'agent-2' })));
  const value = state(dir, 'parallel');
  assert.equal(value.modelAttempts, 28);
  assert.equal(value.eventCounts.PreModelRequest, 28);
  assert.equal(Object.values(value.agents).reduce((sum, agent) => sum + agent.modelAttempts, 0), 28);
  assert.equal(fs.readdirSync(path.join(dir, 'sessions')).filter(file => file.endsWith('.lock') || file.endsWith('.tmp')).length, 0);
});

test('model hooks stay diagnostic; warning and handoff context are delivered once with one Stop fallback', t => {
  const dir = fixture(t);
  run(dir, 'configure', null, ['--limit', '10', '--warn', '3', '--handoff', '4', '--json']);
  attempt(dir, 'threshold', 2);
  assert.deepEqual(hook(dir, 'threshold', 'PreModelRequest'), {});
  const warning = hook(dir, 'threshold', 'PreToolUse');
  assert.ok(warning.systemMessage);
  assert.match(warning.hookSpecificOutput.additionalContext, /本地模型请求尝试 3/);
  assert.deepEqual(hook(dir, 'threshold', 'PreToolUse'), {});
  assert.deepEqual(hook(dir, 'threshold', 'PreModelRequest'), {});
  const handoff = hook(dir, 'threshold', 'PreToolUse');
  assert.match(handoff.hookSpecificOutput.additionalContext, /create_thread/);
  const value = state(dir, 'threshold');
  assert.ok(fs.existsSync(value.handoffFiles.markdown));
  assert.ok(fs.existsSync(value.handoffFiles.continuePrompt));
  assert.deepEqual(hook(dir, 'threshold', 'PreToolUse'), {});
  assert.equal(hook(dir, 'threshold', 'Stop').decision, 'block');
  assert.deepEqual(hook(dir, 'threshold', 'Stop'), {});
});

test('Stop gives one handoff continuation and respects stop_hook_active', t => {
  const dir = fixture(t);
  run(dir, 'configure', null, ['--limit', '10', '--warn', '2', '--handoff', '3', '--json']);
  attempt(dir, 'stop', 3);
  assert.deepEqual(hook(dir, 'stop', 'Stop', { stop_hook_active: true }), {});
  const first = hook(dir, 'stop', 'Stop', { stop_hook_active: false });
  assert.equal(first.decision, 'block');
  assert.match(first.reason, /任务已经完成/);
  assert.deepEqual(hook(dir, 'stop', 'Stop', { stop_hook_active: true }), {});
  assert.deepEqual(hook(dir, 'stop', 'Stop', { stop_hook_active: false }), {});
});

test('subagent threshold report does not consume the parent handoff reminder', t => {
  const dir = fixture(t);
  run(dir, 'configure', null, ['--limit', '10', '--warn', '2', '--handoff', '3', '--json']);
  attempt(dir, 'shared-parent', 3, { agent_id: 'child-report' });
  const child = hook(dir, 'shared-parent', 'PreToolUse', { agent_id: 'child-report' });
  assert.match(child.hookSpecificOutput.additionalContext, /不要自行创建新聊天/);
  assert.equal(state(dir, 'shared-parent').handoffNotifiedAt, null);
  assert.deepEqual(hook(dir, 'shared-parent', 'PreToolUse', { agent_id: 'child-report' }), {});
  assert.deepEqual(hook(dir, 'shared-parent', 'Stop', { agent_id: 'child-report' }), {});
  assert.equal(state(dir, 'shared-parent').stopContinuationSentAt, null);
  const parent = hook(dir, 'shared-parent', 'PreToolUse');
  assert.match(parent.hookSpecificOutput.additionalContext, /create_thread/);
  assert.ok(state(dir, 'shared-parent').handoffNotifiedAt);
});

test('recorded handoff is idempotent, stops fallback and rejects a different target', t => {
  const dir = fixture(t);
  run(dir, 'configure', null, ['--limit', '8', '--warn', '2', '--handoff', '3', '--json']);
  attempt(dir, 'handoff-source', 3);
  const notice = hook(dir, 'handoff-source', 'PreToolUse');
  assert.match(notice.hookSpecificOutput.additionalContext, /沿用已有授权，不要重复确认/);
  assert.match(notice.hookSpecificOutput.additionalContext, /record-handoff/);
  assert.match(notice.hookSpecificOutput.additionalContext, /clientThreadId 不能当作真实新聊天 ID/);
  const source = state(dir, 'handoff-source');
  fs.writeFileSync(source.handoffFiles.markdown, '# 当前进度\n剩余任务：继续导出用户授权的结果。\n');
  const first = run(dir, 'record-handoff', null, ['--session', 'handoff-source', '--target-session', 'new-target', '--json']);
  const repeated = run(dir, 'record-handoff', null, ['--session', 'handoff-source', '--target-session', 'new-target', '--json']);
  assert.equal(first.targetSessionId, 'new-target');
  assert.equal(repeated.completedAt, first.completedAt);
  assert.equal(state(dir, 'handoff-source').handoffTargetSessionId, 'new-target');
  assert.deepEqual(hook(dir, 'handoff-source', 'Stop'), {});
  assert.deepEqual(hook(dir, 'handoff-source', 'PreToolUse'), {});
  assert.equal(fs.readFileSync(source.handoffFiles.markdown, 'utf8'), '# 当前进度\n剩余任务：继续导出用户授权的结果。\n');
  const conflict = spawnSync(process.execPath, [script, 'record-handoff', '--data-dir', dir, '--session', 'handoff-source', '--target-session', 'another-target', '--json'], { encoding: 'utf8' });
  assert.equal(conflict.status, 1);
  assert.match(conflict.stderr, /HandoffAlreadyRecorded/);
  assert.equal(state(dir, 'handoff-source').handoffTargetSessionId, 'new-target');
});

test('handoff cannot be acknowledged before preparation or with the same source id', t => {
  const dir = fixture(t);
  for (const target of ['unprepared-target', 'unprepared']) {
    const result = spawnSync(process.execPath, [script, 'record-handoff', '--data-dir', dir, '--session', 'unprepared', '--target-session', target, '--json'], { encoding: 'utf8' });
    assert.equal(result.status, 1);
    assert.match(result.stderr, target === 'unprepared' ? /InvalidHandoffTarget/ : /HandoffNotPrepared/);
  }
  assert.equal(state(dir, 'unprepared'), null);
});

test('new chats never ask the model to open the panel, so no extra model requests are spent', t => {
  const dir = fixture(t);
  const outputs = [
    hook(dir, 'no-auto-panel', 'SessionStart', { source: 'startup' }),
    hook(dir, 'no-auto-panel', 'UserPromptSubmit', { turn_id: 'first-parent-turn' }),
    hook(dir, 'no-auto-panel', 'SessionStart', { source: 'resume' }),
    hook(dir, 'no-auto-panel', 'UserPromptSubmit', { turn_id: 'second-parent-turn' }),
  ];
  for (const output of outputs) {
    assert.match(output.hookSpecificOutput.additionalContext, /会话计数/);
    assert.doesNotMatch(output.hookSpecificOutput.additionalContext, /counter.open|counter_open/);
  }
  assert.equal(state(dir, 'no-auto-panel').panelPromptedAt, null);
  assert.equal(state(dir, 'no-auto-panel').modelAttempts, 0);
});

test('handoff instruction carries no panel prompt at the low isolated threshold', t => {
  const dir = fixture(t);
  run(dir, 'configure', null, ['--limit', '8', '--warn', '2', '--handoff', '3', '--json']);
  attempt(dir, 'handoff-priority', 3);
  const first = hook(dir, 'handoff-priority', 'UserPromptSubmit');
  assert.match(first.hookSpecificOutput.additionalContext, /create_thread/);
  assert.doesNotMatch(first.hookSpecificOutput.additionalContext, /counter.open/);
  assert.equal(state(dir, 'handoff-priority').panelPromptedAt, null);
});

test('auto continuation is opt-in, preserves thresholds and passes only current-task scope into handoff files', t => {
  const dir = fixture(t);
  const original = run(dir, 'status', null, ['--json']).settings;
  assert.deepEqual(original, { limit: 100, warn: 70, handoff: 80, autoContinue: false });
  run(dir, 'configure', null, ['--limit', '8', '--warn', '2', '--handoff', '3', '--json']);
  attempt(dir, 'manual-only', 3);
  const manual = hook(dir, 'manual-only', 'PreToolUse').hookSpecificOutput.additionalContext;
  assert.match(manual, /新建聊天须有用户授权/);
  assert.doesNotMatch(manual, /已启用同任务自动接续/);
  const enabled = run(dir, 'configure', null, ['--auto-continue', 'true', '--json']).settings;
  assert.deepEqual(enabled, { limit: 8, warn: 2, handoff: 3, autoContinue: true });
  attempt(dir, 'automatic-current-task', 3);
  const automatic = hook(dir, 'automatic-current-task', 'PreToolUse').hookSpecificOutput.additionalContext;
  assert.match(automatic, /已启用同任务自动接续/);
  assert.match(automatic, /不扩大任务\/权限/);
  const handoff = state(dir, 'automatic-current-task').handoffFiles;
  for (const file of [handoff.markdown, handoff.continuePrompt]) {
    const text = fs.readFileSync(file, 'utf8');
    assert.match(text, /只把当前用户已授权且尚未完成的工作转交新聊天/);
    assert.match(text, /任务完成即停止，不创建空聊天/);
    assert.match(text, /不因此向其他聊天或第三方发送消息/);
  }
  const disabled = run(dir, 'configure', null, ['--auto-continue', 'false', '--json']).settings;
  assert.deepEqual(disabled, { limit: 8, warn: 2, handoff: 3, autoContinue: false });
  attempt(dir, 'disabled-again', 3);
  const off = hook(dir, 'disabled-again', 'PreToolUse').hookSpecificOutput.additionalContext;
  assert.doesNotMatch(off, /已启用同任务自动接续/);
  assert.match(off, /新建聊天须有用户授权/);
  const invalid = spawnSync(process.execPath, [script, 'configure', '--data-dir', dir, '--auto-continue', 'yes', '--json'], { encoding: 'utf8' });
  assert.equal(invalid.status, 1);
  assert.deepEqual(run(dir, 'status', null, ['--json']).settings, disabled);
});

test('handoff preparation preserves files already edited by the agent', t => {
  const dir = fixture(t);
  const first = run(dir, 'prepare-handoff', null, ['--session', 'keep-progress', '--json']);
  fs.writeFileSync(first.markdown, '# 已有进度\n关键成果：不要覆盖。\n');
  fs.writeFileSync(first.continuePrompt, '已有继续指令\n');
  const second = run(dir, 'prepare-handoff', null, ['--session', 'keep-progress', '--json']);
  assert.equal(first.markdown, second.markdown);
  assert.equal(fs.readFileSync(second.markdown, 'utf8'), '# 已有进度\n关键成果：不要覆盖。\n');
  assert.equal(fs.readFileSync(second.continuePrompt, 'utf8'), '已有继续指令\n');
});

test('sensitive input is not persisted and malformed session input fails open', t => {
  const dir = fixture(t);
  const secret = 'sk-NEVER-WRITE-THIS-TEST-CREDENTIAL';
  hook(dir, 'privacy', 'UserPromptSubmit', { turn_id: 'turn-private', prompt: secret, tool_input: { auth: secret }, error: secret });
  hook(dir, 'privacy', 'PostModelRequest', { status: 'failed', error: secret });
  run(dir, 'prepare-handoff', null, ['--session', 'privacy', '--json']);
  assert.ok(!allText(dir).includes(secret));
  assert.ok(!allText(dir).includes('turn-private'));
  const malformed = spawnSync(process.execPath, [script, 'hook', '--data-dir', dir], { input: JSON.stringify({ hook_event_name: 'SessionStart', source: 'startup' }), encoding: 'utf8', env: { ...process.env, CODEX_THREAD_ID: '', CODEX_HOME: path.join(dir, 'codex-home') } });
  assert.equal(malformed.status, 0);
  assert.deepEqual(JSON.parse(malformed.stdout), {});
  assert.match(malformed.stderr, /原任务可继续/);
  assert.equal(fs.readdirSync(path.join(dir, 'sessions')).filter(file => file.endsWith('.json')).length, 1);
});

test('invalid settings are rejected without modifying existing settings', t => {
  const dir = fixture(t);
  run(dir, 'configure', null, ['--limit', '12', '--warn', '4', '--handoff', '8', '--json']);
  const invalid = spawnSync(process.execPath, [script, 'configure', '--data-dir', dir, '--limit', '8', '--warn', '8', '--handoff', '9', '--json'], { encoding: 'utf8' });
  assert.equal(invalid.status, 1);
  assert.deepEqual(run(dir, 'status', null, ['--json']).settings, { limit: 12, warn: 4, handoff: 8, autoContinue: false });
});

test('UTF-8 BOM settings preserve preferences and allow hook counting', t => {
  const dir = fixture(t);
  const settings = { limit: 12, warn: 4, handoff: 8, autoContinue: false };
  fs.writeFileSync(path.join(dir, 'settings.json'), '\uFEFF' + JSON.stringify(settings));
  hook(dir, 'bom-settings', 'UserPromptSubmit', { turn_id: 'first' });
  hook(dir, 'bom-settings', 'PreModelRequest');
  const result = run(dir, 'status', null, ['--session', 'bom-settings', '--json']);
  assert.deepEqual(result.settings, settings);
  assert.equal(result.state.userPrompts, 1);
  assert.equal(result.state.modelAttempts, 1);
});

function prepareTransfer(dir, from = 'old') {
  run(dir, 'configure', null, ['--limit', '6', '--warn', '1', '--handoff', '2', '--json']);
  attempt(dir, from, 2, { turn_id: 'original-turn' });
  hook(dir, from, 'PreToolUse', { turn_id: 'original-turn' });
}
function receipt(dir, from = 'old', to = 'next') {
  return run(dir, 'record-handoff', null, ['--session', from, '--target-session', to, '--json']);
}
function heartbeat(dir, name, target, status = 'ACTIVE') {
  const folder = path.join(dir, 'codex-home', 'automations', name);
  fs.mkdirSync(folder, { recursive: true });
  const file = path.join(folder, 'automation.toml');
  fs.writeFileSync(file, ['kind = "heartbeat"', 'prompt = "PRIVATE-PROMPT"', 'status = "' + status + '"',
    'target_thread_id = "' + target + '" # bound'].join('\n'));
  return file;
}

test('handoff distinguishes preparation, receipt, actual main-agent success and archive', t => {
  const dir = fixture(t);
  prepareTransfer(dir);
  assert.equal(state(dir, 'old').handoff.phase, 'prepared');
  assert.equal(receipt(dir).handoff.phase, 'recorded');
  hook(dir, 'next', 'SessionStart', { source: 'startup' });
  assert.equal(state(dir, 'old').handoff.phase, 'recorded');
  hook(dir, 'next', 'PreModelRequest');
  hook(dir, 'next', 'PostModelRequest', { status: 'failed' });
  hook(dir, 'next', 'PostModelRequest', { agent_id: 'worker', status: 'completed' });
  assert.equal(state(dir, 'old').handoff.phase, 'started');
  hook(dir, 'next', 'PostModelRequest', { status: 'completed' });
  const archive = path.join(dir, 'codex-home', 'archived_sessions');
  fs.mkdirSync(archive);
  fs.writeFileSync(path.join(archive, 'rollout-2026-12-01T00-00-00-next.jsonl'), 'PRIVATE-CHAT');
  const old = state(dir, 'old');
  assert.equal(old.handoff.phase, 'responded');
  assert.equal(old.handoff.targetArchived, true);
  const list = run(dir, 'status', null, ['--json']).sessions;
  assert.deepEqual(list.find(s => s.sessionId === 'old').handoff, old.handoff);
  assert.equal(list.find(s => s.sessionId === 'next').handoff.phase, 'none');
});

test('a resumed handoff warns once without creating a duplicate or blocking Stop', t => {
  const dir = fixture(t);
  prepareTransfer(dir);
  const files = receipt(dir);
  fs.writeFileSync(files.markdown, 'original progress');
  assert.deepEqual(hook(dir, 'old', 'PreToolUse', { turn_id: 'original-turn' }), {});
  assert.deepEqual(hook(dir, 'old', 'Stop'), {});
  assert.deepEqual(hook(dir, 'old', 'PreToolUse', { agent_id: 'child', turn_id: 'new' }), {});
  const alert = hook(dir, 'old', 'SessionStart', { source: 'resume' });
  assert.match(alert.hookSpecificOutput.additionalContext, /next/);
  assert.match(alert.systemMessage, /旧会话/);
  assert.doesNotMatch(alert.hookSpecificOutput.additionalContext, /create_thread/);
  assert.deepEqual(hook(dir, 'old', 'PreToolUse'), {});
  assert.deepEqual(hook(dir, 'old', 'Stop'), {});
  assert.equal(receipt(dir).completedAt, files.completedAt);
  const s = state(dir, 'old');
  assert.equal(s.handoff.sourceResumed, true);
  assert.equal(s.handoffTargetSessionId, 'next');
  assert.equal(fs.readFileSync(files.markdown, 'utf8'), 'original progress');
  assert.doesNotMatch(JSON.stringify(s), /original-turn/);
});

test('a new tool turn or prompt after a receipt is detected without a SessionStart', t => {
  const dir = fixture(t);
  for (const event of ['UserPromptSubmit', 'PreToolUse']) {
    prepareTransfer(dir, event);
    receipt(dir, event);
    hook(dir, event, 'PreModelRequest', { turn_id: 'different-turn' });
    assert.match(hook(dir, event, event, { turn_id: 'different-turn' }).systemMessage, /旧会话/);
    assert.deepEqual(hook(dir, event, 'PreToolUse', { turn_id: 'different-turn' }), {});
  }
});

test('heartbeat checks follow the original schedule and never edit its file', t => {
  const dir = fixture(t);
  const file = heartbeat(dir, 'private-job', 'old');
  heartbeat(dir, 'unrelated', 'next');
  const original = fs.readFileSync(file, 'utf8');
  prepareTransfer(dir);
  assert.equal(receipt(dir).handoff.schedule, 'source');
  assert.equal(fs.readFileSync(file, 'utf8'), original);
  assert.match(hook(dir, 'old', 'PreToolUse').systemMessage, /定时任务/);
  assert.deepEqual(hook(dir, 'old', 'PreToolUse'), {});
  heartbeat(dir, 'private-job', 'next', 'PAUSED');
  assert.equal(state(dir, 'old').handoff.schedule, 'unverified');
  heartbeat(dir, 'private-job', 'next');
  assert.equal(state(dir, 'old').handoff.schedule, 'target');
  assert.doesNotMatch(JSON.stringify(state(dir, 'old')), /private-job|PRIVATE-PROMPT/);
  const other = heartbeat(dir, 'not-a-job', 'old');
  fs.writeFileSync(other, 'prompt = """\nkind="heartbeat"\nstatus="ACTIVE"\ntarget_thread_id="old"\n"""\n');
  assert.equal(state(dir, 'old').handoff.schedule, 'target');
});

test('model-only retries after a receipt surface failures safely and reset on main success', t => {
  const dir = fixture(t);
  prepareTransfer(dir);
  receipt(dir);
  for (const code of [429, '413', 413]) {
    hook(dir, 'old', 'PreModelRequest');
    assert.deepEqual(hook(dir, 'old', 'PostModelRequest', { status: 'failed', http_status_code: code, error: 'PRIVATE-ERROR' }), {});
  }
  hook(dir, 'old', 'PostModelRequest', { agent_id: 'child', status: 'completed' });
  const s = state(dir, 'old');
  assert.equal(s.failureStreak, 3);
  assert.equal(s.failureHttpStatus, 413);
  assert.match(hook(dir, 'old', 'PreToolUse').systemMessage, /413/);
  assert.deepEqual(hook(dir, 'old', 'PreToolUse'), {});
  assert.deepEqual(hook(dir, 'old', 'Stop'), {});
  hook(dir, 'old', 'PostModelRequest', { status: 'completed' });
  assert.equal(state(dir, 'old').failureStreak, 0);
  assert.equal(state(dir, 'old').failureHttpStatus, null);
  assert.doesNotMatch(allText(dir), /PRIVATE-ERROR/);
});

test('failure hints do not infer status from untrusted text or steal a handoff', t => {
  const dir = fixture(t);
  for (let i = 0; i < 3; i++) hook(dir, 'source', 'PostModelRequest', { status: 'failed', error: '429 PRIVATE-RATE' });
  assert.equal(state(dir, 'source').failureHttpStatus, null);
  const hint = hook(dir, 'source', 'PreToolUse');
  assert.match(hint.systemMessage, /连续失败/);
  assert.doesNotMatch(hint.systemMessage, /429/);
  hook(dir, 'source', 'PostModelRequest', { status: 'failed', error: { status_code: 429, message: 'PRIVATE-RATE' } });
  assert.equal(state(dir, 'source').failureHttpStatus, 429);
  run(dir, 'configure', null, ['--limit', '6', '--warn', '1', '--handoff', '2', '--json']);
  attempt(dir, 'source', 2);
  assert.match(hook(dir, 'source', 'PreToolUse').hookSpecificOutput.additionalContext, /create_thread/);
  assert.doesNotMatch(allText(dir), /PRIVATE-RATE/);
});

test('older receipts survive a missing or unreadable target and a turn without ids', t => {
  const dir = fixture(t);
  prepareTransfer(dir);
  receipt(dir);
  const find = id => path.join(dir, 'sessions', fs.readdirSync(path.join(dir, 'sessions')).find(name => name.startsWith(id + '-')));
  const file = find('old');
  const legacy = JSON.parse(fs.readFileSync(file, 'utf8'));
  for (const field of ['failureStreak', 'failureHttpStatus', 'sourceResumedAt', 'handoffTurnHash', 'mainTurnHash']) delete legacy[field];
  fs.writeFileSync(file, JSON.stringify(legacy));
  hook(dir, 'next', 'PreModelRequest');
  fs.writeFileSync(find('next'), '{');
  const s = state(dir, 'old');
  assert.equal(s.handoff.phase, 'recorded');
  assert.equal(s.handoff.sourceResumed, null);
  assert.equal(fs.readFileSync(file, 'utf8'), JSON.stringify(legacy));
  hook(dir, 'old', 'Stop');
  hook(dir, 'old', 'PreModelRequest');
  assert.match(hook(dir, 'old', 'PreToolUse').systemMessage, /旧会话/);
  assert.equal(state(dir, 'old').handoff.sourceResumed, true);
  assert.equal(state(dir, 'old').handoffTargetSessionId, 'next');
  assert.equal(run(dir, 'status', null, ['--json']).unreadableSessionFiles, 1);
});

test('a delayed main success preserves one actionable hint after model-only failures', t => {
  const dir = fixture(t);
  for (let i = 0; i < 3; i++) hook(dir, 'delayed', 'PostModelRequest', { status: 'failed', http_status_code: 429 });
  hook(dir, 'delayed', 'PostModelRequest', { status: 'completed' });
  assert.equal(state(dir, 'delayed').failureStreak, 0);
  assert.match(hook(dir, 'delayed', 'PreToolUse').systemMessage, /此前.*429/);
  assert.deepEqual(hook(dir, 'delayed', 'PreToolUse'), {});
  assert.deepEqual(hook(dir, 'delayed', 'Stop'), {});
});

test('schedule IDs must match across migration, including multiple original jobs', t => {
  const dir = fixture(t);
  heartbeat(dir, 'one', 'old');
  heartbeat(dir, 'two', 'old');
  prepareTransfer(dir);
  heartbeat(dir, 'one', 'next');
  heartbeat(dir, 'two', 'never');
  assert.equal(receipt(dir).handoff.schedule, 'unverified');
  const file = heartbeat(dir, 'two', 'next');
  assert.equal(state(dir, 'old').handoff.schedule, 'target');
  fs.appendFileSync(file, '\nstatus = "ACTIVE"\n');
  assert.equal(state(dir, 'old').handoff.schedule, 'unverified');
  fs.unlinkSync(file);
  assert.equal(state(dir, 'old').handoff.schedule, 'unverified');
  assert.equal(receipt(dir).handoff.schedule, 'unverified');
});
