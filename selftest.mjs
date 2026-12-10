// End-to-end self-test with a fake upstream — verifies routing + transform for
// both Responses and Chat Completions, health, disabled-rule, and onlyModels guard.
// No real vendor needed. Run:  node selftest.mjs
import http from 'node:http';
import { startProxy, transformBody, countAssistant } from './proxy.mjs';

let pass = 0, fail = 0;
const ok = (name, cond, extra) => { if (cond) { pass++; console.log('PASS', name); } else { fail++; console.log('FAIL', name, extra ?? ''); } };

// fake upstream: echoes the body it received, records path+headers
let last = {};
const fake = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const raw = Buffer.concat(chunks).toString('utf8');
    let body = null; try { body = JSON.parse(raw); } catch {}
    last = { path: req.url, headers: req.headers, body };
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ echo: body }));
  });
});
await new Promise((r) => fake.listen(0, '127.0.0.1', r));
const fakePort = fake.address().port;

const rules = {
  t1: {
    id: 't1', upstream: `http://127.0.0.1:${fakePort}`, apiKey: 'K1', ua: 'codex_test/1.0',
    originator: 'codex_cli_rs', flattenAssistant: true, assistantPrefix: 'assistant: ',
    stripStore: true, stripProviderPrefix: true, onlyModels: ['gpt-6.1-sol'],
  },
  t2: { id: 't2', enabled: false, upstream: `http://127.0.0.1:${fakePort}` },
};

const { server, port } = await startProxy({ port: 0, rules, defaultRule: 't1' });
const base = `http://127.0.0.1:${port}`;

async function post(path, body) {
  const r = await fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const t = await r.text();
  let j = null; try { j = JSON.parse(t); } catch {}
  return { status: r.status, json: j, raw: t };
}
const buildResp = (n) => { const input = []; for (let i = 1; i <= n; i++) { input.push({ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'q' + i }] }); input.push({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'a' + i }] }); } input.push({ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'go' }] }); return { model: 'yc/gpt-6.1-sol', input, stream: false, store: true }; };

let a = await post('/t1/v1/responses', buildResp(120));
ok('A status 200', a.status === 200, a.status);
ok('A assistant left = 0', countAssistant(a.json.echo, '/v1/responses') === 0);
ok('A user turns prefixed', a.json.echo.input.filter(x => x.role === 'user').length === 241);
ok('A model stripped', a.json.echo.model === 'gpt-6.1-sol', a.json.echo.model);
ok('A store=false', a.json.echo.store === false);
ok('A upstream path /v1/responses', last.path === '/v1/responses', last.path);
ok('A auth header', last.headers.authorization === 'Bearer K1', last.headers.authorization);
ok('A ua header', last.headers['user-agent'] === 'codex_test/1.0', last.headers['user-agent']);
ok('A originator header', last.headers.originator === 'codex_cli_rs');

// B) chat completions: assistant -> user
let b = await post('/t1/v1/chat/completions', { model: 'yc/gpt-6.1-sol', messages: [
  { role: 'user', content: 'q1' }, { role: 'assistant', content: 'a1' }, { role: 'user', content: 'go' } ], store: true });
ok('B status 200', b.status === 200, b.status);
ok('B assistant left = 0', countAssistant(b.json.echo, '/v1/chat/completions') === 0);
ok('B assistant text prefixed', b.json.echo.messages[1].role === 'user' && b.json.echo.messages[1].content.startsWith('assistant: '), b.json.echo.messages[1]);
ok('B upstream path /v1/chat/completions', last.path === '/v1/chat/completions', last.path);

// C) health lists only enabled rules
let c = await fetch(base + '/'); let cj = await c.json();
ok('C health ok', cj.ok === true && Array.isArray(cj.rules) && cj.rules.includes('t1') && !cj.rules.includes('t2'), JSON.stringify(cj));

// D) disabled rule -> 404
let d = await post('/t2/v1/responses', buildResp(1));
ok('D disabled rule 404', d.status === 404, d.status);

// E) onlyModels guard -> 403
let e = await post('/t1/v1/responses', { model: 'not-allowed', input: [], store: true });
ok('E onlyModels guard 403', e.status === 403, e.status);

// unit: transformBody with modelMap + stripProviderPrefix
const u = transformBody({ model: 'alias', input: [] }, { modelMap: { alias: 'real' }, stripProviderPrefix: false, stripStore: true }, '/v1/responses');
ok('F modelMap applies', u.model === 'real', u.model);

server.close(); fake.close();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
