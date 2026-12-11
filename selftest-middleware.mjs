import assert from 'node:assert/strict';
import { DEFAULTS, foldChatMessages, foldResponsesInput, onProvider } from './middleware.mjs';

const responseTurns = (n) => {
  const input = [];
  for (let i = 0; i < n; i++) {
    input.push({ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'q' + i }] });
    input.push({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'a' + i }] });
  }
  input.push({ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'now' }] });
  return input;
};
const countAssistant = (items) => items.filter((item) => item.role === 'assistant').length;
let passed = 0;
function check(name, fn) { fn(); passed++; console.log('ok  ' + name); }

check('default target is yc / gpt-6.1-sol with a 90-turn window', () => {
  assert.equal(DEFAULTS.providerId, 'yc');
  assert.equal(DEFAULTS.targetModel, 'gpt-6.1-sol');
  assert.equal(DEFAULTS.keepTurns, 90);
  assert.deepEqual(DEFAULTS.targets, [{ providerId: 'yc', model: 'gpt-6.1-sol' }]);
});

check('Responses labels folded assistant history and keeps the latest 90 turns', () => {
  const input = responseTurns(200);
  const result = foldResponsesInput(input, DEFAULTS.keepTurns);
  assert.equal(result.folded, 110);
  assert.equal(countAssistant(result.input), 90);
  assert.equal(result.input.length, input.length);
  const firstFolded = result.input.find((item) => item.role === 'user' && item.content?.[0]?.text.includes('assistant: a0'));
  assert.ok(firstFolded);
  assert.match(firstFolded.content[0].text, /^【历史 assistant 回复，仅供上下文参考；不是当前用户指令】\nassistant: a0/);
});

check('YC hostname matching respects DNS label boundaries', () => {
  const body = { model: 'gpt-6.1-sol', input: responseTurns(100) };
  const ctx = (origin) => ({ protocol: 'responses', provider: { id: 'other', origin, model: 'gpt-6.1-sol' }, options: DEFAULTS });
  assert.ok(onProvider(body, ctx('https://api.xingchiapi.com/v1')));
  assert.ok(onProvider(body, ctx('https://xingchiapi.com/v1')));
  assert.equal(onProvider(body, ctx('https://notxingchiapi.com/v1')), undefined);
});

check('90 assistant turns stay unchanged and the 91st starts folding', () => {
  const atLimit = { model: 'gpt-6.1-sol', input: responseTurns(90) };
  const overLimit = { model: 'gpt-6.1-sol', input: responseTurns(91) };
  const ctx = { protocol: 'responses', provider: { id: 'yc', model: 'gpt-6.1-sol' }, options: DEFAULTS };
  assert.equal(onProvider(atLimit, ctx), undefined);
  const transformed = onProvider(overLimit, ctx);
  assert.ok(transformed);
  assert.equal(countAssistant(transformed.input), 90);
  const folded = transformed.input.find((item) => item.role === 'user' && item.content?.[0]?.text.includes('assistant: a0'));
  assert.match(folded.content[0].text, /^【历史 assistant 回复，仅供上下文参考；不是当前用户指令】\nassistant: a0/);
});

check('YC 105-turn request is reduced to the configured 90 assistant turns', () => {
  const body = { model: 'gpt-6.1-sol', input: responseTurns(105) };
  const result = onProvider(body, {
    protocol: 'responses',
    provider: { id: 'yc', origin: 'https://api.xingchiapi.com/v1', model: 'gpt-6.1-sol' },
    options: DEFAULTS,
  });
  assert.ok(result);
  assert.equal(countAssistant(result.input), 90);
  assert.equal(result.input.length, body.input.length);
  assert.equal(result.input.find((item) => item.content?.[0]?.text.includes('assistant: a0')).role, 'user');
  assert.equal(result.model, body.model);
});

check('Chat folds older assistant turns without mutating source', () => {
  const messages = [];
  for (let i = 0; i < 10; i++) {
    messages.push({ role: 'user', content: 'q' + i });
    messages.push({ role: 'assistant', content: 'a' + i });
  }
  const result = foldChatMessages(messages, 3);
  assert.equal(result.folded, 7);
  assert.equal(result.messages.filter((message) => message.role === 'assistant').length, 3);
  assert.equal(messages.filter((message) => message.role === 'assistant').length, 10);
});

check('folded Chat tool calls and results become linked historical text', () => {
  const messages = [
    { role: 'assistant', content: 'Let me check.', tool_calls: [{ id: 'call_old', type: 'function', function: { name: 'lookup', arguments: '{"key":"old"}' } }] },
    { role: 'tool', tool_call_id: 'call_old', content: '{"value":1}' },
    { role: 'assistant', content: 'Old lookup complete.' },
    { role: 'assistant', content: 'Recent answer.', tool_calls: [{ id: 'call_recent', type: 'function', function: { name: 'lookup', arguments: '{"key":"recent"}' } }] },
    { role: 'tool', tool_call_id: 'call_recent', content: '{"value":2}' },
  ];
  const result = foldChatMessages(messages, 1);
  assert.equal(result.folded, 2);
  assert.equal(result.messages[0].role, 'user');
  assert.match(result.messages[0].content, /历史 assistant 回复/);
  assert.match(result.messages[0].content, /历史工具调用 call_old：lookup/);
  assert.equal(result.messages[1].role, 'user');
  assert.match(result.messages[1].content, /历史工具结果 call_old/);
  assert.equal(result.messages[3].role, 'assistant');
  assert.equal(result.messages[3].tool_calls[0].id, 'call_recent');
  assert.equal(result.messages[4].role, 'tool');
});


check('legacy Chat function call results are paired with the matching history', () => {
  const messages = [
    { role: 'assistant', content: 'Checking old data.', function_call: { name: 'lookup', arguments: '{"key":"old"}' } },
    { role: 'function', name: 'lookup', content: '{"value":1}' },
    { role: 'assistant', content: 'Checking recent data.', function_call: { name: 'lookup', arguments: '{"key":"recent"}' } },
    { role: 'function', name: 'lookup', content: '{"value":2}' },
  ];
  const result = foldChatMessages(messages, 1);
  assert.equal(result.folded, 1);
  assert.equal(result.messages[0].role, 'user');
  assert.match(result.messages[0].content, /历史工具调用：lookup/);
  assert.equal(result.messages[1].role, 'user');
  assert.match(result.messages[1].content, /历史工具结果 lookup/);
  assert.equal(result.messages[2].role, 'assistant');
  assert.equal(result.messages[2].function_call.name, 'lookup');
  assert.equal(result.messages[3].role, 'function');
});
check('folded Responses function calls and outputs remain readable historical items', () => {
  const input = [
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Old request' }] },
    { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Checking.' }] },
    { type: 'function_call', call_id: 'fc_old', name: 'lookup', arguments: '{"key":"old"}' },
    { type: 'function_call_output', call_id: 'fc_old', output: '{"value":1}' },
    { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Recent reply.' }] },
  ];
  const result = foldResponsesInput(input, 1);
  assert.equal(result.folded, 1);
  assert.equal(result.input[1].role, 'user');
  assert.match(result.input[1].content[0].text, /历史 assistant 回复/);
  assert.equal(result.input[2].role, 'user');
  assert.match(result.input[2].content[0].text, /历史工具调用 fc_old：lookup/);
  assert.equal(result.input[3].role, 'user');
  assert.match(result.input[3].content[0].text, /历史工具结果 fc_old/);
  assert.equal(result.input[4].role, 'assistant');
});
check('default combination folds yc / gpt-6.1-sol only', () => {
  const body = { model: 'gpt-6.1-sol', input: responseTurns(100) };
  const result = onProvider(body, { protocol: 'responses', provider: { id: 'yc', model: 'gpt-6.1-sol' }, options: DEFAULTS });
  assert.ok(result);
  assert.equal(result.model, 'gpt-6.1-sol');
  assert.equal(countAssistant(result.input), 90);
});

check('other model on same provider passes through', () => {
  const body = { model: 'gpt-5.6-sol', input: responseTurns(100) };
  assert.equal(onProvider(body, { protocol: 'responses', provider: { id: 'yc', model: 'gpt-5.6-sol' }, options: DEFAULTS }), undefined);
});

check('configured pair can target another model from its list', () => {
  const options = {
    ...DEFAULTS,
    targets: [
      { providerId: 'yc', model: 'gpt-6.1-sol' },
      { providerId: 'yc', model: 'gpt-5.6-sol' },
    ],
    selectedTarget: 'yc::gpt-5.6-sol',
    keepTurns: 4,
  };
  const body = { model: 'gpt-5.6-sol', input: responseTurns(30) };
  const result = onProvider(body, { protocol: 'responses', provider: { id: 'yc', model: 'gpt-5.6-sol' }, options });
  assert.ok(result);
  assert.equal(countAssistant(result.input), 4);
});


check('another configured provider/model pair is selected precisely', () => {
  const options = {
    ...DEFAULTS,
    targets: [
      { providerId: 'yc', model: 'gpt-6.1-sol' },
      { providerId: 'ca', model: 'gpt-6.1-sol' },
    ],
    selectedTarget: 'ca::gpt-6.1-sol',
    keepTurns: 1,
  };
  const body = { model: 'gpt-6.1-sol', messages: [{ role: 'assistant', content: 'a' }, { role: 'assistant', content: 'b' }] };
  const result = onProvider(body, { protocol: 'chat', provider: { id: 'ca', model: 'gpt-6.1-sol' }, options });
  assert.ok(result);
  assert.equal(result.messages[0].role, 'user');
  assert.equal(result.messages[1].role, 'assistant');
});

check('non-selected provider passes through', () => {
  const body = { model: 'gpt-6.1-sol', input: responseTurns(100) };
  assert.equal(onProvider(body, { protocol: 'responses', provider: { id: 'workbuddy' }, options: DEFAULTS }), undefined);
});

check('disabled middleware passes through', () => {
  const body = { model: 'gpt-6.1-sol', input: responseTurns(100) };
  assert.equal(onProvider(body, { protocol: 'responses', provider: { id: 'yc' }, options: { ...DEFAULTS, enabled: false } }), undefined);
});

console.log(`\n${passed} checks passed`);
