// magpie-flatten — provider-plugin edition (no service, no port, no providers.json edit).
//
// magpie loads this module, calls the exported plugin factory, and drives a provider.
// Every request goes through auth.loader().fetch, where we rewrite the body
// (assistant -> user), fix model/store, set UA/auth headers, and forward to the
// real upstream. For upstreams that only speak /v1/responses (e.g. yc) while the
// SDK hands us Chat Completions, we translate both ways (JSON + SSE).
//
// Config (same rules as the service edition), see config.example.json:
//   { "providerId":"flatten", "defaultRule":"yc", "rules": { "yc": {...} } }
// Each rule: { enabled, upstream (origin), apiKey|apiKeyEnv, ua, originator,
//   headers, models[], protocol: "responses"|"chat"|"auto",
//   flattenAssistant, assistantRole, assistantPrefix, stripStore,
//   stripProviderPrefix, modelMap, onlyModels }
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DEFAULT_UA = process.env.YCFLAT_UA || 'codex_cli_rs/0.51.0 (Windows 11) terminal';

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
        if (!Array.isArray(rule.models)) rule.models = rule.model ? [rule.model] : [];
        rules[rule.id] = rule;
      }
      return { path: p, config: { ...cfg, rules } };
    } catch {}
  }
  return { path: null, config: { rules: {}, defaultRule: undefined } };
}

// ---------- folding (assistant -> user) ----------

export function foldResponses(input, rule) {
  const prefix = rule.assistantPrefix ?? 'assistant: ';
  const role = rule.assistantRole ?? 'user';
  return input.map((item) => {
    if (!item || item.type !== 'message' || item.role !== 'assistant') return item;
    const content = Array.isArray(item.content)
      ? item.content.map((p) => (p && (p.type === 'output_text' || p.type === 'input_text')
          ? { type: 'input_text', text: prefix + (p.text || '') }
          : p))
      : item.content;
    return { ...item, role, content };
  });
}

export function foldChat(messages, rule) {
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

export function countAssistantItems(body, kind) {
  if (!body || typeof body !== 'object') return 0;
  if (kind === 'responses' && Array.isArray(body.input)) return body.input.filter((i) => i && i.type === 'message' && i.role === 'assistant').length;
  if (kind === 'chat' && Array.isArray(body.messages)) return body.messages.filter((m) => m && m.role === 'assistant').length;
  return 0;
}

// ---------- Chat Completions -> Responses ----------

function mapToolChoice(tc) {
  if (tc === 'auto' || tc === 'none' || tc === 'required') return tc;
  if (tc && tc.type === 'function' && tc.function && tc.function.name) return { type: 'function', name: tc.function.name };
  return undefined;
}

function partsFromChat(p) {
  if (p && p.type === 'image_url') {
    const url = typeof p.image_url === 'string' ? p.image_url : p.image_url && p.image_url.url;
    return { type: 'input_image', image_url: url };
  }
  return { type: 'input_text', text: (p && p.text) || '' };
}

export function chatToResponses(body) {
  const messages = Array.isArray(body.messages) ? body.messages : [];
  const instructions = messages
    .filter((m) => m && (m.role === 'system' || m.role === 'developer'))
    .map((m) => (typeof m.content === 'string' ? m.content : (m.content || []).map((p) => (p && p.text) || '').join('')))
    .filter(Boolean)
    .join('\n\n');

  const input = [];
  for (const m of messages) {
    if (!m) continue;
    if (m.role === 'system' || m.role === 'developer') continue;
    if (m.role === 'user') {
      const content = typeof m.content === 'string'
        ? [{ type: 'input_text', text: m.content }]
        : (m.content || []).map(partsFromChat);
      input.push({ type: 'message', role: 'user', content });
    } else if (m.role === 'assistant') {
      const hasText = typeof m.content === 'string' ? m.content.length > 0 : Array.isArray(m.content) && m.content.length > 0;
      if (hasText) {
        const content = typeof m.content === 'string'
          ? [{ type: 'output_text', text: m.content }]
          : m.content.map((p) => ({ type: 'output_text', text: (p && p.text) || '' }));
        input.push({ type: 'message', role: 'assistant', content });
      }
      for (const tc of m.tool_calls || []) {
        input.push({ type: 'function_call', call_id: tc.id, name: tc.function && tc.function.name, arguments: (tc.function && tc.function.arguments) || '{}' });
      }
    } else if (m.role === 'tool') {
      input.push({ type: 'function_call_output', call_id: m.tool_call_id, output: typeof m.content === 'string' ? m.content : JSON.stringify(m.content) });
    }
  }

  const out = { model: body.model, input };
  if (instructions) out.instructions = instructions;
  if (typeof body.max_tokens === 'number') out.max_output_tokens = body.max_tokens;
  if (typeof body.max_completion_tokens === 'number') out.max_output_tokens = body.max_completion_tokens;
  if (typeof body.temperature === 'number') out.temperature = body.temperature;
  if (typeof body.top_p === 'number') out.top_p = body.top_p;
  if (Array.isArray(body.tools)) {
    out.tools = body.tools
      .filter((t) => t && t.type === 'function' && t.function)
      .map((t) => ({ type: 'function', name: t.function.name, description: t.function.description, parameters: t.function.parameters }));
  }
  const choice = mapToolChoice(body.tool_choice);
  if (choice) out.tool_choice = choice;
  out.stream = Boolean(body.stream);
  out.store = false;
  return out;
}

// ---------- Responses -> Chat Completions (non-stream) ----------

export function responsesToChat(json) {
  const msg = { role: 'assistant', content: '' };
  const toolCalls = [];
  for (const item of json.output || []) {
    if (!item) continue;
    if (item.type === 'message') msg.content = (item.content || []).map((p) => (p && (p.text || p.output_text) || '')).join('');
    else if (item.type === 'function_call') {
      toolCalls.push({ id: item.call_id, type: 'function', function: { name: item.name, arguments: item.arguments || '{}' } });
    }
  }
  if (toolCalls.length) msg.tool_calls = toolCalls;
  const finish = toolCalls.length ? 'tool_calls' : 'stop';
  const usage = json.usage
    ? { prompt_tokens: json.usage.input_tokens || 0, completion_tokens: json.usage.output_tokens || 0, total_tokens: (json.usage.input_tokens || 0) + (json.usage.output_tokens || 0) }
    : undefined;
  return {
    id: json.id || ('chatcmpl-' + Date.now()),
    object: 'chat.completion',
    created: json.created_at || Math.floor(Date.now() / 1000),
    model: json.model,
    choices: [{ index: 0, message: msg, finish_reason: finish }],
    usage,
  };
}

// ---------- Responses SSE -> Chat SSE ----------
// Maps the Responses stream events we care about into chat.completion.chunk frames.

export function responsesSseToChatStream(upstreamBody, model) {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  const id = 'chatcmpl-' + Date.now();
  const created = Math.floor(Date.now() / 1000);
  const toolIndex = new Map();
  let nextTool = 0;
  let buffer = '';
  const chunk = (delta, finish) => await0({
    id, object: 'chat.completion.chunk', created, model,
    choices: [{ index: 0, delta, finish_reason: finish || null }],
  });
  return new Response(new ReadableStream({
    async start(controller) {
      const push = (obj) => controller.enqueue(encoder.encode('data: ' + JSON.stringify(obj) + '\n\n'));
      const reader = upstreamBody.getReader();
      try {
        push(chunk({ role: 'assistant' }, null));
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let idx;
          while ((idx = buffer.indexOf('\n\n')) >= 0) {
            const block = buffer.slice(0, idx);
            buffer = buffer.slice(idx + 2);
            let data = '';
            for (const line of block.split('\n')) {
              const s = line.trim();
              if (s.startsWith('data:')) data += s.slice(5).trim();
            }
            if (!data || data === '[DONE]') continue;
            let ev; try { ev = JSON.parse(data); } catch { continue; }
            const t = ev.type;
            if (t === 'response.output_text.delta' && ev.delta) push(chunk({ content: ev.delta }));
            else if (t === 'response.output_item.added' && ev.item && ev.item.type === 'function_call') {
              const i = nextTool++; toolIndex.set(ev.item.id || ev.item.call_id, i);
              push(chunk({ tool_calls: [{ index: i, id: ev.item.call_id, type: 'function', function: { name: ev.item.name, arguments: '' } }] }));
            } else if (t === 'response.function_call_arguments.delta') {
              const i = toolIndex.has(ev.item_id) ? toolIndex.get(ev.item_id) : 0;
              push(chunk({ tool_calls: [{ index: i, function: { arguments: ev.delta || '' } }] }));
            } else if (t === 'response.completed') {
              const u = ev.response && ev.response.usage;
              const usage = u ? { prompt_tokens: u.input_tokens || 0, completion_tokens: u.output_tokens || 0, total_tokens: (u.input_tokens || 0) + (u.output_tokens || 0) } : undefined;
              const fin = toolIndex.size ? 'tool_calls' : 'stop';
              const last = { id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: {}, finish_reason: fin }], usage };
              push(last);
            }
          }
        }
        controller.enqueue(encoder.encode('data: [DONE]\n\n'));
      } catch (e) {
        controller.enqueue(encoder.encode('data: ' + JSON.stringify({ error: String(e && e.message || e) }) + '\n\n'));
      } finally {
        controller.close();
      }
    },
  }), { headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' } });
}

// tiny helper so the SSE builder above reads cleanly
function await0(x) { return x; }

// ---------- the plugin ----------

export function createFlattenProvider(config, opts = {}) {
  const rules = config.rules || {};
  const providerId = config.providerId || 'flatten';
  const byModel = new Map();
  for (const rule of Object.values(rules)) {
    if (rule.enabled === false) continue;
    for (const m of rule.models || []) byModel.set(m, rule);
  }

  return {
    config: async (cfg) => {
      cfg.provider = cfg.provider || {};
      const base = Object.values(rules).find((r) => r.enabled !== false);
      cfg.provider[providerId] = cfg.provider[providerId] || {
        name: 'flatten',
        npm: (base && base.npm) || '@ai-sdk/openai-compatible',
        api: (base && base.upstream) || '',
        models: {},
      };
    },

    provider: {
      id: providerId,
      async models(provider, ctx) {
        // the key lives in config, so models are known without a sign-in step
        const out = {};
        for (const [id, rule] of byModel) {
          out[id] = {
            name: id,
            api: { url: rule.upstream, npm: rule.npm || '@ai-sdk/openai-compatible' },
            reasoning: rule.reasoning !== false,
            tool_call: true,
          };
        }
        return out;
      },
    },

    auth: {
      provider: providerId,
      methods: [],
      loader: async (getAuth) => ({
        baseURL: '',
        apiKey: '',
        async fetch(input, init = {}) {
          const url = typeof input === 'string' ? input : (input && input.url) || '';
          let raw = init.body;
          if (raw == null && input && typeof input.clone === 'function') raw = await input.clone().text();
          const bodyText = typeof raw === 'string' ? raw : raw ? new TextDecoder().decode(raw) : '';
          let body = null;
          try { body = JSON.parse(bodyText); } catch {}

          const model = body && body.model;
          const rule = (model && byModel.get(model)) || rules[config.defaultRule] || Object.values(rules).find((r) => r.enabled !== false);
          if (!rule) throw new Error('flatten: no rule for ' + (model || url));

          const isResponses = Boolean(body && Array.isArray(body.input));
          const isChat = Boolean(body && Array.isArray(body.messages));
          const wanted = rule.protocol || 'auto'; // 'responses' | 'chat' | 'auto'
          const respondsTo = wanted === 'responses' || (wanted === 'auto' && (isResponses || /\/responses\b/.test(url)));
          const origin = String(rule.upstream || '').replace(/\/+$/, '');

          let target;
          let sendBody;
          let translateBack;

          if (isChat && respondsTo) {
            target = origin + '/v1/responses';
            const translated = chatToResponses(body);
            sendBody = { ...translated, input: foldResponses(translated.input, rule) };
            translateBack = true;
          } else if (isChat) {
            target = origin + '/v1/chat/completions';
            sendBody = { ...body, messages: foldChat(body.messages, rule), store: rule.stripStore === false ? body.store : false };
            translateBack = false;
          } else {
            target = origin + '/v1/responses';
            sendBody = isResponses ? { ...body, input: foldResponses(body.input, rule), store: false } : body;
            translateBack = false;
          }

          // model prefix / map
          if (sendBody && typeof sendBody.model === 'string') {
            if (rule.modelMap && typeof rule.modelMap[sendBody.model] === 'string') sendBody.model = rule.modelMap[sendBody.model];
            else if (rule.stripProviderPrefix !== false && sendBody.model.includes('/')) sendBody.model = sendBody.model.split('/').pop();
          }

          const headers = new Headers(init.headers || (input && input.headers) || {});
          headers.delete('authorization'); headers.delete('x-api-key'); headers.delete('content-length');
          headers.set('content-type', 'application/json');
          headers.set('user-agent', rule.ua || DEFAULT_UA);
          if (rule.originator) headers.set('originator', rule.originator);
          if (rule.apiKey) headers.set('authorization', 'Bearer ' + rule.apiKey);
          if (rule.headers) for (const [k, v] of Object.entries(rule.headers)) headers.set(k, v);

          const upstream = await fetch(target, { method: 'POST', headers, body: JSON.stringify(sendBody) });

          if (!translateBack) return upstream;
          const ct = upstream.headers.get('content-type') || '';
          if (ct.includes('text/event-stream')) return responsesSseToChatStream(upstream.body, sendBody.model);
          const json = await upstream.json();
          return new Response(JSON.stringify(responsesToChat(json)), { status: upstream.status, headers: { 'content-type': 'application/json' } });
        },
      }),
    },
  };
}

// magpie 1.x plugin factory (called with (input, options))
export async function FlattenProviderPlugin(input, options) {
  const explicit = options && options.config
    ? (path.isAbsolute(options.config) ? options.config : path.join((input && input.directory) || process.cwd(), options.config))
    : undefined;
  const { path: cfgPath, config } = loadConfig(explicit);
  const log = (m) => { try { input && input.client && input.client.app && input.client.app.log && input.client.app.log({ body: { service: 'flatten', message: m } }); } catch {} };
  log('config: ' + (cfgPath || '(none)') + '; rules: ' + Object.keys(config.rules).join(',') + '; provider: ' + (config.providerId || 'flatten'));
  return createFlattenProvider(config, options || {});
}