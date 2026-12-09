import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { postComment } from '../src/comment.mjs';
import { buildReport } from '../src/report.mjs';
import { normalize, parseUsage } from '../src/usage.mjs';

const fixture = name => readFile(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');
const record = options => normalize({
  provider: 'openai', model: 'gpt-5-mini', input_tokens: 100, output_tokens: 50,
  ...options,
});

test('prices real-shape Proxy JSONL with distinct provider cache semantics', async () => {
  const report = buildReport(parseUsage(await fixture('token-usage.jsonl'), 'token-usage'));
  assert.equal(report.estimatedCostUsd, '0.1082567');
  assert.equal(report.models[0].tokens.uncached_input, 3);
  assert.equal(report.models[1].tokens.uncached_input, 20);
});

test('honors the cache inclusion flag, aggregates models, and compares exact budgets', () => {
  const a = record({ cache_read_tokens: 50, input_tokens_include_cache: false });
  const report = buildReport([a, a], { budget: '0.0002525', mode: 'fail' });
  assert.equal(report.estimatedCostUsd, '0.0002525');
  assert.equal(report.budget.status, 'within');
  assert.equal(report.models[0].records, 2);
  assert.equal(report.models[0].tokens.uncached_input, 200);
});

test('reads the Claude final per-model totals once', async () => {
  const report = buildReport(parseUsage(await fixture('claude.json'), 'claude-code'));
  assert.equal(report.records, 1);
  assert.equal(report.estimatedCostUsd, '0.0054');
});

test('preserves unknown model usage and flags unsupported token classes', () => {
  const unknown = record({ model: 'future-model' });
  const cacheWrite = record({ cache_write_tokens: 1 });
  const report = buildReport([unknown, cacheWrite, record()], { budget: '2', mode: 'fail' });
  assert.equal(report.estimatedCostUsd, '0.000125');
  assert.equal(report.unpricedRecords, 2);
  assert.equal(report.estimateComplete, false);
  assert.equal(report.budget.status, 'unknown');
  assert.equal(buildReport([unknown, record()], { budget: '0' }).budget.status, 'exceeded');
});

test('fails closed on malformed usage and impossible token counts', () => {
  assert.throws(() => parseUsage('{}\n{broken', 'token-usage'), /line 2/);
  assert.throws(() => parseUsage('[]', 'token-usage'), /no usage/);
  assert.throws(() => record({ cache_read_tokens: 101 }), /exceed input/);
  assert.throws(() => record({ output_tokens: -1 }), /non-negative/);
  assert.throws(() => buildReport([record()], { budget: '1.2e-4' }), /non-negative USD/);
});

test('writes all runner outputs before applying warn or fail mode', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'cost-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const [mode, code] of [['warn', 0], ['fail', 1]]) {
    const output = join(dir, mode);
    const summary = join(dir, `${mode}.md`);
    const child = spawnSync(process.execPath, ['src/index.mjs'], {
      env: {
        ...process.env, RUNNER_TEMP: dir, GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: summary,
        INPUT_PROVIDER: 'openai', INPUT_MODEL: 'gpt-5-mini', 'INPUT_INPUT-TOKENS': '100',
        'INPUT_OUTPUT-TOKENS': '50', 'INPUT_BUDGET-USD': '0', 'INPUT_BUDGET-MODE': mode,
      },
      encoding: 'utf8',
    });
    assert.equal(child.status, code, child.stdout + child.stderr);
    const outputs = await readFile(output, 'utf8');
    assert.match(outputs, /budget-status=exceeded/);
    assert.match(await readFile(summary, 'utf8'), /Estimated cost/);
    const report = JSON.parse(await readFile(outputs.match(/report-path=(.*)/)[1], 'utf8'));
    assert.equal(report.estimatedCostUsd, '0.000125');
  }
});

test('updates only the matching bot comment, creates once, and skips forks', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'comment-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const eventPath = join(dir, 'event.json');
  const repo = { full_name: 'owner/repo' };
  const writeEvent = head => writeFile(eventPath, JSON.stringify({
    pull_request: { number: 7, head: { repo: head }, base: { repo } },
  }));
  await writeEvent(repo);
  const args = {
    env: { GITHUB_EVENT_NAME: 'pull_request', GITHUB_REPOSITORY: repo.full_name, GITHUB_EVENT_PATH: eventPath },
    token: 'test-token', key: 'job', markdown: 'original',
  };
  const calls = [];
  const marker = '<!-- agent-cost-action:job -->';
  const comments = [{ id: 4, user: { login: 'person', type: 'User' }, body: `${marker}\noriginal` }];
  function fetcher(url, request) {
    calls.push([request.method, url]);
    if (request.method === 'GET') return Response.json(comments);
    const { body } = JSON.parse(request.body);
    if (request.method === 'POST') comments.push({
      id: 5, user: { login: 'github-actions[bot]', type: 'Bot' }, body,
    });
    if (request.method === 'PATCH') {
      assert.match(url, /comments\/5$/);
      comments[1].body = body;
    }
    return Response.json({}, { status: 200 });
  }
  await postComment({ ...args, fetcher });
  await postComment({ ...args, fetcher });
  await postComment({ ...args, markdown: 'changed', fetcher });
  await writeEvent({ full_name: 'fork/repo' });
  assert.match(await postComment({ ...args, fetcher }), /fork/);
  assert.deepEqual(calls.map(([method]) => method), ['GET', 'POST', 'GET', 'GET', 'PATCH']);
});
