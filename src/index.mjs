import { constants } from 'node:fs';
import { appendFile, mkdtemp, open, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { postComment } from './comment.mjs';
import { buildReport, renderReport } from './report.mjs';
import { InputError, normalize, parseUsage } from './usage.mjs';

const env = process.env;
const input = key => (env[`INPUT_${key.toUpperCase()}`] ?? '').trim();
const maxFileBytes = 32 * 1024 * 1024;

function flag(value, label) {
  if (!['true', 'false'].includes(value)) throw new InputError(`${label} must be true or false.`);
  return value === 'true';
}

function directCount(key) {
  const value = input(key);
  return /^\d+$/.test(value) ? Number(value) : undefined;
}

async function loadUsage() {
  const file = input('usage-file');
  const format = input('format') || 'token-usage';
  if (!['token-usage', 'claude-code'].includes(format)) {
    throw new InputError('format must be token-usage or claude-code.');
  }
  const direct = ['provider', 'model', 'input-tokens', 'output-tokens', 'cache-read-tokens',
    'cache-write-tokens', 'input-includes-cache'];
  if (file) {
    if (direct.some(key => input(key) !== '')) {
      throw new InputError('Supply a usage file or direct token inputs.');
    }
    const path = resolve(env.GITHUB_WORKSPACE || process.cwd(), file);
    let handle;
    try {
      handle = await open(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size > maxFileBytes) {
        throw new InputError('Usage file must be a regular file of at most 32 MiB.');
      }
      const buffer = Buffer.alloc(stat.size + 1);
      let bytesRead = 0;
      while (bytesRead < buffer.length) {
        const chunk = await handle.read(buffer, bytesRead, buffer.length - bytesRead);
        if (chunk.bytesRead === 0) break;
        bytesRead += chunk.bytesRead;
      }
      if (bytesRead !== stat.size || (await handle.stat()).size !== stat.size) {
        throw new InputError('Usage file changed during reading.');
      }
      return parseUsage(buffer.toString('utf8', 0, bytesRead).replace(/^\uFEFF/, ''), format);
    } catch (error) {
      if (error instanceof InputError) throw error;
      throw new InputError('Could not read the usage file. Confirm the file was produced or downloaded.');
    } finally {
      await handle?.close();
    }
  }
  if (format !== 'token-usage') throw new InputError('claude-code format requires a usage file.');
  const cache = input('input-includes-cache');
  for (const key of direct.slice(2, 6)) {
    if (input(key) && directCount(key) === undefined) {
      throw new InputError(`${key} must be a non-negative integer.`);
    }
  }
  return [normalize({
    provider: input('provider'),
    model: input('model'),
    input_tokens: directCount('input-tokens'),
    output_tokens: directCount('output-tokens'),
    cache_read_tokens: directCount('cache-read-tokens'),
    cache_write_tokens: directCount('cache-write-tokens'),
    input_tokens_include_cache: cache ? flag(cache, 'input-includes-cache') : undefined,
  })];
}

function annotation(level, message) {
  const escaped = message.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A');
  console.log(`::${level}::${escaped}`);
}

async function main() {
  const commenting = flag(input('comment') || 'false', 'comment');
  const report = buildReport(await loadUsage(), {
    budget: input('budget-usd'),
    mode: input('budget-mode') || 'warn',
    run: {
      repository: env.GITHUB_REPOSITORY,
      id: env.GITHUB_RUN_ID,
      attempt: env.GITHUB_RUN_ATTEMPT,
      job: env.GITHUB_JOB,
    },
  });
  const dir = await mkdtemp(join(env.RUNNER_TEMP || tmpdir(), 'agent-cost-'));
  const path = join(dir, 'agent-cost-report.json');
  await writeFile(path, JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
  const markdown = renderReport(report);
  if (env.GITHUB_STEP_SUMMARY) await appendFile(env.GITHUB_STEP_SUMMARY, markdown);
  else console.log(markdown);
  if (env.GITHUB_OUTPUT) {
    await appendFile(env.GITHUB_OUTPUT, [
      `estimated-cost-usd=${report.estimatedCostUsd}`,
      `estimate-complete=${report.estimateComplete}`,
      `budget-status=${report.budget.status}`,
      `report-path=${path}`,
      '',
    ].join('\n'));
  }

  if (!report.estimateComplete) annotation('warning', 'The cost estimate is incomplete. See the JSON report for unpriced records.');
  if (['unknown', 'exceeded'].includes(report.budget.status)) {
    const fail = report.budget.mode === 'fail';
    annotation(fail ? 'error' : 'warning', report.budget.status === 'exceeded'
      ? 'The estimated agent cost exceeds the budget.'
      : 'The estimate is incomplete, so compliance with the budget cannot be verified.');
    if (fail) process.exitCode = 1;
  }
  if (commenting) {
    try {
      console.log(await postComment({
        env, markdown, token: input('github-token'), key: input('comment-key') || 'agent-cost',
      }));
    } catch (error) {
      annotation('warning', error instanceof InputError ? error.message : 'Could not update the PR cost comment.');
    }
  }
}

main().catch(error => {
  annotation('error', error instanceof InputError ? error.message : 'Could not write the agent cost report. Check runner file permissions.');
  process.exitCode = 1;
});
