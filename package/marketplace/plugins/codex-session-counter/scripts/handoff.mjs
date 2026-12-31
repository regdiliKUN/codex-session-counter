import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { codexHome } from './provider.mjs';

const key = value => createHash('sha256').update(value).digest('hex');
export const validId = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,255}$/.test(value);
const entries = dir => {
  try { return fs.readdirSync(dir, { withFileTypes: true }); }
  catch { return []; }
};

// Only inspect the three root-level scalar fields needed for matching. Discard
// prompts and comments. Unsupported or ambiguous TOML must not confirm a move.
function binding(file) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.size > 1024 * 1024) return null;
  const fields = new Map();
  let multiline = '';
  for (const line of fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/)) {
    if (multiline) {
      if (line.includes(multiline)) {
        if (!line.trimEnd().endsWith(multiline) || line.includes('\\' + multiline)) return null;
        multiline = '';
      }
      continue;
    }
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    if (trimmed.startsWith('[')) break;
    const start = /^[\w-]+\s*=\s*("""|''')/.exec(trimmed);
    if (start) {
      if (!trimmed.slice(start[0].length).includes(start[1])) multiline = start[1];
      continue;
    }
    if (!/^(kind|status|target_thread_id)\s*=/.test(trimmed)) continue;
    const scalar = /^(kind|status|target_thread_id)\s*=\s*(["'])([A-Za-z0-9_.:-]+)\2\s*(?:#.*)?$/.exec(trimmed);
    if (!scalar || fields.has(scalar[1])) return null;
    fields.set(scalar[1], scalar[3]);
  }
  const target = fields.get('target_thread_id');
  return !multiline && fields.get('kind') === 'heartbeat' && fields.get('status') === 'ACTIVE' && validId(target) ? target : null;
}

// One read-only snapshot per CLI invocation. A job already on the target
// cannot stand in for a different job that disappeared from the source.
export function schedules() {
  const jobs = new Map();
  const root = path.join(codexHome(), 'automations');
  for (const dir of entries(root)) {
    if (!dir.isDirectory() || dir.isSymbolicLink()) continue;
    try {
      const target = binding(path.join(root, dir.name, 'automation.toml'));
      if (target) jobs.set(key(dir.name), target);
    } catch { /* Missing or unreadable is never evidence of a move. */ }
  }
  return jobs;
}

export function rememberSchedules(state, jobs) {
  const previous = new Set(state.handoffScheduleKeys || []);
  for (const [id, target] of jobs) if (target === state.sessionId) previous.add(id);
  if (previous.size) state.handoffScheduleKeys = [...previous];
}

export function diagnostics(readTarget) {
  const home = codexHome();
  let jobs, archived;
  return state => {
    const info = { phase: state.handoffFiles ? 'prepared' : 'none', targetArchived: false,
      sourceResumed: Object.hasOwn(state, 'sourceResumedAt') ? Boolean(state.sourceResumedAt) : null, schedule: 'none' };
    const target = state.handoffTargetSessionId;
    if (!state.handoffFiles && !target) return info;
    jobs ??= schedules();
    const tracked = state.handoffScheduleKeys;
    if ([...jobs.values()].includes(state.sessionId)) info.schedule = 'source';
    else if (Array.isArray(tracked) && tracked.length)
      info.schedule = validId(target) && tracked.every(id => jobs.get(id) === target) ? 'target' : 'unverified';
    if (!validId(target) || target === state.sessionId) return info;
    info.phase = 'recorded';
    const successor = readTarget(target);
    if (successor?.schemaVersion === 1 && successor.sessionId === target) {
      const main = successor.agents?.main;
      if (Number.isSafeInteger(main?.modelAttempts) && main.modelAttempts > 0) info.phase = 'started';
      if (info.phase === 'started' && Number.isSafeInteger(main.outcomes?.completed) && main.outcomes.completed > 0) info.phase = 'responded';
    }
    archived ??= new Set(entries(path.join(home, 'archived_sessions')).flatMap(file => {
      const found = file.isFile() && /^rollout-\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-(.+)\.jsonl$/.exec(file.name);
      return found ? [found[1]] : [];
    }));
    info.targetArchived = archived.has(target);
    return info;
  };
}

export function recordHealth(state, input) {
  if (validId(input.agent_id)) return;
  const event = input.hook_event_name;
  const turn = typeof input.turn_id === 'string' && input.turn_id ? key(input.turn_id) : null;
  if (state.handoffTargetSessionId && !state.sourceResumedAt) {
    if (event === 'Stop') state.sourceStoppedAfterHandoff = true;
    const changed = (turn && state.handoffTurnHash && state.handoffTurnHash !== turn) ||
      (event === 'PreModelRequest' && state.sourceStoppedAfterHandoff);
    const resumed = event === 'SessionStart' && ['resume', 'startup'].includes(input.source);
    if (resumed || changed || (event === 'UserPromptSubmit' && (!turn || turn !== state.handoffTurnHash)))
      state.sourceResumedAt = new Date().toISOString();
  }
  if (turn) state.mainTurnHash = turn;
  if (event !== 'PostModelRequest') return;
  if (input.status === 'failed') {
    state.failureStreak = (state.failureStreak || 0) + 1;
    const code = input.http_status_code ?? input.status_code ?? input.error?.http_status_code ?? input.error?.status_code;
    state.failureHttpStatus = [413, '413', 429, '429'].includes(code) ? Number(code) : null;
    if (state.failureStreak >= 3 && !state.failureNotified) {
      state.pendingFailure = { count: state.failureStreak, code: state.failureHttpStatus };
    }
  } else {
    state.failureStreak = 0;
    state.failureHttpStatus = null;
    state.failureNotified = false;
  }
}

export function failureHint(count, code) {
  if (!Number.isSafeInteger(count) || count < 3) return '';
  const hint = code === 413 ? 'HTTP 413，请求体过大' : code === 429 ? 'HTTP 429，请求受限' : '请检查连接或服务状态';
  return '主会话连续失败 ' + count + ' 次，' + hint + '。';
}

export function handoffHint(info) {
  const stage = { none: '', prepared: '已准备交接文件，尚无回执。', recorded: '已登记接续会话，尚未观察到主会话请求。',
    started: '接续会话已发起请求，尚未观察到成功回复。', responded: '接续会话已有成功请求。' };
  const schedule = { none: '', source: '定时任务仍指向旧会话。', target: '原定时任务已指向接续会话，需核验下次运行。',
    unverified: '原定时任务的迁移未确认。' };
  return stage[info.phase] + (info.targetArchived ? '接续会话有归档记录。' : '') +
    (info.sourceResumed ? '旧会话再次启动。' : '') + schedule[info.schedule];
}
