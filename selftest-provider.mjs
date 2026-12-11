// Self-test for the flatten provider. No network, no magpie: a fake upstream and
// a fake providers.json. Run: node selftest-provider.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';

import {
  loadSettings,
  readMagpieProvider,
  providersFile,
  foldResponsesInput,
  foldChatMessages,
  chatToResponses,
  responsesToChat,
  responsesSseToChatStream,
  readResponsesSse,
  createFlattenProvider,
  DEFAULTS,
} from './provider.mjs';

let passed = 0;
const pending = [];
const ok = (name, fn) => {
  const done = (err) => {
    if (err) {
      console.log('FAIL ' + name + '\n     ' + ((err && err.message) || err));
      process.exitCode = 1;
    } else {
      passed++;
      console.log('ok  ' + name);
    }
  };
  let r;
  try {
    r = fn();
  } catch (e) {
    return done(e);
  }
  if (r && typeof r.then === 'function') {
    const p = r.then(() => done(), done);
    pending.push(p);
    return p;
  }
  done();
};

const turns = (n) => {
  const input = [];
  for (let i = 0; i < n; i++) {
    input.push({ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'q' + i }] });
    input.push({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'a' + i }] });
  }
  input.push({ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'now' }] });
  return input;
};

const countAssistant = (input) =>
  input.filter((i) => i && i.type === 'message' && i.role === 'assistant').length;

const sse = (events) => {
  const enc = new TextEncoder();
  const text = events.map((e) => 'event: ' + e.type + '\ndata: ' + JSON.stringify(e) + '\n\n').join('') + 'data: [DONE]\n\n';
  return new ReadableStream({
    start(c) { c.enqueue(enc.encode(text)); c.close(); },
  });
};

const doneEvent = (usage) => ({
  type: 'response.completed',
  response: { id: 'resp_1', model: 'gpt-6.1-sol', usage, output: [] },
});

// ---------- settings ----------

ok('settings default', () => {
  const s = loadSettings({});
  assert.equal(s.provider, 'yc');
  assert.equal(s.keepTurns, 20);
  assert.equal(s.foldEnabled, true);
  assert.equal(s.providerId, 'flatten');
});

ok('settings override + clamp', () => {
  const s = loadSettings({ provider: 'go-o', keepTurns: '7', foldEnabled: false, providerId: 'flatten2' });
  assert.equal(s.provider, 'go-o');
  assert.equal(s.keepTurns, 7);
  assert.equal(s.foldEnabled, false);
  assert.equal(s.providerId, 'flatten2');
  assert.equal(loadSettings({ keepTurns: -3 }).keepTurns, 0);
});

// ---------- reading magpie's providers.json ----------

ok('readMagpieProvider reads key, base and models', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'flatten-home-'));
  const dir = path.join(home, '.config', 'magpie');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(providersFile(home), JSON.stringify({
    providers: [{
      id: 'yc',
      name: 'yc',
      key: 'sk-test',
      chat: 'https://api.example.com/v1',
      responses: 'https://api.example.com/v1/',
      models: ['gpt-6.1-sol'],
      pickedFrom: ['gpt-6.1-sol', 'gpt-5.6-sol', 'gone'],
      delisted: ['gone'],
    }],
  }));
  const p = readMagpieProvider('yc', home);
  assert.equal(p.base, 'https://api.example.com/v1');
  assert.equal(p.key, 'sk-test');
  assert.deepEqual(p.models, ['gpt-6.1-sol', 'gpt-5.6-sol']);
  assert.equal(readMagpieProvider('nope', home), null);
  fs.rmSync(home, { recursive: true, force: true });
});

// ---------- folding ----------

ok('fold keeps the last N assistant turns, demotes the rest', () => {
  const input = turns(200);
  const r = foldResponsesInput(input, 20);
  assert.equal(r.total, 200);
  assert.equal(r.folded, 180);
  assert.equal(countAssistant(r.input), 20);
  const firstAssistant = r.input.find((i) => i.role === 'assistant');
  assert.equal(firstAssistant.content[0].text, 'a180');
  const demoted = r.input.filter((i) => i.role === 'user' && i.content[0].text.startsWith('assistant: '));
  assert.equal(demoted.length, 180);
  assert.ok(demoted[0].content[0].text.startsWith('assistant: a0'));
  assert.equal(demoted[0].content[0].type, 'input_text');
  assert.equal(r.input.length, input.length, 'no item is dropped');
});

ok('fold does nothing under the threshold', () => {
  const input = turns(5);
  const r = foldResponsesInput(input, 20);
  assert.equal(r.folded, 0);
  assert.equal(countAssistant(r.input), 5);
});

ok('fold handles string content and chat messages', () => {
  const msgs = [];
  for (let i = 0; i < 10; i++) {
    msgs.push({ role: 'user', content: 'u' + i });
    msgs.push({ role: 'assistant', content: 'a' + i });
  }
  const r = foldChatMessages(msgs, 4);
  assert.equal(r.folded, 6);
  assert.equal(msgs.filter((m) => m.role === 'assistant').length, 10, 'input untouched');
  assert.equal(r.messages.filter((m) => m.role === 'assistant').length, 4);
  assert.equal(r.messages[1].role, 'user');
  assert.equal(r.messages[1].content, 'assistant: a0');
});

// ---------- translation ----------

ok('chatToResponses: system becomes instructions, stream/store forced', () => {
  const out = chatToResponses({
    model: 'flatten/gpt-6.1-sol',
    stream: false,
    store: true,
    max_tokens: 99,
    messages: [
      { role: 'system', content: 'be brief' },
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: 'hello', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'f', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'c1', content: '42' },
    ],
  });
  assert.equal(out.instructions, 'be brief');
  assert.equal(out.stream, true);
  assert.equal(out.store, false);
  assert.equal(out.max_output_tokens, 99);
  assert.equal(out.input[0].role, 'user');
  assert.equal(out.input[1].role, 'assistant');
  assert.equal(out.input[2].type, 'function_call');
  assert.equal(out.input[3].type, 'function_call_output');
});

ok('responsesToChat: text, tools and usage', () => {
  const chat = responsesToChat({
    id: 'resp_9',
    model: 'gpt-6.1-sol',
    usage: { input_tokens: 10, output_tokens: 5 },
    output: [
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'done' }] },
      { type: 'function_call', call_id: 'c1', name: 'f', arguments: '{"a":1}' },
    ],
  }, 'fallback');
  assert.equal(chat.object, 'chat.completion');
  assert.equal(chat.choices[0].message.content, 'done');
  assert.equal(chat.choices[0].finish_reason, 'tool_calls');
  assert.equal(chat.usage.total_tokens, 15);
});

ok('readResponsesSse assembles a non-stream answer', () => {
  const body = [
    'event: response.output_text.delta\ndata: ' + JSON.stringify({ type: 'response.output_text.delta', delta: 'he' }) + '\n\n',
    'event: response.output_text.delta\ndata: ' + JSON.stringify({ type: 'response.output_text.delta', delta: 'y' }) + '\n\n',
    'event: response.completed\ndata: ' + JSON.stringify(doneEvent({ input_tokens: 3, output_tokens: 2 })) + '\n\n',
    'data: [DONE]\n\n',
  ].join('');
  const r = readResponsesSse(body);
  assert.ok(r);
  assert.equal(r.output[0].content[0].text, 'hey');
  assert.equal(responsesToChat(r).choices[0].message.content, 'hey');
});

// ---------- the provider end to end ----------

const fakeProvider = { id: 'yc', name: 'yc', base: 'https://api.example.com/v1', key: 'sk-test', models: ['gpt-6.1-sol'] };

const chatRequest = (assistantTurns) => {
  const messages = [{ role: 'system', content: 'be brief' }];
  for (let i = 0; i < assistantTurns; i++) {
    messages.push({ role: 'user', content: 'q' + i });
    messages.push({ role: 'assistant', content: 'a' + i });
  }
  messages.push({ role: 'user', content: 'now' });
  return JSON.stringify({ model: 'gpt-6.1-sol', messages, stream: true });
};

ok('provider: folds, forces /responses + stream, returns chat SSE', async () => {
  const calls = [];
  const provider = createFlattenProvider({ keepTurns: 20 }, {
    readProvider: () => fakeProvider,
    fetch: async (url, init) => {
      calls.push({ url, body: JSON.parse(init.body), headers: init.headers });
      return new Response(sse([
        { type: 'response.output_text.delta', delta: 'ok' },
        doneEvent({ input_tokens: 1, output_tokens: 1 }),
      ]), { status: 200, headers: { 'content-type': 'text/event-stream' } });
    },
  });
  const loader = await provider.auth.loader();
  const res = await loader.fetch('http://localhost/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer sk-other' },
    body: chatRequest(200),
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://api.example.com/v1/responses');
  assert.equal(calls[0].body.stream, true);
  assert.equal(calls[0].body.store, false);
  assert.equal(calls[0].body.instructions, 'be brief');
  assert.equal(countAssistant(calls[0].body.input), 20);
  assert.equal(calls[0].headers.get('authorization'), 'Bearer sk-test');
  assert.ok(String(calls[0].headers.get('user-agent')).startsWith('codex_cli_rs'));
  const text = await res.text();
  assert.ok(text.includes('"content":"ok"'), text);
  assert.ok(text.includes('[DONE]'));
});

ok('provider: retries with everything folded on session_turn_limit_exceeded', async () => {
  const calls = [];
  const limit = JSON.stringify({
    error: { code: 'session_turn_limit_exceeded', message: '当前会话模型已回复 105 轮，达到上限。' },
  });
  const provider = createFlattenProvider({ keepTurns: 40 }, {
    readProvider: () => fakeProvider,
    fetch: async (url, init) => {
      calls.push(JSON.parse(init.body));
      if (calls.length === 1) {
        return new Response(limit, { status: 400, headers: { 'content-type': 'application/json' } });
      }
      return new Response(sse([doneEvent({ input_tokens: 1, output_tokens: 1 })]), {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });
    },
  });
  const loader = await provider.auth.loader();
  const res = await loader.fetch('http://localhost/v1/chat/completions', {
    method: 'POST',
    body: chatRequest(120),
  });
  assert.equal(calls.length, 2);
  assert.equal(countAssistant(calls[0].input), 40);
  assert.equal(countAssistant(calls[1].input), 0, 'retry folds every assistant turn');
  assert.ok(res.status === 200);
});

ok('provider: a non-stream client still gets a chat.completion', async () => {
  const provider = createFlattenProvider({}, {
    readProvider: () => fakeProvider,
    fetch: async () => new Response(sse([
      { type: 'response.output_text.delta', delta: 'hi' },
      doneEvent({ input_tokens: 2, output_tokens: 1 }),
    ]), { status: 200, headers: { 'content-type': 'text/event-stream' } }),
  });
  const loader = await provider.auth.loader();
  const res = await loader.fetch('http://localhost/v1/chat/completions', {
    method: 'POST',
    body: JSON.stringify({ model: 'gpt-6.1-sol', stream: false, messages: [{ role: 'user', content: 'hi' }] }),
  });
  const json = await res.json();
  assert.equal(json.object, 'chat.completion');
  assert.equal(json.choices[0].message.content, 'hi');
});

ok('provider: no yc provider → a clear error, not a silent empty list', async () => {
  const provider = createFlattenProvider({}, { readProvider: () => null, fetch: async () => new Response('') });
  const loader = await provider.auth.loader();
  await assert.rejects(
    () => loader.fetch('http://localhost/v1/chat/completions', { method: 'POST', body: chatRequest(1) }),
    /no provider "yc" with a key/,
  );
});

ok('provider: models come from magpie, auth is keyless and single', async () => {
  const provider = createFlattenProvider({}, { readProvider: () => fakeProvider });
  const models = await provider.provider.models();
  assert.deepEqual(Object.keys(models), ['gpt-6.1-sol']);
  assert.equal(models['gpt-6.1-sol'].api.url, 'https://api.example.com/v1');
  assert.equal(provider.auth.methods.length, 1);
  assert.equal(provider.auth.methods[0].type, 'api');
  assert.equal(provider.auth.methods[0].keyless, true);
  assert.equal(provider.auth.single, true);
  const authorized = await provider.auth.methods[0].authorize();
  assert.equal(authorized.type, 'success');
  assert.equal(authorized.accountId, 'yc');
});

ok('provider: authorize fails loudly when the key is gone', async () => {
  const provider = createFlattenProvider({}, { readProvider: () => ({ ...fakeProvider, key: '' }) });
  const r = await provider.auth.methods[0].authorize();
  assert.equal(r.type, 'failed');
  assert.ok(r.error.includes('Providers'));
});

ok('provider: sse stream translates deltas and tool calls', async () => {
  const stream = responsesSseToChatStream(sse([
    { type: 'response.output_text.delta', delta: 'A' },
    { type: 'response.output_item.added', item: { id: 'i1', type: 'function_call', call_id: 'c1', name: 'f' } },
    { type: 'response.function_call_arguments.delta', item_id: 'i1', delta: '{"a"' },
    doneEvent({ input_tokens: 1, output_tokens: 1 }),
  ]), 'gpt-6.1-sol');
  const text = await stream.text();
  assert.ok(text.includes('"content":"A"'));
  assert.ok(text.includes('"tool_calls"'));
  assert.ok(text.includes('"finish_reason":"tool_calls"'));
  assert.ok(text.includes('[DONE]'));
});

ok('defaults stay documented', () => {
  assert.equal(DEFAULTS.foldPrefix, 'assistant: ');
  assert.equal(DEFAULTS.provider, 'yc');
});

await Promise.all(pending);
console.log('\n' + passed + ' checks passed' + (process.exitCode ? ', some FAILED' : ''));
