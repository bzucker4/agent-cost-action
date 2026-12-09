import { readFile } from 'node:fs/promises';
import { InputError } from './usage.mjs';

export async function postComment({ env, token, key, markdown, fetcher = fetch }) {
  if (env.GITHUB_EVENT_NAME !== 'pull_request') return 'PR comment skipped outside a pull_request run.';
  const event = JSON.parse(await readFile(env.GITHUB_EVENT_PATH, 'utf8'));
  const pr = event.pull_request;
  const repo = env.GITHUB_REPOSITORY;
  if (!/^[-\w.]+\/[-\w.]+$/.test(repo ?? '') || !Number.isSafeInteger(pr?.number) || pr.number < 1) {
    throw new InputError('The pull_request payload lacks repository or pull request context.');
  }
  if (pr.head?.repo?.full_name !== repo || pr.base?.repo?.full_name !== repo) {
    return 'PR comment skipped for a fork or unavailable head repository.';
  }
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(key) || key.includes('--')) {
    throw new InputError('Invalid comment-key. Use letters, digits, underscores, or single hyphens.');
  }
  if (!token) throw new InputError('PR commenting requires github-token and pull-requests: write.');

  const marker = `<!-- agent-cost-action:${key} -->`;
  const body = `${marker}\n${markdown}`;
  const repository = `${env.GITHUB_API_URL || 'https://api.github.com'}/repos/${repo}`;
  const comments = `${repository}/issues/${pr.number}/comments`;

  async function request(url, method, payload) {
    const response = await fetcher(url, {
      method,
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
        'Content-Type': 'application/json',
      },
      body: payload === undefined ? undefined : JSON.stringify({ body: payload }),
    });
    if (!response.ok) throw new InputError(`GitHub PR comment API returned HTTP ${response.status}.`);
    return response;
  }

  for (let page = 1; ; page++) {
    const response = await request(`${comments}?per_page=100&page=${page}`, 'GET');
    const existing = await response.json();
    const match = existing.find(item =>
      item.user?.login === 'github-actions[bot]' && item.user?.type === 'Bot' &&
      Number.isSafeInteger(item.id) && item.body?.startsWith(`${marker}\n`));
    if (match) {
      if (match.body !== body) await request(`${repository}/issues/comments/${match.id}`, 'PATCH', body);
      return 'PR cost comment is up to date.';
    }
    if (!response.headers.get('link')?.includes('rel="next"')) break;
  }

  await request(comments, 'POST', body);
  return 'PR cost comment posted.';
}
