import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function codexHome() { return path.resolve(process.env.CODEX_HOME || path.join(os.homedir(), '.codex')); }

// A deliberately narrow reader for routing fields, not a general TOML parser.
// Unsupported routing syntax is inactive. Never return or log the source text.
function routing(text) {
  const values = new Map();
  let section = '', multiline = null;
  for (let line of text.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    if (multiline) {
      const end = line.indexOf(multiline);
      if (end < 0) continue;
      line = line.slice(end + 3); multiline = null;
    }
    let clean = '', quote = null;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (!quote && ch === '#') break;
      if (!quote && (line.slice(i, i + 3) === '"""' || line.slice(i, i + 3) === "'''")) {
        const delimiter = line.slice(i, i + 3), end = line.indexOf(delimiter, i + 3);
        if (end < 0) { multiline = delimiter; break; }
        clean += ' '; i = end + 2; continue;
      }
      clean += ch;
      if (quote === '"' && ch === '\\') { clean += line[++i] || ''; continue; }
      if (ch === quote) quote = null;
      else if (!quote && (ch === '"' || ch === "'")) quote = ch;
    }
    clean = clean.trim();
    if (!clean) continue;
    if (clean.startsWith('[')) {
      const table = /^\[\s*((?:[A-Za-z0-9_-]+|"[A-Za-z0-9_-]+"|'[A-Za-z0-9_-]+')(?:\s*\.\s*(?:[A-Za-z0-9_-]+|"[A-Za-z0-9_-]+"|'[A-Za-z0-9_-]+'))*)\s*\]$/.exec(clean);
      section = table ? table[1].replace(/["'\s]/g, '') : '?';
      continue;
    }
    const assignment = /^(model_provider|base_url|profile)\s*=\s*(.*)$/.exec(clean);
    if (!assignment) continue;
    let value = null;
    try {
      if (/^'(?:[^']*)'$/.test(assignment[2])) value = assignment[2].slice(1, -1);
      else if (assignment[2].startsWith('"')) value = JSON.parse(assignment[2]);
    } catch { /* Unsupported routing strings disable this route. */ }
    const key = `${section}:${assignment[1]}`;
    if (values.has(key)) return null;
    values.set(key, typeof value === 'string' ? value : null);
  }
  if (multiline) return null;
  return values;
}

function starEndpoint(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.hostname === 'api.xingchiapi.com' &&
      !url.username && !url.password && !url.port && !url.search && !url.hash;
  } catch { return false; }
}

function route() {
  try {
    const values = routing(fs.readFileSync(path.join(codexHome(), 'config.toml'), 'utf8'));
    if (!values) return null;
    const profile = values.get(':profile');
    if (values.has(':profile') && !/^[A-Za-z0-9_-]+$/.test(profile || '')) return null;
    const profileKey = profile ? `profiles.${profile}:model_provider` : ':model_provider';
    const provider = values.has(profileKey) ? values.get(profileKey) : values.has(':model_provider') ? values.get(':model_provider') : 'openai';
    const allowed = id => typeof id === 'string' && !['openai', 'chatgpt'].includes(id.toLowerCase()) && starEndpoint(values.get(`model_providers.${id}:base_url`));
    return allowed(provider) ? { provider, allowed } : null;
  } catch { return null; }
}

function headerProvider(file, sessionIds) {
  let descriptor;
  try {
    descriptor = fs.openSync(file, 'r');
    const chunks = [];
    let size = 0, ended = false;
    while (size < 1024 * 1024) {
      const buffer = Buffer.alloc(4096);
      const read = fs.readSync(descriptor, buffer, 0, buffer.length, null);
      if (!read) break;
      const newline = buffer.subarray(0, read).indexOf(10);
      chunks.push(buffer.subarray(0, newline < 0 ? read : newline));
      size += read;
      if (newline >= 0) { ended = true; break; }
    }
    if (!ended) return null;
    const record = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    return record.type === 'session_meta' && sessionIds.includes(record.payload?.id || record.payload?.session_id) ? record.payload.model_provider : null;
  } catch { return null; }
  finally { if (descriptor !== undefined) fs.closeSync(descriptor); }
}

function findTranscript(sessionId) {
  // Search filenames only, then read just the matching file's metadata header.
  for (const root of ['sessions', 'archived_sessions']) {
    const pending = [path.join(codexHome(), root)];
    while (pending.length) {
      const dir = pending.pop();
      let entries;
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
      for (const entry of entries) {
        if (entry.isDirectory()) pending.push(path.join(dir, entry.name));
        else if (entry.isFile() && entry.name.endsWith(`-${sessionId}.jsonl`)) return path.join(dir, entry.name);
      }
    }
  }
  return null;
}

export function scopeActive(input = {}, requireSession = false) {
  const active = route();
  if (!active) return false;
  if (Object.hasOwn(input, 'model_provider') && !active.allowed(input.model_provider)) return false;
  const transcript = input.transcript_path || (typeof input.session_id === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,255}$/.test(input.session_id) ? findTranscript(input.session_id) : null);
  if (transcript) return active.allowed(headerProvider(transcript, [input.session_id, input.agent_id].filter(value => typeof value === 'string' && value.length)));
  return !requireSession || !input.session_id;
}
