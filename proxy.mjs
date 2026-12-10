// magpie-flatten — a general, rule-driven local proxy that strips provider side
// "N model turns" walls by folding prior assistant turns into user turns (and a
// few other per-rule request fixes). It is NOT tied to any one vendor: you add a
// rule per provider/model you want to cover, then point that provider's
// responses/chat base URL at  http://127.0.0.1:<port>/<ruleId>/v1 .
//
// Routing:  http://127.0.0.1:PORT/<ruleId>/v1/responses   -> rule.upstream + /v1/responses
//           http://127.0.0.1:PORT/<ruleId>/v1/chat/completions -> rule.upstream + /v1/chat/completions
//
// A rule (see config.example.json):
//   {
//     "id": "yc",
//     "enabled": true,
//     "upstream": "https://api.xingchiapi.com",      // origin only; path is taken from the request
//     "apiKey": "sk-...",                              // or "apiKeyEnv": "YC_API_KEY"
//     "ua": "codex_cli_rs/0.51.0 (Windows 11) terminal",  // many vendors whitelist by UA (codex/pi/…)
//     "originator": "codex_cli_rs",                    // optional header
//     "headers": { "x-extra": "..." },                 // optional extra headers
//     "flattenAssistant": true,                        // default true: assistant -> user
//     "assistantRole": "user",                         // role to demote to
//     "assistantPrefix": "assistant: ",                // keep speaker info in text
//     "stripStore": true,                              // default true: force store:false
//     "stripProviderPrefix": true,                     // "yc/gpt-6.1-sol" -> "gpt-6.1-sol"
//     "modelMap": { "some-alias": "real-model-id" },   // optional explicit model rename
//     "onlyModels": ["gpt-6.1-sol"]                    // optional guard
//   }
//
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_UA = process.env.YCFLAT_UA || 'codex_cli_rs/0.51.0 (Windows 11) terminal';

function demoteResponses(input, rule) {
  const prefix = rule.assistantPrefix ?? 'assistant: ';
  const role = rule.assistantRole ?? 'user';
  return input.map((item) => {
    if (!item || item.type !== 'message' || item.role !== 'assistant') return item;
    const content = Array.isArray(item.content)
      ? item.content.map((p) => {
          if (p && (p.type === 'output_text' || p.type === 'input_text')) {
            return { type: 'input_text', text: prefix + (p.text || '') };
          }
          return p;
        })
      : item.content;
    return { ...item, role, content };
  });
}

function demoteChat(messages, rule) {
  const prefix = rule.assistantPrefix ?? 'assistant: ';
  const role = rule.assistantRole ?? 'user';
  return messages.map((m) => {
    if (!m || m.role !== 'assistant') return m;
    let content = m.content;
    if (typeof content === 'string') content = prefix + content;
    else if (Array.isArray(content)) content = content.map((p) => (p && typeof p.text === 'string' ? { ...p, text: prefix + p.text } : p));
    return { ...m, role, content };
  });
}

export function transformBody(body, rule, endpoint) {
  if (!body || typeof body !== 'object') return body;
  const out = { ...body };
  if (rule.stripStore !== false) out.store = false;

  if (typeof out.model === 'string') {
    if (rule.modelMap && typeof rule.modelMap[out.model] === 'string') out.model = rule.modelMap[out.model];
    else if (rule.stripProviderPrefix !== false && out.model.includes('/')) out.model = out.model.split('/').pop();
  }

  if (rule.flattenAssistant !== false) {
    if (endpoint.includes('/responses') && Array.isArray(out.input)) out.input = demoteResponses(out.input, rule);
    else if (endpoint.includes('/chat/completions') && Array.isArray(out.messages)) out.messages = demoteChat(out.messages, rule);
  }
  return out;
}

export function countAssistant(body, endpoint) {
  if (!body || typeof body !== 'object') return 0;
  if (endpoint.includes('/responses') && Array.isArray(body.input)) return body.input.filter((i) => i && i.type === 'message' && i.role === 'assistant').length;
  if (endpoint.includes('/chat/completions') && Array.isArray(body.messages)) return body.messages.filter((m) => m && m.role === 'assistant').length;
  return 0;
}

function pickRule(rules, segs, defaultRule) {
  // segs: path segments, e.g. ['yc','v1','responses']
  const first = segs[0];
  if (first && rules[first]) return { rule: rules[first], rest: '/' + segs.slice(1).join('/') };
  const ids = Object.keys(rules);
  const only = defaultRule && rules[defaultRule] ? rules[defaultRule] : (ids.length === 1 ? rules[ids[0]] : null);
  if (only) return { rule: only, rest: '/' + segs.join('/') };
  return { rule: null, rest: '/' + segs.join('/') };
}

export function startProxy({ port = 0, rules = {}, defaultRule, log = () => {} } = {}) {
  const server = http.createServer(async (req, res) => {
    try {
      const u = new URL(req.url, 'http://127.0.0.1');
      if (req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, rules: Object.keys(rules).filter((k) => rules[k].enabled !== false) }));
        return;
      }
      if (req.method !== 'POST') { res.writeHead(404, { 'content-type': 'application/json' }); res.end('{"error":"only POST"}'); return; }

      const segs = u.pathname.split('/').filter(Boolean);
      const { rule, rest } = pickRule(rules, segs, defaultRule);
      if (!rule || rule.enabled === false) {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'no matching rule', path: u.pathname }));
        return;
      }

      const chunks = [];
      for await (const c of req) chunks.push(c);
      let body;
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
      catch { res.writeHead(400, { 'content-type': 'application/json' }); res.end('{"error":"bad json"}'); return; }

      // optional per-rule model guard
      if (Array.isArray(rule.onlyModels) && body && typeof body.model === 'string') {
        const bare = body.model.includes('/') ? body.model.split('/').pop() : body.model;
        if (!rule.onlyModels.includes(body.model) && !rule.onlyModels.includes(bare)) {
          res.writeHead(403, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'model not allowed by rule', model: body.model }));
          return;
        }
      }

      const endpoint = rest; // e.g. /v1/responses
      const t = transformBody(body, rule, endpoint);
      const demoted = countAssistant(body, endpoint);
      const target = String(rule.upstream || '').replace(/\/+$/, '') + endpoint;
      log(`${rule.id || 'rule'}: ${demoted} assistant->user  ${endpoint}  =>  ${target}`);

      const headers = { 'content-type': 'application/json', 'user-agent': rule.ua || DEFAULT_UA };
      if (rule.originator) headers.originator = rule.originator;
      if (rule.apiKey) headers.authorization = 'Bearer ' + rule.apiKey;
      if (rule.headers && typeof rule.headers === 'object') Object.assign(headers, rule.headers);
      if (req.headers['accept']) headers.accept = req.headers['accept'];

      const upstream = await fetch(target, { method: 'POST', headers, body: JSON.stringify(t) });
      res.writeHead(upstream.status, {
        'content-type': upstream.headers.get('content-type') || 'application/json',
        'cache-control': 'no-cache',
      });
      if (upstream.body) for await (const c of upstream.body) res.write(c);
      res.end();
    } catch (e) {
      try { res.writeHead(502, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: String((e && e.message) || e) })); } catch {}
    }
  });
  return new Promise((resolve) => {
    server.listen(port, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

export function loadConfig(explicitPath) {
  const candidates = [
    explicitPath,
    process.env.YCFLAT_CONFIG,
    path.join(os.homedir(), '.config', 'magpie-flatten', 'config.json'),
  ].filter(Boolean);
  for (const p of candidates) {
    try {
      const cfg = JSON.parse(fs.readFileSync(p, 'utf8'));
      const rules = {};
      for (const [k, r] of Object.entries(cfg.rules || {})) {
        const rule = { ...r, id: r.id || k };
        if (rule.apiKeyEnv && !rule.apiKey) rule.apiKey = process.env[rule.apiKeyEnv];
        rules[rule.id] = rule;
      }
      return { path: p, config: { ...cfg, rules } };
    } catch {}
  }
  return { path: null, config: { rules: {}, defaultRule: undefined } };
}

// ---- magpie plugin host hook (server plugin) ----
let started = null;
export default {
  id: 'magpie-flatten',
  server: async (input, options) => {
    if (started) { await started; return {}; }
    const port = Number(options?.port) > 0 ? Number(options.port) : 3457;
    const explicit = options?.config
      ? (path.isAbsolute(options.config) ? options.config : path.join(input?.directory || process.cwd(), options.config))
      : undefined;
    const { path: cfgPath, config } = loadConfig(explicit);
    const log = (m) => { try { input?.client?.app?.log?.({ body: { service: 'flatten', message: m } }); } catch {} };
    log(`config: ${cfgPath || '(none found)'}; rules: ${Object.keys(config.rules).join(',') || '(none)'}`);
    started = startProxy({ port, rules: config.rules, defaultRule: config.defaultRule, log })
      .then((r) => { log(`listening on http://127.0.0.1:${r.port} (rules: ${Object.keys(config.rules).join(',') || 'none'})`); return r; })
      .catch((e) => { started = null; throw e; });
    await started;
    return {};
  },
};

// ---- standalone runner ----
const invokedDirectly = (() => {
  try { return Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url); }
  catch { return false; }
})();
if (invokedDirectly) {
  const port = Number(process.env.PORT) || 3457;
  const { path: cfgPath, config } = loadConfig();
  startProxy({ port, rules: config.rules, defaultRule: config.defaultRule, log: (m) => console.log('[flatten] ' + m) })
    .then(({ port }) => console.log(`[flatten] listening http://127.0.0.1:${port}  config=${cfgPath || '(none)'}  rules=${Object.keys(config.rules).join(',') || '(none)'}`))
    .catch((e) => { console.error('[flatten] failed:', e.message); process.exit(1); });
}
