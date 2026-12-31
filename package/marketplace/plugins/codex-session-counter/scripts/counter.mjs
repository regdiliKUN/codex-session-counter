#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { diagnostics, schedules, rememberSchedules, recordHealth, failureHint, handoffHint, validId } from './handoff.mjs';
import { scopeActive } from './provider.mjs';

const DEFAULTS = Object.freeze({ limit: 100, warn: 70, handoff: 80, autoContinue: false });
const EVENTS = new Set(['SessionStart', 'UserPromptSubmit', 'PreModelRequest', 'PostModelRequest', 'PreToolUse', 'Stop']);
const CONTEXT_EVENTS = new Set(['SessionStart', 'UserPromptSubmit', 'PreToolUse']);
const SOURCES = new Set(['startup', 'resume', 'clear', 'compact', 'fork']);
const COVERAGE = '仅统计插件启用后观察到的本地 hooks；包含请求重试，按父聊天聚合子智能体请求；不是星驰后台余额，也不反推历史请求。';
const waitBuffer = new Int32Array(new SharedArrayBuffer(4));

function now() { return new Date().toISOString(); }
function digest(value) { return crypto.createHash('sha256').update(value).digest('hex'); }
function sessionKey(id) { return `${id.slice(0, 72).replaceAll(':', '_')}-${digest(id).slice(0, 16)}`; }
function dataRoot(options) {
  return path.resolve(options['data-dir'] || process.env.PLUGIN_DATA || path.join(os.homedir(), '.codex', 'session-counter-data'));
}
function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); }
  catch (error) { if (error.code === 'ENOENT') return fallback; throw error; }
}
function writeAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    fs.renameSync(temp, file);
  } finally {
    try { fs.unlinkSync(temp); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
}
function processExists(pid) {
  if (!Number.isInteger(pid) || pid < 1) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code === 'EPERM'; }
}
function withLock(lock, action) {
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  const owner = { pid: process.pid, nonce: crypto.randomUUID() };
  const deadline = Date.now() + 5000;
  let held = false;
  while (!held) {
    try {
      fs.mkdirSync(lock);
      held = true;
      fs.writeFileSync(path.join(lock, 'owner.json'), JSON.stringify(owner), { mode: 0o600 });
    } catch (error) {
      if (held || error.code !== 'EEXIST') throw error;
      try {
        const age = Date.now() - fs.statSync(lock).mtimeMs;
        const old = age > 30000 ? readJson(path.join(lock, 'owner.json'), null) : null;
        if (age > 30000 && (!old || !processExists(old.pid))) {
          // Only an expired lock owned by a dead process is recoverable.
          const confirmed = readJson(path.join(lock, 'owner.json'), null);
          if ((confirmed?.nonce || null) === (old?.nonce || null)) fs.rmSync(lock, { recursive: true, force: true });
        }
      } catch (recoveryError) {
        if (recoveryError.code !== 'ENOENT') throw recoveryError;
      }
      if (Date.now() >= deadline) throw new Error('LockTimeout');
      Atomics.wait(waitBuffer, 0, 0, 8);
    }
  }
  try { return action(); }
  finally {
    try {
      const current = readJson(path.join(lock, 'owner.json'), null);
      if (current?.nonce === owner.nonce) fs.rmSync(lock, { recursive: true, force: true });
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
}
function settings(root) {
  const value = { ...DEFAULTS, ...readJson(path.join(root, 'settings.json'), {}) };
  validateSettings(value);
  return { limit: value.limit, warn: value.warn, handoff: value.handoff, autoContinue: value.autoContinue };
}
function validateSettings(value) {
  if (![value.limit, value.warn, value.handoff].every(n => Number.isSafeInteger(n) && n > 0) || !(value.warn < value.handoff && value.handoff < value.limit)) {
    throw new Error('阈值必须是正整数且满足 warn < handoff < limit');
  }
  if (typeof value.autoContinue !== 'boolean') throw new Error('InvalidAutoContinue');
}
function emptyCounters() {
  return { modelAttempts: 0, outcomes: { completed: 0, failed: 0, cancelled: 0, unknown: 0 }, userPrompts: 0, eventCounts: {} };
}
function newState(sessionId, event) {
  const time = now();
  return {
    schemaVersion: 1, sessionId, createdAt: time, updatedAt: time,
    coverage: 'local_hooks_only', coverageNote: COVERAGE,
    firstEvent: event, initialSource: null, lastEvent: null,
    ...emptyCounters(), agents: {}, promptTurnHashes: [],
    warnNotifiedAt: null, handoffNotifiedAt: null, stopContinuationSentAt: null, handoffFiles: null,
    handoffCompletedAt: null, handoffTargetSessionId: null,
    failureStreak: 0, failureHttpStatus: null, sourceResumedAt: null,
    panelPromptedAt: null,
  };
}
function stateFile(root, sessionId) { return path.join(root, 'sessions', `${sessionKey(sessionId)}.json`); }
function changeState(root, sessionId, firstEvent, action) {
  if (!validId(sessionId)) throw new Error('InvalidSessionId');
  const file = stateFile(root, sessionId);
  return withLock(`${file}.lock`, () => {
    const state = readJson(file, null) || newState(sessionId, firstEvent);
    if (state.schemaVersion !== 1 || state.sessionId !== sessionId) throw new Error('InvalidState');
    const result = action(state);
    state.updatedAt = now();
    writeAtomic(file, state);
    return result;
  });
}
function agentCounter(state, input) {
  const agentId = validId(input.agent_id) ? input.agent_id : null;
  const key = agentId ? `agent_${digest(agentId).slice(0, 24)}` : 'main';
  if (!Object.hasOwn(state.agents, key)) state.agents[key] = { agentId, ...emptyCounters() };
  return { counter: state.agents[key], key };
}
function bumpEvents(counters, event) { counters.eventCounts[event] = (counters.eventCounts[event] || 0) + 1; }
function recordEvent(state, input) {
  const event = input.hook_event_name;
  const { counter, key } = agentCounter(state, input);
  bumpEvents(state, event);
  bumpEvents(counter, event);
  state.lastEvent = event;
  recordHealth(state, input);
  if (event === 'SessionStart' && state.initialSource === null && SOURCES.has(input.source)) state.initialSource = input.source;
  if (event === 'PreModelRequest') { state.modelAttempts += 1; counter.modelAttempts += 1; }
  if (event === 'PostModelRequest') {
    const status = ['completed', 'failed', 'cancelled'].includes(input.status) ? input.status : 'unknown';
    state.outcomes[status] += 1;
    counter.outcomes[status] += 1;
  }
  if (event === 'UserPromptSubmit') {
    const turnHash = typeof input.turn_id === 'string' && input.turn_id.length ? digest(`${key}\0${input.turn_id}`) : null;
    if (!turnHash || !state.promptTurnHashes.includes(turnHash)) {
      state.userPrompts += 1;
      counter.userPrompts += 1;
      if (turnHash) state.promptTurnHashes.push(turnHash);
    }
  }
}
function summary(state, config) {
  return `会话计数：本地模型请求尝试 ${state.modelAttempts} / 参考上限 ${config.limit}；用户发言 ${state.userPrompts}；${config.warn} 次提醒，${config.handoff} 次准备交接。${COVERAGE}`;
}
function writeIfMissing(file, content) {
  try { fs.writeFileSync(file, content, { encoding: 'utf8', flag: 'wx', mode: 0o600 }); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
}
function ensureHandoff(root, state, config) {
  const dir = path.join(root, 'handoffs', sessionKey(state.sessionId));
  fs.mkdirSync(dir, { recursive: true });
  const markdown = path.join(dir, 'handoff.md');
  const continuePrompt = path.join(dir, 'continue-prompt.txt');
  const continuationPolicy = config.autoContinue ? '本地已启用同任务自动接续：只把当前用户已授权且尚未完成的工作转交新聊天，不扩大任务或权限，不因此向其他聊天或第三方发送消息；任务完成即停止，不创建空聊天。' : '本地未启用自动接续偏好。仅在当前用户另有明确的新聊天/自动接续授权时创建接续聊天，已有授权继续有效；不能仅凭计数提醒推定授权。';
  writeIfMissing(markdown, `# 会话交接\n\n状态：待代理补全\n\n原聊天：${state.sessionId}\n生成时间：${now()}\n\n${summary(state, config)}\n\n## 自动接续范围\n\n${continuationPolicy}\n\n## 用户目标\n\n<!-- 请填写用户当前任务的具体目标。 -->\n\n## 约束与已有授权\n\n<!-- 请记录相关约束；不复制 API 密钥、认证头、账号令牌或其他秘密。 -->\n\n## 已完成事项与关键结论\n\n<!-- 请列出实际完成事项，区分验证结果与假设。 -->\n\n## 文件位置\n\n<!-- 请记录实际成果和必要源文件的绝对路径。 -->\n\n## 验证结果\n\n<!-- 请记录已运行的检查、结果和未覆盖部分。 -->\n\n## 剩余工作与下一步\n\n<!-- 请写明下一步可以直接执行的工作；如已完成，明确写“无剩余工作”。 -->\n\n## 运行中任务与定时任务\n\n<!-- 记录仍在运行的任务、原定时任务是否已迁移和下次触发验证结果。尚未核实请写明。新聊天不能假定可恢复旧子智能体。 -->\n`);
  writeIfMissing(continuePrompt, `请先读取 ${markdown}，接续其中记录的当前未完成任务。先核对目标、已有成果和相关文件，再执行下一步；不要重复已完成的验证。若交接仍是占位模板，请说明缺口，不要臆造进度。不读取或输出 API 密钥、认证头等秘密。${continuationPolicy} 此处记录的是本地模型请求次数，并非供应商后台余额。\n`);
  state.handoffFiles = { directory: dir, markdown, continuePrompt };
  rememberSchedules(state, schedules());
  return state.handoffFiles;
}
function handoffInstruction(root, state, config) {
  const files = ensureHandoff(root, state, config);
  const authorization = `执行交接前先运行本脚本 scope --session "${state.sessionId}"；仅 active:true 时继续，切回官方后忽略旧计数提醒并继续原任务。` + (config.autoContinue ? '已启用同任务自动接续：仅续做当前已授权未完工作，不扩大任务/权限，不因此向其他聊天或第三方发送消息，完成即停。' : '新建聊天须有用户授权；沿用已有授权，不要重复确认。没有授权先保存状态并说明下一步。');
  return `${summary(state, config)}\n已到提前交接阈值，请立即保存进度并转交，预留请求余量。${authorization} 交接文件：${files.markdown}。核对 handoffTargetSessionId，勿重复建聊。补全进度与待办。未完工作用 create_thread 创建接续聊天，传此文件和继续指令；任务已经完成则记录完成，不开空聊天。创建成功后把真实新聊天ID写回文件，并运行本脚本 record-handoff --data-dir "${root}" --session "${state.sessionId}" --target-session <真实新聊天ID> --json。queued的clientThreadId 不能当作真实新聊天 ID，等待创建成功再记录回执。回执后核对接续回复和原定时任务指向，未确认则告知用户。勿重复执行。脚本不建聊或改计划。`;
}
function subagentContext(root, state, config, input) {
  const { counter } = agentCounter(state, input);
  if (state.modelAttempts >= config.handoff && !counter.handoffNotifiedAt) {
    counter.handoffNotifiedAt = now();
    const files = ensureHandoff(root, state, config);
    return contextOutput(input.hook_event_name, `${summary(state, config)}\n父聊天已到提前交接阈值。你是子智能体：请立即向父代理回报当前成果、剩余工作与交接文件路径 ${files.markdown}；由父代理统一补全交接并创建接续聊天。不要自行创建新聊天。`, '会话计数：父聊天已到交接阈值，请向父代理回报进度。');
  }
  if (state.modelAttempts >= config.warn && state.modelAttempts < config.handoff && !counter.warnNotifiedAt) {
    counter.warnNotifiedAt = now();
    return contextOutput(input.hook_event_name, `${summary(state, config)}\n父聊天接近交接阈值，请及时向父代理回报阶段成果，不要自行创建接续聊天。`);
  }
  return {};
}
function contextOutput(event, context, warning) {
  const output = { hookSpecificOutput: { hookEventName: event, additionalContext: context } };
  if (warning) output.systemMessage = warning;
  return output;
}
function inspect(root) {
  return diagnostics(id => {
    try { return readJson(stateFile(root, id), null); }
    catch { return null; } // Incomplete target data cannot invalidate the source receipt.
  });
}
function recoveryNotice(root, state, event, config) {
  const pending = state.pendingFailure;
  const failure = pending && failureHint(pending.count, pending.code);
  let transfer = '';
  // Do not wake another agent or overwrite an earlier receipt. A new turn
  // and a stale schedule are separate signals, each delivered at most once.
  if (validId(state.handoffTargetSessionId)) {
    const info = inspect(root)(state);
    const schedule = ['source', 'unverified'].includes(info.schedule);
    if ((info.sourceResumed && !state.resumeNotifiedAt) || (schedule && !state.scheduleNotifiedAt)) {
      if (info.sourceResumed) state.resumeNotifiedAt = now();
      if (schedule) state.scheduleNotifiedAt = now();
      transfer = '旧会话已登记交接。' + handoffHint(info);
    }
  }
  if (!transfer && !failure) return null;
  if (failure) {
    state.pendingFailure = null;
    state.failureNotified = state.failureStreak >= 3;
  }
  const warning = transfer + (failure ? (state.failureStreak >= 3 ? '' : '此前') + failure : '');
  const action = transfer ? '接续 ID ' + state.handoffTargetSessionId +
    '。核对该会话、后续回执和原定时任务指向。请勿重复建聊、重复执行或自行改动计划。若已归档、未接手或仍唤醒旧会话，明确告知用户并保存未完进度。' :
    '请核实请求是否恢复，避免重复重试。';
  return contextOutput(event, summary(state, config) + '\n' + warning + action, '会话计数提醒。' + warning);
}
function handleHook(root, input) {
  const event = input.hook_event_name;
  if (!EVENTS.has(event)) return {};
  if (!scopeActive(input)) return {};
  const config = settings(root);
  return changeState(root, input.session_id, event, state => {
    recordEvent(state, input);
    if (event === 'PreModelRequest' || event === 'PostModelRequest') return {};
    if (CONTEXT_EVENTS.has(event)) {
      // Codex supplies agent_id for subagent hooks while session_id remains the
      // parent's. A child must not consume the parent's one-time handoff signal.
      if (validId(input.agent_id)) return state.handoffCompletedAt ? {} : subagentContext(root, state, config, input);
      if (state.modelAttempts >= config.handoff && !state.handoffNotifiedAt && !state.handoffCompletedAt) {
        state.handoffNotifiedAt = now();
        return contextOutput(event, handoffInstruction(root, state, config), '会话计数：已到提前交接阈值，请保存进度并接续剩余任务。');
      }
      if (!state.handoffCompletedAt && state.modelAttempts >= config.warn && state.modelAttempts < config.handoff && !state.warnNotifiedAt) {
        state.warnNotifiedAt = now();
        return contextOutput(event, `${summary(state, config)}\n已进入提醒区间，请在本阶段整理成果；达到交接阈值时优先保存与接续未完成任务。`, '会话计数：接近参考上限，已预留交接余量。');
      }
      const recovery = recoveryNotice(root, state, event, config);
      if (recovery) return recovery;
      if (event === 'SessionStart' || event === 'UserPromptSubmit') return contextOutput(event, summary(state, config));
      return {};
    }
    if (event === 'Stop' && !validId(input.agent_id) && state.modelAttempts >= config.handoff && !state.handoffCompletedAt && !state.stopContinuationSentAt && input.stop_hook_active !== true) {
      state.stopContinuationSentAt = now();
      state.handoffNotifiedAt = state.stopContinuationSentAt;
      return { decision: 'block', reason: `${handoffInstruction(root, state, config)}\n这是本聊天仅一次的 Stop 交接提醒；请处理后结束，不要循环续跑。` };
    }
    return {};
  });
}
function status(root, sessionId) {
  const config = settings(root);
  if (sessionId) {
    if (!validId(sessionId)) throw new Error('InvalidSessionId');
    const state = readJson(stateFile(root, sessionId), null);
    if (state) state.handoff = inspect(root)(state);
    return { settings: config, coverageNote: COVERAGE, state };
  }
  let files;
  try { files = fs.readdirSync(path.join(root, 'sessions')).filter(file => file.endsWith('.json')); }
  catch (error) { if (error.code === 'ENOENT') files = []; else throw error; }
  let unreadableSessionFiles = 0;
  const sessions = files.flatMap(file => {
    try {
      const value = readJson(path.join(root, 'sessions', file), null);
      if (value === null) return [];
      if (value.schemaVersion !== 1 || !validId(value.sessionId) || typeof value.updatedAt !== 'string' || !Number.isFinite(Date.parse(value.updatedAt))) {
        unreadableSessionFiles += 1;
        return [];
      }
      return [value];
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      unreadableSessionFiles += 1;
      return [];
    }
  }).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const index = new Map(sessions.map(s => [s.sessionId, s]));
  const describe = diagnostics(id => index.get(id));
  for (const state of sessions) state.handoff = describe(state);
  return { settings: config, coverageNote: COVERAGE, sessions, unreadableSessionFiles };
}
function parseArgs(argv) {
  const commands = new Set(['hook', 'status', 'scope', 'configure', 'prepare-handoff', 'record-handoff']);
  let command = null;
  const options = {};
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (commands.has(arg) && command === null) { command = arg; continue; }
    if (arg === '--json') { options.json = true; continue; }
    if (['--data-dir', '--session', '--target-session', '--limit', '--warn', '--handoff', '--auto-continue'].includes(arg)) {
      const value = argv[++index];
      if (!value || value.startsWith('--')) throw new Error('MissingOptionValue');
      options[arg.slice(2)] = value;
      continue;
    }
    throw new Error('UnknownArgument');
  }
  return { command: command || 'hook', options };
}
function printJson(value) { process.stdout.write(`${JSON.stringify(value)}\n`); }
function main() {
  let command = process.argv[2] || 'hook';
  try {
    const parsed = parseArgs(process.argv.slice(2));
    command = parsed.command;
    const options = parsed.options;
    const root = dataRoot(options);
    if (command === 'scope') {
      printJson({ active: scopeActive({ session_id: options.session }, true) });
      return;
    }
    if (command === 'hook') {
      const raw = fs.readFileSync(0, 'utf8');
      const input = raw.trim() ? JSON.parse(raw) : {};
      printJson(handleHook(root, input));
      return;
    }
    if (command === 'configure') {
      const result = withLock(path.join(root, '.settings.lock'), () => {
        const updated = settings(root);
        for (const key of ['limit', 'warn', 'handoff']) if (options[key] !== undefined) updated[key] = Number(options[key]);
        if (options['auto-continue'] !== undefined) {
          if (!['true', 'false'].includes(options['auto-continue'])) throw new Error('InvalidAutoContinue');
          updated.autoContinue = options['auto-continue'] === 'true';
        }
        validateSettings(updated);
        writeAtomic(path.join(root, 'settings.json'), updated);
        return { settings: updated, coverageNote: COVERAGE };
      });
      if (options.json) printJson(result);
      else process.stdout.write(`设置已保存：参考上限 ${result.settings.limit}，提醒 ${result.settings.warn}，交接 ${result.settings.handoff}，同任务自动接续 ${result.settings.autoContinue ? '开启' : '关闭'}。\n${COVERAGE}\n`);
      return;
    }
    const sessionId = options.session || process.env.CODEX_THREAD_ID;
    if (command === 'record-handoff') {
      if (!sessionId) throw new Error('SessionRequired');
      const targetSessionId = options['target-session'];
      if (!validId(targetSessionId) || targetSessionId === sessionId) throw new Error('InvalidHandoffTarget');
      const result = changeState(root, sessionId, 'manual', state => {
        if (!state.handoffFiles) throw new Error('HandoffNotPrepared');
        if (state.handoffTargetSessionId && state.handoffTargetSessionId !== targetSessionId) throw new Error('HandoffAlreadyRecorded');
        if (!state.handoffCompletedAt) {
          state.handoffCompletedAt = now();
          state.handoffTurnHash = state.mainTurnHash || null;
          rememberSchedules(state, schedules());
        }
        state.handoffTargetSessionId = targetSessionId;
        return { sessionId, targetSessionId, completedAt: state.handoffCompletedAt, ...state.handoffFiles, handoff: inspect(root)(state) };
      });
      if (options.json) printJson(result);
      else process.stdout.write(`已记录交接：${sessionId} → ${targetSessionId}。${handoffHint(result.handoff)}请结束旧聊天中的已转交工作。\n`);
      return;
    }
    if (command === 'prepare-handoff') {
      if (!sessionId) throw new Error('SessionRequired');
      const config = settings(root);
      const result = changeState(root, sessionId, 'manual', state => ({ sessionId, ...ensureHandoff(root, state, config), coverageNote: COVERAGE }));
      if (options.json) printJson(result);
      else process.stdout.write(`交接文件：${result.markdown}\n继续指令：${result.continuePrompt}\n请补全进度；现有文件不会覆盖。\n`);
      return;
    }
    const result = status(root, sessionId);
    if (options.json) printJson(result);
    else if (Object.hasOwn(result, 'state')) process.stdout.write(result.state ? `${summary(result.state, result.settings)}\n聊天：${result.state.sessionId}\n${handoffHint(result.state.handoff)}${failureHint(result.state.failureStreak, result.state.failureHttpStatus)}\n` : `尚无此聊天的本地计数。${COVERAGE}\n`);
    else {
      process.stdout.write(`${COVERAGE}\n`);
      for (const state of result.sessions) process.stdout.write(`${state.sessionId}：模型请求 ${state.modelAttempts}，用户发言 ${state.userPrompts}\n`);
      if (!result.sessions.length) process.stdout.write('尚无计数记录。\n');
    }
  } catch (error) {
    if (command === 'hook') {
      process.stderr.write('会话计数插件：本次记录失败，原任务可继续。\n');
      printJson({});
      process.exitCode = 0;
    } else {
      const safe = new Set(['阈值必须是正整数且满足 warn < handoff < limit', 'InvalidSessionId', 'SessionRequired', 'MissingOptionValue', 'UnknownArgument', 'LockTimeout', 'InvalidAutoContinue', 'InvalidHandoffTarget', 'HandoffNotPrepared', 'HandoffAlreadyRecorded']);
      process.stderr.write(`会话计数插件：${safe.has(error.message) ? error.message : '本地操作失败，请检查数据目录与文件权限'}。\n`);
      process.exitCode = 1;
    }
  }
}
main();
