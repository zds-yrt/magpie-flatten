// magpie-flatten — one job: yc's GPT models stop at ~105 assistant turns.
//
// The upstream (api.xingchiapi.com) refuses a request whose history holds more
// than ~105 assistant turns:
//   400 session_turn_limit_exceeded
//   "当前会话模型已回复 105 轮，达到上限…This conversation has reached 105 model turns."
// Folding the older assistant turns into user turns keeps the history intact
// for the model while the upstream counter stays low (verified: 200 folded
// turns → 200 OK).
//
// What this plugin does, in auth.loader().fetch:
//   1. every assistant message older than the last `keepTurns` becomes a user
//      message with the "assistant: " prefix (meaning is kept, role is not);
//   2. the request goes to <base>/responses with stream:true, store:false
//      (the relay refuses /v1/chat/completions and refuses stream:false);
//   3. if the upstream still answers session_turn_limit_exceeded, it retries
//      once with every assistant turn folded;
//   4. Responses SSE is translated back to Chat Completions for magpie.
//
// No sign-in is needed: the key, base URL and model list are read from
// magpie's own providers.json (the `yc` provider). Nothing is copied or stored.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULTS = {
  providerId: 'flatten',
  provider: 'yc',
  keepTurns: 20,
  foldPrefix: 'assistant: ',
  foldEnabled: true,
  ua: 'codex_cli_rs/0.51.0 (Windows 11) terminal',
  originator: 'codex_cli_rs',
};

const TURN_LIMIT_CODE = 'session_turn_limit_exceeded';

export function loadSettings(options = {}) {
  const s = { ...DEFAULTS };
  for (const key of Object.keys(DEFAULTS)) {
    const v = options[key];
    if (v === undefined || v === null || v === '') continue;
    s[key] = v;
  }
  s.keepTurns = Math.max(0, Number(s.keepTurns) || 0);
  s.foldEnabled = s.foldEnabled !== false;
  return s;
}

// ---------- borrowing yc's settings from magpie ----------

export function providersFile(home = os.homedir()) {
  return path.join(home, '.config', 'magpie', 'providers.json');
}

export function readMagpieProvider(id, home = os.homedir()) {
  let json;
  try {
    json = JSON.parse(fs.readFileSync(providersFile(home), 'utf8'));
  } catch {
    return null;
  }
  const p = (json.providers || []).find((x) => x && x.id === id);
  if (!p) return null;
  const base = String(p.responses || p.chat || '').replace(/\/+$/, '');
  const delisted = new Set(p.delisted || []);
  const models = [...new Set([...(p.models || []), ...(p.pickedFrom || [])])]
    .filter((m) => typeof m === 'string' && m && !delisted.has(m));
  return { id: p.id, name: p.name || p.id, base, key: p.key || '', models };
}

// ---------- folding ----------

function demoteText(part, prefix) {
  if (!part || typeof part !== 'object') return part;
  if (part.type === 'output_text' || part.type === 'input_text') {
    return { ...part, type: 'input_text', text: prefix + (part.text || '') };
  }
  return part;
}

// Responses API: input[] of items. Only `type: "message"` items count as turns.
export function foldResponsesInput(input, keepTurns, prefix = DEFAULTS.foldPrefix) {
  if (!Array.isArray(input)) return { input, folded: 0, total: 0 };
  const at = [];
  input.forEach((item, i) => {
    if (item && item.type === 'message' && item.role === 'assistant') at.push(i);
  });
  const total = at.length;
  const foldUntil = Math.max(0, total - keepTurns);
  if (!foldUntil) return { input, folded: 0, total };
  const next = input.slice();
  for (let n = 0; n < foldUntil; n++) {
    const i = at[n];
    const item = next[i];
    const content = Array.isArray(item.content)
      ? item.content.map((p) => demoteText(p, prefix))
      : prefix + String(item.content || '');
    next[i] = { ...item, role: 'user', content };
  }
  return { input: next, folded: foldUntil, total };
}

// Chat Completions: messages[].
export function foldChatMessages(messages, keepTurns, prefix = DEFAULTS.foldPrefix) {
  if (!Array.isArray(messages)) return { messages, folded: 0, total: 0 };
  const at = [];
  messages.forEach((m, i) => {
    if (m && m.role === 'assistant') at.push(i);
  });
  const total = at.length;
  const foldUntil = Math.max(0, total - keepTurns);
  if (!foldUntil) return { messages, folded: 0, total };
  const next = messages.slice();
  for (let n = 0; n < foldUntil; n++) {
    const i = at[n];
    const m = next[i];
    let content = m.content;
    if (typeof content === 'string') content = prefix + content;
    else if (Array.isArray(content)) {
      content = content.map((p) => (p && typeof p.text === 'string' ? { ...p, text: prefix + p.text } : p));
    }
    next[i] = { ...m, role: 'user', content };
  }
  return { messages: next, folded: foldUntil, total };
}

// ---------- Chat Completions -> Responses ----------

function mapToolChoice(tc) {
  if (tc === 'auto' || tc === 'none' || tc === 'required') return tc;
  if (tc && tc.type === 'function' && tc.function && tc.function.name) return { type: 'function', name: tc.function.name };
  return undefined;
}

function partFromChat(p) {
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
    .map((m) => (typeof m.content === 'string'
      ? m.content
      : (m.content || []).map((p) => (p && p.text) || '').join('')))
    .filter(Boolean)
    .join('\n\n');

  const input = [];
  for (const m of messages) {
    if (!m) continue;
    if (m.role === 'system' || m.role === 'developer') continue;
    if (m.role === 'user') {
      const content = typeof m.content === 'string'
        ? [{ type: 'input_text', text: m.content }]
        : (m.content || []).map(partFromChat);
      input.push({ type: 'message', role: 'user', content });
    } else if (m.role === 'assistant') {
      const hasText = typeof m.content === 'string'
        ? m.content.length > 0
        : Array.isArray(m.content) && m.content.length > 0;
      if (hasText) {
        const content = typeof m.content === 'string'
          ? [{ type: 'input_text', text: m.content }]
          : m.content.map((p) => ({ type: 'input_text', text: (p && p.text) || '' }));
        input.push({ type: 'message', role: 'assistant', content });
      }
      for (const tc of m.tool_calls || []) {
        input.push({
          type: 'function_call',
          call_id: tc.id,
          name: tc.function && tc.function.name,
          arguments: (tc.function && tc.function.arguments) || '{}',
        });
      }
    } else if (m.role === 'tool') {
      input.push({
        type: 'function_call_output',
        call_id: m.tool_call_id,
        output: typeof m.content === 'string' ? m.content : JSON.stringify(m.content),
      });
    }
  }

  const out = { model: body.model, input, stream: true, store: false };
  if (instructions) out.instructions = instructions;
  const max = body.max_completion_tokens ?? body.max_tokens;
  if (typeof max === 'number') out.max_output_tokens = max;
  if (typeof body.temperature === 'number') out.temperature = body.temperature;
  if (typeof body.top_p === 'number') out.top_p = body.top_p;
  if (Array.isArray(body.tools)) {
    out.tools = body.tools
      .filter((t) => t && t.type === 'function' && t.function)
      .map((t) => ({
        type: 'function',
        name: t.function.name,
        description: t.function.description,
        parameters: t.function.parameters,
      }));
  }
  const choice = mapToolChoice(body.tool_choice);
  if (choice) out.tool_choice = choice;
  return out;
}

// ---------- Responses -> Chat Completions ----------

export function responsesToChat(json, model) {
  const msg = { role: 'assistant', content: '' };
  const toolCalls = [];
  for (const item of json.output || []) {
    if (!item) continue;
    if (item.type === 'message') {
      msg.content = (item.content || []).map((p) => (p && (p.text || p.output_text)) || '').join('');
    } else if (item.type === 'function_call') {
      toolCalls.push({
        id: item.call_id,
        type: 'function',
        function: { name: item.name, arguments: item.arguments || '{}' },
      });
    }
  }
  if (toolCalls.length) msg.tool_calls = toolCalls;
  const usage = json.usage
    ? {
        prompt_tokens: json.usage.input_tokens || 0,
        completion_tokens: json.usage.output_tokens || 0,
        total_tokens: (json.usage.input_tokens || 0) + (json.usage.output_tokens || 0),
      }
    : undefined;
  return {
    id: json.id || 'chatcmpl-' + Date.now(),
    object: 'chat.completion',
    created: json.created_at || Math.floor(Date.now() / 1000),
    model: json.model || model,
    choices: [{ index: 0, message: msg, finish_reason: toolCalls.length ? 'tool_calls' : 'stop' }],
    usage,
  };
}

export function responsesSseToChatStream(upstreamBody, model) {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  const id = 'chatcmpl-' + Date.now();
  const created = Math.floor(Date.now() / 1000);
  const toolIndex = new Map();
  let nextTool = 0;
  let buffer = '';
  const chunk = (delta, finish, usage) => ({
    id,
    object: 'chat.completion.chunk',
    created,
    model,
    choices: [{ index: 0, delta, finish_reason: finish || null }],
    ...(usage ? { usage } : {}),
  });
  return new Response(new ReadableStream({
    async start(controller) {
      const push = (obj) => controller.enqueue(encoder.encode('data: ' + JSON.stringify(obj) + '\n\n'));
      const reader = upstreamBody.getReader();
      try {
        push(chunk({ role: 'assistant' }, null));
        for (;;) {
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
            let ev;
            try { ev = JSON.parse(data); } catch { continue; }
            const t = ev.type;
            if (t === 'response.output_text.delta' && ev.delta) push(chunk({ content: ev.delta }));
            else if (t === 'response.output_item.added' && ev.item && ev.item.type === 'function_call') {
              const i = nextTool++;
              toolIndex.set(ev.item.id || ev.item.call_id, i);
              push(chunk({
                tool_calls: [{
                  index: i,
                  id: ev.item.call_id,
                  type: 'function',
                  function: { name: ev.item.name, arguments: '' },
                }],
              }));
            } else if (t === 'response.function_call_arguments.delta') {
              const i = toolIndex.has(ev.item_id) ? toolIndex.get(ev.item_id) : 0;
              push(chunk({ tool_calls: [{ index: i, function: { arguments: ev.delta || '' } }] }));
            } else if (t === 'response.completed') {
              const u = ev.response && ev.response.usage;
              const usage = u
                ? {
                    prompt_tokens: u.input_tokens || 0,
                    completion_tokens: u.output_tokens || 0,
                    total_tokens: (u.input_tokens || 0) + (u.output_tokens || 0),
                  }
                : undefined;
              push(chunk({}, toolIndex.size ? 'tool_calls' : 'stop', usage));
            }
          }
        }
        controller.enqueue(encoder.encode('data: [DONE]\n\n'));
      } catch (e) {
        controller.enqueue(encoder.encode('data: ' + JSON.stringify({ error: { message: String((e && e.message) || e) } }) + '\n\n'));
      } finally {
        controller.close();
      }
    },
  }), { headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' } });
}

// Reads a whole Responses SSE body into one response object (for non-stream clients).
export function readResponsesSse(text) {
  let final = null;
  let textOut = '';
  for (const block of String(text).split('\n\n')) {
    let data = '';
    for (const line of block.split('\n')) {
      const s = line.trim();
      if (s.startsWith('data:')) data += s.slice(5).trim();
    }
    if (!data || data === '[DONE]') continue;
    let ev;
    try { ev = JSON.parse(data); } catch { continue; }
    if (ev.type === 'response.output_text.delta' && ev.delta) textOut += ev.delta;
    if (ev.type === 'response.completed' && ev.response) final = ev.response;
  }
  if (!final) return null;
  if (textOut && !(final.output || []).some((o) => o && o.type === 'message')) {
    final = { ...final, output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: textOut }] }] };
  }
  return final;
}

// ---------- the provider ----------

export function createFlattenProvider(settings, deps = {}) {
  const s = { ...DEFAULTS, ...settings };
  const log = deps.log || (() => {});
  const readProvider = deps.readProvider || readMagpieProvider;
  const fetchImpl = deps.fetch || ((...a) => fetch(...a));

  let cached = null;
  let cachedAt = 0;
  const target = (force) => {
    if (!force && cached && Date.now() - cachedAt < 30_000) return cached;
    cached = readProvider(s.provider) || null;
    cachedAt = Date.now();
    return cached;
  };

  const models = () => {
    const p = target(false);
    const ids = p && p.models && p.models.length ? p.models : [];
    return ids;
  };

  const fold = (body, keep) => {
    if (s.foldEnabled === false) return { body, folded: 0, total: 0 };
    if (Array.isArray(body.input)) {
      const r = foldResponsesInput(body.input, keep, s.foldPrefix);
      return { body: { ...body, input: r.input }, folded: r.folded, total: r.total };
    }
    if (Array.isArray(body.messages)) {
      const r = foldChatMessages(body.messages, keep, s.foldPrefix);
      return { body: { ...body, messages: r.messages }, folded: r.folded, total: r.total };
    }
    return { body, folded: 0, total: 0 };
  };

  async function forward(body, p, keep) {
    const isChat = Array.isArray(body.messages);
    let send = isChat ? chatToResponses(body) : { ...body };
    const folded = fold(send, keep);
    send = folded.body;
    send.stream = true;
    send.store = false;
    if (typeof send.model === 'string' && send.model.includes('/')) send.model = send.model.split('/').pop();

    const base = String(p.base || '').replace(/\/+$/, '');
    const url = base + '/responses';
    const headers = new Headers({
      'content-type': 'application/json',
      accept: 'text/event-stream',
      authorization: 'Bearer ' + p.key,
      'user-agent': s.ua,
      originator: s.originator,
    });
    const res = await fetchImpl(url, { method: 'POST', headers, body: JSON.stringify(send) });
    return { res, isChat, folded: folded.folded, total: folded.total, model: send.model };
  }

  async function handle(input, init = {}) {
    let raw = init.body;
    if (raw == null && input && typeof input.clone === 'function') raw = await input.clone().text();
    const text = typeof raw === 'string' ? raw : raw ? new TextDecoder().decode(raw) : '';
    let body = null;
    try { body = JSON.parse(text); } catch { body = null; }

    const p = target(true);
    if (!p || !p.base || !p.key) {
      throw new Error(
        'flatten: magpie has no provider "' + s.provider + '" with a key. ' +
        'Add it under Providers (or set the plugin option "provider"), then try again.'
      );
    }

    const wantsStream = body ? body.stream !== false : true;
    let out = await forward(body || {}, p, s.keepTurns);

    if (out.res.status === 400) {
      const errText = await out.res.clone().text().catch(() => '');
      if (errText.includes(TURN_LIMIT_CODE)) {
        log('turn limit hit at ' + out.total + ' assistant turns; folding all and retrying');
        out = await forward(body || {}, p, 0);
      }
    }

    const { res, isChat, folded, model } = out;
    if (!isChat) return res;

    const ct = res.headers.get('content-type') || '';
    if (wantsStream) {
      if (ct.includes('text/event-stream')) return responsesSseToChatStream(res.body, model);
      const json = await res.json().catch(() => null);
      if (!json) return res;
      return new Response(JSON.stringify(responsesToChat(json, model)), {
        status: res.status,
        headers: { 'content-type': 'application/json' },
      });
    }

    // A non-stream client, but the relay only streams: assemble the answer.
    if (ct.includes('text/event-stream')) {
      const sse = await res.text();
      const done = readResponsesSse(sse);
      if (!done) return new Response(sse, { status: res.status, headers: { 'content-type': ct } });
      return new Response(JSON.stringify(responsesToChat(done, model)), {
        status: res.status,
        headers: { 'content-type': 'application/json' },
      });
    }
    const json = await res.json().catch(() => null);
    if (!json) return res;
    return new Response(JSON.stringify(responsesToChat(json, model)), {
      status: res.status,
      headers: { 'content-type': 'application/json' },
    });
  }

  return {
    config: async (cfg) => {
      cfg.provider = cfg.provider || {};
      const p = target(false);
      const base = (p && p.base) || '';
      cfg.provider[s.providerId] = cfg.provider[s.providerId] || {
        name: 'flatten',
        npm: '@ai-sdk/openai-compatible',
        api: base,
        models: {},
      };
    },

    provider: {
      id: s.providerId,
      async models() {
        const p = target(true);
        const out = {};
        const list = (p && p.models) || [];
        for (const id of list) {
          out[id] = {
            name: id,
            api: { url: (p && p.base) || '', npm: '@ai-sdk/openai-compatible' },
            reasoning: true,
            tool_call: true,
          };
        }
        return out;
      },
    },

    auth: {
      provider: s.providerId,
      single: true,
      methods: [{
        type: 'api',
        keyless: true,
        label: '无需登录（用 magpie 里 ' + s.provider + ' 的密钥）',
        labels: {
          zh: '无需登录（用 magpie 里 ' + s.provider + ' 的密钥）',
          'zh-TW': '無需登入（用 magpie 裡 ' + s.provider + ' 的金鑰）',
          en: 'No sign-in (uses the ' + s.provider + ' key in magpie)',
        },
        authorize: async () => {
          const p = target(true);
          if (!p || !p.key) {
            return {
              type: 'failed',
              error: 'magpie has no provider "' + s.provider + '" with a key. Add it under Providers first.',
            };
          }
          return { type: 'success', key: 'magpie-flatten', accountId: p.id };
        },
      }],
      loader: async () => ({
        baseURL: '',
        apiKey: '',
        fetch: handle,
      }),
    },
  };
}

// magpie plugin entry point
export async function FlattenProviderPlugin(input, options = {}) {
  const settings = loadSettings(options);
  const log = (m) => {
    try {
      input && input.client && input.client.app && input.client.app.log({ body: { service: 'flatten', message: m } });
    } catch {}
  };
  const p = readMagpieProvider(settings.provider);
  log('provider=' + settings.provider + ' base=' + ((p && p.base) || '(none)') +
      ' models=' + ((p && p.models.length) || 0) + ' keepTurns=' + settings.keepTurns);
  return createFlattenProvider(settings, { log });
}
