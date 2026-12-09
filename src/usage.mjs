export class InputError extends Error {}

export function identifier(value, label) {
  if (typeof value !== 'string' || !/^[a-z0-9][a-z0-9._:/-]{0,119}$/i.test(value)) {
    throw new InputError(`Invalid ${label}. Use a model or provider ID without spaces.`);
  }
  return value.toLowerCase();
}

function count(value, label) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new InputError(`${label} must be a non-negative safe integer.`);
  }
  return value;
}

const includesCache = new Set([
  'openai', 'azure-openai', 'azure_openai', 'google', 'gemini',
  'github-copilot', 'github', 'copilot', 'github_models',
]);

export function normalize(record) {
  const provider = identifier(record?.provider, 'provider');
  const model = identifier(record.model, 'model');
  const input = count(record.input_tokens, 'input_tokens');
  const output = count(record.output_tokens, 'output_tokens');
  const cacheRead = count(record.cache_read_tokens ?? 0, 'cache_read_tokens');
  const cacheWrite = count(record.cache_write_tokens ?? 0, 'cache_write_tokens');
  const inclusive = record.input_tokens_include_cache;
  if (inclusive !== undefined && typeof inclusive !== 'boolean') {
    throw new InputError('input_tokens_include_cache must be a boolean.');
  }
  const uncachedInput = (inclusive ?? includesCache.has(provider)) ? input - cacheRead - cacheWrite : input;
  if (uncachedInput < 0) throw new InputError('Included cache tokens exceed input tokens.');
  return { provider, model, tokens: [uncachedInput, output, cacheRead, cacheWrite] };
}

function parseJson(text, label) {
  try {
    return JSON.parse(text);
  } catch {
    throw new InputError(`Invalid JSON in ${label}.`);
  }
}

function readRecords(text, format) {
  if (format === 'claude-code' || text.startsWith('[')) {
    const value = parseJson(text, 'usage file');
    return Array.isArray(value) ? value : [value];
  }
  try {
    return [JSON.parse(text)];
  } catch {
    return text.split(/\r?\n/).flatMap((line, index) =>
      line.trim() ? [parseJson(line, `usage file line ${index + 1}`)] : []);
  }
}

function claudeRecords(events) {
  const result = events.findLast(event => event?.type === 'result');
  const usage = result?.modelUsage;
  if (!usage || typeof usage !== 'object' || Array.isArray(usage)) {
    throw new InputError('Claude Code execution file is missing final result.modelUsage.');
  }
  return Object.entries(usage).map(([model, entry]) => ({
    provider: 'anthropic',
    model,
    input_tokens: entry?.inputTokens,
    output_tokens: entry?.outputTokens,
    cache_read_tokens: entry?.cacheReadInputTokens,
    cache_write_tokens: entry?.cacheCreationInputTokens,
  }));
}

export function parseUsage(text, format) {
  const records = readRecords(text.trim(), format);
  const usage = format === 'claude-code' ? claudeRecords(records) : records;
  if (usage.length === 0) throw new InputError('The usage file contains no usage records.');
  return usage.map((record, index) => {
    try {
      return normalize(record);
    } catch (error) {
      if (!(error instanceof InputError)) throw error;
      throw new InputError(`Usage record ${index + 1}: ${error.message}`);
    }
  });
}
