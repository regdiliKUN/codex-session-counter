#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execute = promisify(execFile);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const RESOURCE_URI = 'ui://session-counter/panel';
const VERSION = '1.0.0';
const NOTICE = '仅统计 hooks 启用并受信任后观察到的本地模型请求，包含重试和子智能体；不是供应商余额，不反推历史请求。';
const PROTOCOLS = new Set(['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']);
const SESSION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,255}$/;
const inputSchema = { type: 'object', properties: { session_id: { type: 'string', pattern: SESSION_PATTERN.source, description: '要查看的聊天 ID；不填写且有多个聊天时，必须由用户在面板中选择。' } }, additionalProperties: false };

class RpcError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}
function count(value) { return Number.isSafeInteger(value) && value >= 0 ? value : 0; }
function timestamp(value) { return typeof value === 'string' && Number.isFinite(Date.parse(value)) ? value : null; }
function outcomes(value) {
  return { completed: count(value?.completed), failed: count(value?.failed), cancelled: count(value?.cancelled), unknown: count(value?.unknown) };
}
function cleanSettings(value) {
  const limit = count(value?.limit) || 100;
  const warn = count(value?.warn) || 70;
  const handoff = count(value?.handoff) || 80;
  return warn < handoff && handoff < limit ? { limit, warn, handoff, autoContinue: value?.autoContinue === true } : { limit: 100, warn: 70, handoff: 80, autoContinue: false };
}
function cleanSession(value, details = false) {
  if (!value || typeof value.sessionId !== 'string' || !SESSION_PATTERN.test(value.sessionId)) return null;
  const clean = { sessionId: value.sessionId, modelAttempts: count(value.modelAttempts), userPrompts: count(value.userPrompts), outcomes: outcomes(value.outcomes), updatedAt: timestamp(value.updatedAt) };
  if (details) {
    const info = value.handoff;
    clean.handoff = {
      phase: ['prepared', 'recorded', 'started', 'responded'].includes(info?.phase) ? info.phase : 'none',
      schedule: ['source', 'target', 'unverified'].includes(info?.schedule) ? info.schedule : 'none',
      targetArchived: info?.targetArchived === true, sourceResumed: typeof info?.sourceResumed === 'boolean' ? info.sourceResumed : null,
    };
    clean.failureStreak = count(value.failureStreak);
    clean.failureHttpStatus = [413, 429].includes(value.failureHttpStatus) ? value.failureHttpStatus : null;
    clean.agents = Object.values(value.agents || {}).filter(agent => agent && typeof agent === 'object').map(agent => ({
      agentId: typeof agent.agentId === 'string' && SESSION_PATTERN.test(agent.agentId) ? agent.agentId : null,
      modelAttempts: count(agent.modelAttempts), userPrompts: count(agent.userPrompts), outcomes: outcomes(agent.outcomes),
    }));
    clean.firstEvent = ['SessionStart', 'UserPromptSubmit', 'PreModelRequest', 'PostModelRequest', 'PreToolUse', 'Stop', 'manual'].includes(value.firstEvent) ? value.firstEvent : null;
    clean.lastEvent = ['SessionStart', 'UserPromptSubmit', 'PreModelRequest', 'PostModelRequest', 'PreToolUse', 'Stop'].includes(value.lastEvent) ? value.lastEvent : null;
  }
  return clean;
}
function validateArguments(args) {
  if (!args || typeof args !== 'object' || Array.isArray(args) || Object.keys(args).some(key => key !== 'session_id')) throw new RpcError(-32602, '参数只允许包含 session_id。');
  if (args.session_id !== undefined && (typeof args.session_id !== 'string' || !SESSION_PATTERN.test(args.session_id))) throw new RpcError(-32602, 'session_id 格式无效。');
  return args.session_id || null;
}
export function tools() {
  const annotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
  return [
    { name: 'counter.open', title: '会话计数', description: '仅在用户主动要求查看会话计数时调用；新聊天不自动打开，官方模式不适用。默认显示紧凑计数条，详情按需展开。显式传入当前聊天真实 session_id，不另开侧栏或重复打开，不猜测聊天 ID。', inputSchema, annotations, _meta: { ui: { resourceUri: RESOURCE_URI }, 'openai/ui': { entrypoints: [{ type: 'thread' }] } } },
    { name: 'counter.status', title: '读取会话计数', description: '读取本机计数与聊天选择列表；仅供插件界面调用，不访问网络或请求模型。', inputSchema, annotations, _meta: { ui: { visibility: ['app'] } } },
  ];
}
export function createHandler(options = {}) {
  const counterPath = options.counterPath || path.join(HERE, 'counter.mjs');
  const dataDir = path.resolve(options.dataDir || process.env.SESSION_COUNTER_DATA_DIR || path.join(os.homedir(), '.codex', 'session-counter-data'));
  const panelPath = options.panelPath || path.join(HERE, '..', 'assets', 'panel.html');
  async function status(sessionId) {
    const childEnv = { ...process.env };
    delete childEnv.CODEX_THREAD_ID;
    delete childEnv.PLUGIN_DATA;
    const { stdout } = await execute(process.execPath, [counterPath, 'status', '--json', '--data-dir', dataDir], { env: childEnv, windowsHide: true, timeout: 10000, maxBuffer: 8 * 1024 * 1024, encoding: 'utf8' });
    const raw = JSON.parse(stdout);
    if (!Array.isArray(raw.sessions)) throw new Error('InvalidCounterStatus');
    const rawSessions = raw.sessions.filter(item => cleanSession(item));
    const sessions = rawSessions.map(item => cleanSession(item)).sort((left, right) => left.sessionId.localeCompare(right.sessionId));
    const selectedId = sessionId || (sessions.length === 1 ? sessions[0].sessionId : null);
    const chosen = selectedId ? rawSessions.find(item => item.sessionId === selectedId) : null;
    return {
      schemaVersion: 1, notice: NOTICE, settings: cleanSettings(raw.settings), unreadableSessionFiles: count(raw.unreadableSessionFiles),
      selection: { sessionId: selectedId, source: sessionId ? 'explicit' : selectedId ? 'single' : 'none' },
      sessions, state: cleanSession(chosen, true),
      emptyReason: !sessions.length ? 'no_sessions' : !selectedId ? 'choose_session' : !chosen ? 'session_not_found' : null,
      lastReadAt: new Date().toISOString(),
    };
  }
  return async function handle(request) {
    if (!request || typeof request !== 'object' || Array.isArray(request) || request.jsonrpc !== '2.0' || typeof request.method !== 'string') throw new RpcError(-32600, '无效的 JSON-RPC 请求。');
    const params = request.params || {};
    switch (request.method) {
      case 'initialize': return { protocolVersion: PROTOCOLS.has(params.protocolVersion) ? params.protocolVersion : '2025-11-25', capabilities: { tools: { listChanged: false }, resources: { listChanged: false, subscribe: false } }, serverInfo: { name: 'codex-session-counter', title: '会话计数', version: VERSION }, instructions: '此服务仅提供本地计数面板。它不能读取供应商余额；多个聊天有记录时不能猜测当前聊天，应由用户选择。' };
      case 'ping': return {};
      case 'tools/list': return { tools: tools() };
      case 'tools/call': {
        if (!['counter.open', 'counter.status'].includes(params.name)) throw new RpcError(-32602, '未知工具。');
        const sessionId = validateArguments(params.arguments || {});
        try {
          const data = await status(sessionId);
          const text = (data.state ? `聊天 ${data.state.sessionId}：本地模型请求 ${data.state.modelAttempts}，用户提交 ${data.state.userPrompts}。不是供应商余额。` : data.emptyReason === 'choose_session' ? '请选择要查看的聊天；面板不会自动跟随最新后台任务。' : '尚无所选聊天的本地记录，请确认插件 hooks 已启用并完成信任。') + (data.unreadableSessionFiles ? `另有 ${data.unreadableSessionFiles} 条本地记录无法读取，原文件已保留。` : '');
          return { content: [{ type: 'text', text }], structuredContent: data, ...(params.name === 'counter.open' ? { _meta: { ui: { resourceUri: RESOURCE_URI } } } : {}) };
        } catch {
          return { isError: true, content: [{ type: 'text', text: '无法读取本地计数，请检查计数脚本和数据目录的读取权限。' }] };
        }
      }
      case 'resources/list': return { resources: [{ uri: RESOURCE_URI, name: '会话计数面板', description: '本地计数的聊天侧栏面板。', mimeType: 'text/html;profile=mcp-app' }] };
      case 'resources/templates/list': return { resourceTemplates: [] };
      case 'resources/read': {
        if (params.uri !== RESOURCE_URI) throw new RpcError(-32602, '未知资源。');
        let html;
        try { html = await fs.readFile(panelPath, 'utf8'); }
        catch (error) {
          if (options.panelPath || error.code !== 'ENOENT') throw error;
          html = await fs.readFile(path.join(HERE, 'panel.html'), 'utf8');
        }
        return { contents: [{ uri: RESOURCE_URI, mimeType: 'text/html;profile=mcp-app', text: html, _meta: { ui: { prefersBorder: false, csp: { connectDomains: [], resourceDomains: [] } }, 'openai/ui': { availableDisplayModes: ['inline', 'fullscreen'], preferredDisplayMode: 'inline' }, 'openai/widgetDescription': '默认折叠详情的紧凑会话计数条，固定查看显式指定的聊天；不是供应商余额。' } }] };
      }
      default:
        if (request.method.startsWith('notifications/')) return null;
        throw new RpcError(-32601, '不支持的方法。');
    }
  };
}
export function runStdio(options = {}) {
  const handle = createHandler(options);
  const lines = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  const write = value => process.stdout.write(`${JSON.stringify(value)}\n`);
  lines.on('line', async line => {
    if (!line.trim()) return;
    let request;
    try {
      if (Buffer.byteLength(line, 'utf8') > 1024 * 1024) throw new RpcError(-32600, '请求过大。');
      try { request = JSON.parse(line); } catch { throw new RpcError(-32700, 'JSON 解析失败。'); }
      const result = await handle(request);
      if (Object.hasOwn(request, 'id')) write({ jsonrpc: '2.0', id: request.id, result });
    } catch (error) {
      if (!request || Object.hasOwn(request, 'id')) write({ jsonrpc: '2.0', id: request?.id ?? null, error: { code: error instanceof RpcError ? error.code : -32603, message: error instanceof RpcError ? error.message : '本地服务处理失败。' } });
    }
  });
  return lines;
}
const entry = process.argv[1] ? await fs.realpath(process.argv[1]).catch(() => null) : null;
const modulePath = await fs.realpath(fileURLToPath(import.meta.url));
if (entry && entry === modulePath) runStdio();
