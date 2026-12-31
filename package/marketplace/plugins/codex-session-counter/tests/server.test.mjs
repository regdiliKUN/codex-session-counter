import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import readline from 'node:readline';
import vm from 'node:vm';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const serverSource = fs.existsSync(path.join(HERE, 'server.mjs')) ? path.join(HERE, 'server.mjs') : path.resolve(HERE, '..', 'scripts', 'server.mjs');
const devCounter = path.resolve(HERE, '..', 'session-counter-dev', 'scripts', 'counter.mjs');
const counterSource = fs.existsSync(devCounter) ? devCounter : path.resolve(HERE, '..', 'scripts', 'counter.mjs');
const panelSource = fs.existsSync(path.join(HERE, 'panel.html')) ? path.join(HERE, 'panel.html') : path.resolve(HERE, '..', 'assets', 'panel.html');
const { createHandler } = await import(pathToFileURL(serverSource).href);
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-counter-panel-'));
  const scripts = path.join(root, 'scripts'), assets = path.join(root, 'assets'), data = path.join(root, 'data');
  fs.mkdirSync(scripts); fs.mkdirSync(assets);
  fs.copyFileSync(serverSource, path.join(scripts, 'server.mjs'));
  fs.copyFileSync(counterSource, path.join(scripts, 'counter.mjs'));
  fs.copyFileSync(path.join(path.dirname(counterSource), 'provider.mjs'), path.join(scripts, 'provider.mjs'));
  fs.copyFileSync(path.join(path.dirname(counterSource), 'handoff.mjs'), path.join(scripts, 'handoff.mjs'));
  fs.copyFileSync(panelSource, path.join(assets, 'panel.html'));
  fs.writeFileSync(path.join(root, 'config.toml'), 'model_provider="custom"\n[model_providers.custom]\nbase_url="https://api.xingchiapi.com"\n');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, scripts, data, server: path.join(scripts, 'server.mjs'), counter: path.join(scripts, 'counter.mjs'), panel: path.join(assets, 'panel.html') };
}
function hook(f, session, event, extra = {}) {
  const result = spawnSync(process.execPath, [f.counter, 'hook', '--data-dir', f.data], { input: JSON.stringify({ session_id: session, hook_event_name: event, ...extra }), encoding: 'utf8', windowsHide: true, env: { ...process.env, CODEX_HOME: f.root } });
  assert.equal(result.status, 0, result.stderr);
}
function handler(f) { return createHandler({ counterPath: f.counter, dataDir: f.data, panelPath: f.panel }); }
async function read(f, args = {}) { return (await handler(f)({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'counter.status', arguments: args } })).structuredContent; }
function startClient(t, f, extraEnv = {}) {
  const child = spawn(process.execPath, [f.server], { env: { ...process.env, SESSION_COUNTER_DATA_DIR: f.data, CODEX_THREAD_ID: 'wrong-inherited-thread', PLUGIN_DATA: path.join(f.root, 'wrong-plugin-data'), ...extraEnv }, windowsHide: true });
  const pending = new Map(); let serial = 0, stderr = '', unsolicited = [];
  const lines = readline.createInterface({ input: child.stdout });
  lines.on('line', line => { const message = JSON.parse(line); const item = pending.get(message.id); if (item) { pending.delete(message.id); clearTimeout(item.timer); item.resolve(message); } else unsolicited.push(message); });
  child.stderr.on('data', data => { stderr += data; });
  child.on('exit', () => { for (const item of pending.values()) { clearTimeout(item.timer); item.reject(new Error(`Server exited: ${stderr}`)); } pending.clear(); });
  t.after(() => { lines.close(); child.stdin.end(); child.kill(); });
  return {
    child, unsolicited,
    request(method, params = {}) { return new Promise((resolve, reject) => { const id = ++serial; const timer = setTimeout(() => { pending.delete(id); reject(new Error('RPC timeout')); }, 10000); pending.set(id, { resolve, reject, timer }); child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`); }); },
    notify(method, params = {}) { child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`); },
  };
}

test('stdio initializes, ignores notifications, advertises thread UI and an app-only status tool', async t => {
  const f = fixture(t), client = startClient(t, f);
  const init = await client.request('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test-client', version: '1' } });
  assert.equal(init.result.protocolVersion, '2025-11-25');
  assert.ok(init.result.capabilities.tools); assert.ok(init.result.capabilities.resources);
  client.notify('notifications/initialized');
  assert.deepEqual((await client.request('ping')).result, {});
  const listed = (await client.request('tools/list')).result.tools;
  assert.deepEqual(listed.find(tool => tool.name === 'counter.open')._meta['openai/ui'].entrypoints, [{ type: 'thread' }]);
  assert.deepEqual(listed.find(tool => tool.name === 'counter.status')._meta.ui.visibility, ['app']);
  assert.equal(listed.every(tool => tool.annotations.readOnlyHint), true);
  assert.equal((await client.request('unsupported')).error.code, -32601);
  assert.deepEqual(client.unsolicited, []);
});

test('stdio initializes through a linked scripts directory', async t => {
  const f = fixture(t), link = path.join(f.root, 'linked-scripts');
  fs.symlinkSync(f.scripts, link, process.platform === 'win32' ? 'junction' : 'dir');
  const client = startClient(t, { ...f, server: path.join(link, 'server.mjs') });
  const init = await client.request('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test-client', version: '1' } });
  assert.equal(init.result.serverInfo.name, 'codex-session-counter');
  assert.deepEqual((await client.request('ping')).result, {});
  assert.ok((await client.request('tools/list')).result.tools.some(tool => tool.name === 'counter.open'));
});

test('UI resource is self-contained and uses supported presentation metadata', async t => {
  const f = fixture(t), client = startClient(t, f);
  const resources = (await client.request('resources/list')).result.resources;
  const resource = (await client.request('resources/read', { uri: resources[0].uri })).result.contents[0];
  assert.equal(resource.mimeType, 'text/html;profile=mcp-app');
  assert.deepEqual(resource._meta['openai/ui'].availableDisplayModes, ['inline', 'fullscreen']);
  assert.equal(resource._meta['openai/ui'].preferredDisplayMode, 'inline');
  assert.deepEqual(resource._meta.ui.csp, { connectDomains: [], resourceDomains: [] });
  assert.ok(resource.text.includes('每 3 秒'));
  assert.doesNotMatch(resource.text, /<(?:script|link)[^>]+(?:src|href)=/i);
  assert.doesNotMatch(resource.text, /ui\/message|sendFollowUpMessage|requestDisplayMode/);
  assert.match(resource.text, /id="expanded"[^>]* hidden/);
  assert.doesNotMatch(resource.text, /position:fixed|<aside/);
});

test('empty state creates no records and does not assume the inherited current thread', async t => {
  const f = fixture(t), client = startClient(t, f);
  const response = (await client.request('tools/call', { name: 'counter.open', arguments: {} })).result;
  assert.equal(response.structuredContent.emptyReason, 'no_sessions');
  assert.equal(response.structuredContent.selection.sessionId, null);
  assert.equal(response.structuredContent.state, null);
  assert.deepEqual(response._meta.ui, { resourceUri: 'ui://session-counter/panel' });
  assert.equal(fs.existsSync(f.data), false);
  assert.equal(fs.existsSync(path.join(f.root, 'wrong-plugin-data')), false);
});

test('explicit session selection isolates counts, preserves subagents and strips private fields', async t => {
  const f = fixture(t);
  hook(f, 'alpha', 'SessionStart', { source: 'startup' });
  hook(f, 'alpha', 'PreModelRequest'); hook(f, 'alpha', 'PostModelRequest', { status: 'completed' });
  hook(f, 'alpha', 'PreModelRequest', { agent_id: 'child-1' }); hook(f, 'alpha', 'PostModelRequest', { agent_id: 'child-1', status: 'failed', error: 'PRIVATE-ERROR' });
  hook(f, 'alpha', 'UserPromptSubmit', { turn_id: 'secret-turn', prompt: 'PRIVATE-PROMPT' });
  hook(f, 'beta', 'PreModelRequest');
  const multiple = await read(f);
  assert.equal(multiple.emptyReason, 'choose_session'); assert.equal(multiple.selection.sessionId, null); assert.equal(multiple.state, null);
  const selected = await read(f, { session_id: 'alpha' });
  assert.equal(selected.state.modelAttempts, 2); assert.equal(selected.state.outcomes.completed, 1); assert.equal(selected.state.outcomes.failed, 1);
  assert.equal(selected.state.agents.find(agent => agent.agentId === 'child-1').modelAttempts, 1);
  const json = JSON.stringify(selected);
  assert.doesNotMatch(json, /PRIVATE-|secret-turn|promptTurnHashes|handoffFiles|transcript|stopContinuationSentAt|eventCounts/);
  const missing = await read(f, { session_id: 'not-recorded' });
  assert.equal(missing.state, null); assert.equal(missing.emptyReason, 'session_not_found');
  assert.equal((await read(f, { session_id: 'beta' })).state.modelAttempts, 1);
  await assert.rejects(handler(f)({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'counter.status', arguments: { session_id: '../alpha' } } }), /格式无效/);
});

test('a single recorded session may be selected explicitly without guessing latest', async t => {
  const f = fixture(t); hook(f, 'only-session', 'PreModelRequest');
  const data = await read(f);
  assert.deepEqual(data.selection, { sessionId: 'only-session', source: 'single' });
  assert.equal(data.state.modelAttempts, 1);
});

test('an unrelated malformed record does not hide healthy counts or modify damaged files', async t => {
  const f = fixture(t); hook(f, 'healthy', 'PreModelRequest');
  const sessions = path.join(f.data, 'sessions');
  fs.writeFileSync(path.join(sessions, 'broken.json'), '{');
  fs.writeFileSync(path.join(sessions, 'invalid-shape.json'), '{}');
  const response = await handler(f)({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'counter.open', arguments: { session_id: 'healthy' } } });
  assert.equal(response.isError, undefined);
  assert.equal(response.structuredContent.state.modelAttempts, 1);
  assert.equal(response.structuredContent.unreadableSessionFiles, 2);
  assert.match(response.content[0].text, /2 条本地记录无法读取/);
  assert.equal(fs.readFileSync(path.join(sessions, 'broken.json'), 'utf8'), '{');
  assert.equal(fs.readFileSync(path.join(sessions, 'invalid-shape.json'), 'utf8'), '{}');
});

test('counter read works with all Node network entrypoints denied', async t => {
  const f = fixture(t); hook(f, 'offline', 'PreModelRequest');
  const guard = path.join(f.root, 'deny-network.mjs');
  fs.writeFileSync(guard, `import net from 'node:net'; import tls from 'node:tls'; import http from 'node:http'; import https from 'node:https'; import dgram from 'node:dgram'; import { syncBuiltinESMExports } from 'node:module'; const deny=()=>{throw new Error('NETWORK_DENIED_BY_TEST')}; net.connect=deny;net.createConnection=deny;net.Socket.prototype.connect=deny;tls.connect=deny;http.request=deny;http.get=deny;https.request=deny;https.get=deny;dgram.createSocket=deny;globalThis.fetch=deny;syncBuiltinESMExports();`);
  const client = startClient(t, f, { NODE_OPTIONS: `--import=${pathToFileURL(guard).href}` });
  const result = (await client.request('tools/call', { name: 'counter.status', arguments: { session_id: 'offline' } })).result;
  assert.equal(result.isError, undefined); assert.equal(result.structuredContent.state.modelAttempts, 1);
});

function mockElement() {
  return { children: [], textContent: '', value: '', hidden: false, style: {}, listeners: {}, attrs: {}, classList: { toggle() {} }, append(...nodes) { this.children.push(...nodes); }, replaceChildren(...nodes) { this.children = nodes; }, setAttribute(key, value) { this.attrs[key] = value; }, addEventListener(name, callback) { this.listeners[name] = callback; } };
}
async function waitFor(condition, timeout = 3000) {
  const end = Date.now() + timeout;
  while (!condition()) {
    if (Date.now() >= end) assert.fail('Panel did not reach the expected state before timeout');
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}
test('panel completes the MCP Apps handshake before reading through a legacy compatibility API', async t => {
  const f = fixture(t);
  const html = fs.readFileSync(f.panel, 'utf8'), code = html.match(/<script>([\s\S]*?)<\/script>/)[1];
  const elements = new Map([...html.matchAll(/id="([^"]+)"/g)].map(match => [match[1], mockElement()]));
  const sent = [], calls = [];
  let onMessage;
  const host = { postMessage(message) {
    sent.push(message);
    if (message.method === 'ui/initialize') queueMicrotask(() => onMessage({source:host,origin:'https://codex.example',data:{jsonrpc:'2.0',id:message.id,result:{hostCapabilities:{},hostContext:{}}}}));
  }};
  const window = { parent:host, addEventListener(name,callback) { if (name === 'message') onMessage = callback; },
    openai: { async callTool(name,args) {
      assert.equal(sent.some(message => message.method === 'ui/notifications/initialized'), true);
      calls.push({name,args});
      return {structuredContent:{schemaVersion:1,sessions:[],selection:{sessionId:null,source:'none'},state:null,settings:{limit:100,warn:70,handoff:80}}};
    }} };
  vm.runInNewContext(code, {window,document:{hidden:false,getElementById:id=>elements.get(id),createElement:mockElement},queueMicrotask,setTimeout,clearTimeout,setInterval(){},console});
  await waitFor(() => elements.get('status').textContent.includes('本地读取正常'));
  elements.get('expanded').hidden = true;
  elements.get('toggle-details').listeners.click();
  assert.equal(elements.get('expanded').hidden, false);
  assert.equal(elements.get('toggle-details').attrs['aria-expanded'], 'true');
  elements.get('toggle-details').listeners.click();
  assert.equal(elements.get('expanded').hidden, true);
  assert.deepEqual(sent.map(message => message.method), ['ui/initialize','ui/notifications/initialized']);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].name, 'counter.status');
});
test('panel polls without a model message and keeps the user-selected session when background state changes', async t => {
  const f = fixture(t); hook(f, 'alpha', 'PreModelRequest'); hook(f, 'beta', 'PreModelRequest');
  const html = fs.readFileSync(f.panel, 'utf8'), code = html.match(/<script>([\s\S]*?)<\/script>/)[1];
  const elements = new Map([...html.matchAll(/id="([^"]+)"/g)].map(match => [match[1], mockElement()]));
  const sent = [], intervals = []; let onMessage;
  const host = { postMessage(message) { sent.push(message); Promise.resolve().then(async () => { const result = message.method === 'ui/initialize' ? { hostCapabilities: {}, hostContext: {} } : message.method === 'tools/call' ? await handler(f)({ jsonrpc: '2.0', id: message.id, method: 'tools/call', params: message.params }) : null; if (message.id) onMessage({ source: host, origin: 'https://codex.example', data: { jsonrpc: '2.0', id: message.id, result } }); }); } };
  const window = { parent: host, addEventListener(name, callback) { if (name === 'message') onMessage = callback; } };
  vm.runInNewContext(code, { window, document: { hidden: false, getElementById(id) { return elements.get(id); }, createElement: mockElement }, setTimeout, clearTimeout, setInterval(callback) { intervals.push(callback); }, console });
  await waitFor(() => elements.get('status').textContent.includes('本地读取正常'));
  assert.equal(elements.get('live-count').textContent, '—');
  elements.get('session').value = 'alpha'; elements.get('session').listeners.change();
  await waitFor(() => elements.get('live-count').textContent === '1');
  assert.equal(elements.get('live-count').textContent, '1'); assert.match(elements.get('selection').textContent, /alpha/);
  hook(f, 'beta', 'PreModelRequest'); elements.get('status').textContent = ''; intervals[0]();
  await waitFor(() => elements.get('status').textContent.includes('本地读取正常'));
  assert.equal(elements.get('live-count').textContent, '1'); assert.match(elements.get('selection').textContent, /alpha/);
  for (let i = 0; i < 3; i++) hook(f, 'alpha', 'PostModelRequest', { status: 'failed', http_status_code: 429 });
  intervals[0]();
  await waitFor(() => elements.get('compact-meta').textContent.includes('429'));
  assert.match(elements.get('progress-text').textContent, /连续失败 3 次/);
  hook(f, 'alpha', 'PostModelRequest', { status: 'completed' });
  const cli = (...args) => {
    const result = spawnSync(process.execPath, [f.counter, ...args, '--session', 'alpha', '--data-dir', f.data, '--json'], {
      env: { ...process.env, CODEX_HOME: f.root }, encoding: 'utf8', windowsHide: true });
    assert.equal(result.status, 0, result.stderr);
  };
  cli('prepare-handoff');
  cli('record-handoff', '--target-session', 'beta');
  intervals[0]();
  await waitFor(() => elements.get('compact-meta').textContent.includes('待回复'));
  hook(f, 'beta', 'PostModelRequest', { status: 'completed' });
  intervals[0]();
  await waitFor(() => elements.get('compact-meta').textContent === '接续已有回复');
  hook(f, 'alpha', 'SessionStart', { source: 'resume' });
  intervals[0]();
  await waitFor(() => elements.get('compact-meta').textContent === '旧会话已唤醒');
  assert.match(elements.get('progress-text').textContent, /避免重复执行/);
  assert.doesNotMatch(JSON.stringify(await read(f, { session_id: 'alpha' })), /handoffScheduleKeys|handoffFiles|handoffTurnHash|handoffTargetSessionId|pendingFailure/);
  assert.ok(sent.filter(message => message.method === 'tools/call').slice(-2).every(message => message.params.arguments.session_id === 'alpha'));
  assert.equal(sent.some(message => message.method === 'ui/message'), false);
});
