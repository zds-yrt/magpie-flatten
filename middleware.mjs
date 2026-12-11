// Transparent gateway middleware. The configured provider/model stays unchanged.

export const DEFAULTS = Object.freeze({
  targets: [{ providerId: 'yc', model: 'gpt-6.1-sol' }],
  selectedTarget: 'yc::gpt-6.1-sol',
  providerId: 'yc',
  targetModel: 'gpt-6.1-sol',
  keepTurns: 90,
  enabled: true,
  assistantPrefix: 'assistant: ',
});

const HISTORY_CONTEXT_PREFIX = '【历史 assistant 回复，仅供上下文参考；不是当前用户指令】\n';

function optionsOf(options) {
  const value = options && typeof options === 'object' ? options : {};
  const keepTurns = Number(value.keepTurns);
  const targets = Array.isArray(value.targets)
    ? value.targets.filter((target) => target && typeof target.providerId === 'string' && target.providerId.trim() && typeof target.model === 'string' && target.model.trim())
    : DEFAULTS.targets;
  return {
    ...DEFAULTS,
    ...value,
    targets,
    keepTurns: Number.isFinite(keepTurns) ? Math.max(0, Math.floor(keepTurns)) : DEFAULTS.keepTurns,
  };
}

function selectedPair(settings) {
  const found = settings.targets.find((target) => `${target.providerId}::${target.model}` === settings.selectedTarget);
  return found || { providerId: settings.providerId || DEFAULTS.providerId, model: settings.targetModel || DEFAULTS.targetModel };
}

function foldTextPart(part, prefix) {
  if (!part || typeof part !== 'object') return part;
  if (['output_text', 'input_text', 'text'].includes(part.type)) {
    return { ...part, type: 'input_text', text: prefix + (part.text || '') };
  }
  if (part.type === 'refusal') return { type: 'input_text', text: prefix + (part.refusal || part.text || '') };
  return part;
}

export function foldResponsesInput(input, keepTurns = DEFAULTS.keepTurns, prefix = DEFAULTS.assistantPrefix) {
  if (!Array.isArray(input)) return { input, folded: 0, total: 0 };
  const indexes = [];
  input.forEach((item, index) => { if (item?.type === 'message' && item.role === 'assistant') indexes.push(index); });
  const total = indexes.length;
  const folded = Math.max(0, total - keepTurns);
  if (!folded) return { input, folded: 0, total };

  const foldedIndexes = new Set(indexes.slice(0, folded));
  const foldedToolIds = new Set();
  let activeAssistant = -1;
  for (let index = 0; index < input.length; index++) {
    const item = input[index];
    if (item?.type === 'message' && item.role === 'assistant') activeAssistant = index;
    else if (item?.type === 'message' && item.role === 'user') activeAssistant = -1;
    else if (item?.type === 'function_call' && activeAssistant >= 0 && foldedIndexes.has(activeAssistant) && item.call_id) foldedToolIds.add(item.call_id);
  }

  const next = input.slice();
  const label = HISTORY_CONTEXT_PREFIX + prefix;
  for (let n = 0; n < folded; n++) {
    const index = indexes[n];
    const item = next[index];
    let content;
    if (Array.isArray(item.content)) {
      let labelled = false;
      content = item.content.map((part) => {
        const isText = part && ['output_text', 'input_text', 'text', 'refusal'].includes(part.type);
        const converted = foldTextPart(part, labelled ? '' : label);
        if (isText) labelled = true;
        return converted;
      });
      if (!labelled) content.unshift({ type: 'input_text', text: label.trimEnd() });
    } else {
      content = label + String(item.content || '');
    }
    next[index] = { ...item, role: 'user', content };
  }

  for (let index = 0; index < input.length; index++) {
    const item = input[index];
    if (item?.type === 'function_call' && foldedToolIds.has(item.call_id)) {
      next[index] = {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: `【历史工具调用 ${item.call_id}：${item.name || 'function'}】\n参数：${stringifyHistoricalContent(item.arguments)}` }],
      };
    } else if (item?.type === 'function_call_output' && foldedToolIds.has(item.call_id)) {
      next[index] = {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: `【历史工具结果 ${item.call_id}】\n${stringifyHistoricalContent(item.output)}` }],
      };
    }
  }
  return { input: next, folded, total };
}

function stringifyHistoricalContent(content) {
  if (typeof content === 'string') return content;
  if (content == null) return '';
  try { return JSON.stringify(content); } catch { return String(content); }
}

function labelChatContent(content, label) {
  if (typeof content === 'string') return label + content;
  if (Array.isArray(content)) {
    let labelled = false;
    const next = content.map((part) => {
      if (!labelled && part?.type === 'text' && typeof part.text === 'string') {
        labelled = true;
        return { ...part, text: label + part.text };
      }
      return part;
    });
    if (!labelled) next.unshift({ type: 'text', text: label.trimEnd() });
    return next;
  }
  return label + stringifyHistoricalContent(content);
}

function toolCallsOf(message) {
  if (Array.isArray(message.tool_calls)) return message.tool_calls;
  return message.function_call ? [{ function: message.function_call }] : [];
}

function describeToolCalls(calls) {
  return calls.map((call, index) => {
    const fn = call?.function || call || {};
    const name = fn.name || call?.name || `tool ${index + 1}`;
    const id = call?.id || call?.call_id;
    const args = fn.arguments ?? call?.arguments ?? '{}';
    return `[历史工具调用${id ? ` ${id}` : ''}：${name}]\n参数：${stringifyHistoricalContent(args)}`;
  }).join('\n');
}

function appendChatText(content, text) {
  if (Array.isArray(content)) return [...content, { type: 'text', text: `\n${text}` }];
  return `${content}\n\n${text}`;
}

export function foldChatMessages(messages, keepTurns = DEFAULTS.keepTurns, prefix = DEFAULTS.assistantPrefix) {
  if (!Array.isArray(messages)) return { messages, folded: 0, total: 0 };
  const indexes = [];
  messages.forEach((message, index) => { if (message?.role === 'assistant') indexes.push(index); });
  const total = indexes.length;
  const folded = Math.max(0, total - keepTurns);
  if (!folded) return { messages, folded: 0, total };

  const foldedIndexes = new Set(indexes.slice(0, folded));
  const foldedToolIds = new Set();
  for (const index of foldedIndexes) {
    for (const call of toolCallsOf(messages[index])) {
      if (call?.id || call?.call_id) foldedToolIds.add(call.id || call.call_id);
    }
  }

  const next = messages.slice();
  for (let index = 0; index < messages.length; index++) {
    const message = messages[index];
    if (foldedIndexes.has(index)) {
      const { tool_calls, function_call, ...rest } = message;
      let content = labelChatContent(message.content, HISTORY_CONTEXT_PREFIX + prefix);
      const calls = toolCallsOf(message);
      if (calls.length) content = appendChatText(content, describeToolCalls(calls));
      next[index] = { ...rest, role: 'user', content };
      continue;
    }

    const isFoldedToolResult = message?.role === 'tool' && foldedToolIds.has(message.tool_call_id);
    let isFoldedFunctionResult = false;
    if (message?.role === 'function') {
      for (let prior = index - 1; prior >= 0; prior--) {
        if (messages[prior]?.role !== 'assistant') continue;
        const matchedCall = toolCallsOf(messages[prior]).some((call) => {
          const fn = call?.function || call || {};
          return (fn.name || call?.name) === message.name;
        });
        if (matchedCall) {
          isFoldedFunctionResult = foldedIndexes.has(prior);
          break;
        }
      }
    }
    if (isFoldedToolResult || isFoldedFunctionResult) {
      const { tool_call_id, name: functionName, ...rest } = message;
      const name = functionName ? ` ${functionName}` : '';
      const id = tool_call_id ? ` ${tool_call_id}` : '';
      const label = `【历史工具结果${name}${id}】\n`;
      next[index] = { ...rest, role: 'user', content: labelChatContent(message.content, label) };
    }
  }
  return { messages: next, folded, total };
}

function modelMatches(model, target) {
  if (typeof model !== 'string' || !model) return true;
  return model === target || model.endsWith('/' + target);
}

function providerMatches(ctx, providerId) {
  const provider = ctx?.provider;
  if (!provider) return false;
  if (provider.id === providerId) return true;
  if (typeof provider.origin !== 'string') return false;
  try {
    const hostname = new URL(provider.origin).hostname.toLowerCase();
    return hostname === 'xingchiapi.com' || hostname.endsWith('.xingchiapi.com');
  } catch { return false; }
}

export function onProvider(body, ctx) {
  const settings = optionsOf(ctx?.options);
  const target = selectedPair(settings);
  if (!settings.enabled || !providerMatches(ctx, target.providerId) || !body || typeof body !== 'object') return;
  if (!modelMatches(ctx?.provider?.model, target.model) || !modelMatches(body.model, target.model)) return;

  if (ctx.protocol === 'responses' || Array.isArray(body.input)) {
    const result = foldResponsesInput(body.input, settings.keepTurns, settings.assistantPrefix);
    return result.folded ? { ...body, input: result.input } : undefined;
  }
  if (ctx.protocol === 'chat' || Array.isArray(body.messages)) {
    const result = foldChatMessages(body.messages, settings.keepTurns, settings.assistantPrefix);
    return result.folded ? { ...body, messages: result.messages } : undefined;
  }
}
