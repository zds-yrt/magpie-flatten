// End-to-end self-test for the provider-plugin edition, against a local fake upstream.
// Verifies: config()/provider.models(), chat->responses translation + fold, native
// responses passthrough + fold, SSE translation, and header injection. No magpie needed.
import http from 'node:http';
import { createFlattenProvider, FlattenProviderPlugin, chatToResponses, responsesToChat, countAssistantItems } from './provider.mjs';

let pass = 0, fail = 0;
const ok = (n, c, x) => { if (c) { pass++; console.log('PASS', n); } else { fail++; console.log('FAIL', n, x ?? ''); } };

let last = {};
const fake = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    let body = null; try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch {}
    last = { path: req.url, headers: req.headers, body };
    if (body && body.stream) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const ev = (o) => res.write('event: ' + o.type + '\ndata: ' + JSON.stringify(o) + '\n\n');
      ev({ type: 'response.created', response: { id: 'r1' } });
      ev({ type: 'response.output_text.delta', delta: 'PON' });
      ev({ type: 'response.output_text.delta', delta: 'G' });
      ev({ type: 'response.completed', response: { usage: { input_tokens: 3, output_tokens: 2 } } });
      res.end();
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      id: 'resp_test', object: 'response', model: body && body.model, created_at: 1,
      output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'PONG' }] }],
      usage: { input_tokens: 1, output_tokens: 1 },
    }));
  });
});
await new Promise((r) => fake.listen(0, '127.0.0.1', r));
const fakePort = fake.address().port;

const cfg = {
  providerId: 'flatten', defaultRule: 't1',
  rules: {
    t1: {
      id: 't1', upstream: `http://127.0.0.1:${fakePort}`, apiKey: 'K1', ua: 'codex_test/1.0',
      originator: 'codex_cli_rs', models: ['gpt-6.1-sol'], protocol: 'responses',
      flattenAssistant: true, assistantPrefix: 'assistant: ', stripStore: true, stripProviderPrefix: true,
    },
  },
};
const plugin = createFlattenProvider(cfg);

// config() + provider.models()
const cfgOut = {};
await plugin.config(cfgOut);
ok('config sets provider entry', cfgOut.provider && cfgOut.provider.flatten && cfgOut.provider.flatten.npm === '@ai-sdk/openai-compatible', JSON.stringify(cfgOut.provider));
const models = await plugin.provider.models({ models: {} }, { auth: { type: 'api', key: 'k' } });
ok('provider.models lists model', models['gpt-6.1-sol'] && models['gpt-6.1-sol'].api.url === cfg.rules.t1.upstream);

const loaded = await plugin.auth.loader(async () => ({ type: 'api', key: 'k' }));
ok('loader returns fetch', typeof loaded.fetch === 'function');

const mkChat = (n, stream) => {
  const messages = [];
  for (let i = 1; i <= n; i++) { messages.push({ role: 'user', content: 'q' + i }); messages.push({ role: 'assistant', content: 'a' + i }); }
  messages.push({ role: 'user', content: 'go' });
  return { model: 'yc/gpt-6.1-sol', messages, stream: !!stream };
};

// A) chat in -> responses translated + folded -> chat out
let rA = await loaded.fetch('https://up/v1/chat/completions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(mkChat(120, false)) });
let jA = await rA.json();
ok('A upstream got /v1/responses', last.path === '/v1/responses', last.path);
ok('A folded to 0 assistant', countAssistantItems(last.body, 'responses') === 0, countAssistantItems(last.body, 'responses'));
ok('A model stripped', last.body.model === 'gpt-6.1-sol', last.body.model);
ok('A store false', last.body.store === false);
ok('A auth header', last.headers.authorization === 'Bearer K1', last.headers.authorization);
ok('A ua header', last.headers['user-agent'] === 'codex_test/1.0', last.headers['user-agent']);
ok('A originator', last.headers.originator === 'codex_cli_rs');
ok('A chat out content PONG', jA.choices && jA.choices[0].message.content === 'PONG', JSON.stringify(jA.choices));

// B) native responses in -> folded + passthrough
function mkResp(n) { const input = []; for (let i = 1; i <= n; i++) { input.push({ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'q' + i }] }); input.push({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'a' + i }] }); } input.push({ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'go' }] }); return { model: 'gpt-6.1-sol', input, stream: false, store: true }; }
let rB = await loaded.fetch('https://up/v1/responses', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(mkResp(120)) });
let jB = await rB.json();
ok('B folded to 0 assistant', countAssistantItems(last.body, 'responses') === 0);
ok('B passthrough responses object', jB.object === 'response', jB.object);

// C) streaming chat -> SSE translated
let rC = await loaded.fetch('https://up/v1/chat/completions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(mkChat(3, true)) });
let tC = await rC.text();
ok('C SSE has chat chunk content', /"content":"PON"/.test(tC) && /"content":"G"/.test(tC), tC.slice(0, 200));
ok('C SSE ends with DONE', /\[DONE\]/.test(tC));

// D) pure translators
const tr = chatToResponses({ model: 'm', messages: [{ role: 'system', content: 'SYS' }, { role: 'user', content: 'hi' }], tools: [{ type: 'function', function: { name: 'f', parameters: { type: 'object' } } }] });
ok('D instructions from system', tr.instructions === 'SYS', tr.instructions);
ok('D tools mapped', tr.tools && tr.tools[0].name === 'f');
const back = responsesToChat({ id: 'x', model: 'm', output: [{ type: 'message', content: [{ type: 'output_text', text: 'hi' }] }] });
ok('D responsesToChat text', back.choices[0].message.content === 'hi');

// E) factory reads a config file
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const tmp = path.join(os.tmpdir(), 'flatten-cfg-' + Date.now() + '.json');
fs.writeFileSync(tmp, JSON.stringify(cfg));
const plug2 = await FlattenProviderPlugin({ directory: process.cwd(), client: { app: { log() {} } } }, { config: tmp });
ok('E factory loaded config', plug2 && typeof plug2.auth.loader === 'function');
fs.unlinkSync(tmp);

fake.close();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);