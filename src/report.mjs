import { readFileSync } from 'node:fs';
import { InputError } from './usage.mjs';

const pricing = JSON.parse(readFileSync(new URL('./pricing.json', import.meta.url), 'utf8'));
const decimalPlaces = 12;
const tokenClasses = ['uncached_input', 'output', 'cache_read', 'cache_write'];

function decimalUnits(value, label) {
  const [whole, fraction = ''] = value.split('.');
  if (!/^\d{1,15}(?:\.\d{1,12})?$/.test(value)) {
    throw new InputError(`${label} must be a non-negative USD amount with up to 12 decimal places.`);
  }
  return BigInt(whole + fraction.padEnd(decimalPlaces, '0'));
}

function usd(units) {
  const digits = units.toString().padStart(decimalPlaces + 1, '0');
  const fraction = digits.slice(-decimalPlaces).replace(/0+$/, '');
  return digits.slice(0, -decimalPlaces) + (fraction ? `.${fraction}` : '');
}

function rateUnits(rate) {
  const units = decimalUnits(String(rate), 'Price');
  if (units % 1_000_000n !== 0n) throw new Error('Price precision exceeds six decimal places.');
  return units / 1_000_000n;
}

function modelPrice(provider, model) {
  const normalizedProvider = provider === 'gemini' ? 'google' : provider;
  const key = `${normalizedProvider}/${model}`;
  const canonical = pricing.aliases[key] ?? key;
  const rate = pricing.rates[canonical];
  return rate ? { key: canonical, rate } : null;
}

export function buildReport(records, { budget = '', mode = 'warn', run = {} } = {}) {
  if (!['warn', 'fail'].includes(mode)) throw new InputError('budget-mode must be warn or fail.');
  const limit = budget === '' ? null : decimalUnits(budget, 'budget-usd');
  const groups = new Map();
  let total = 0n;
  let unpricedRecords = 0;

  for (const { provider, model, tokens } of records) {
    const key = `${provider}/${model}`;
    const price = modelPrice(provider, model);
    const priced = price && tokens.every((count, i) => count === 0 || price.rate[i] !== null);
    const group = groups.get(key) ?? {
      provider, model, price, tokens: [0, 0, 0, 0], records: 0, unpricedRecords: 0, cost: 0n,
    };
    tokens.forEach((count, index) => {
      group.tokens[index] += count;
      if (!Number.isSafeInteger(group.tokens[index])) throw new InputError('Aggregated token count exceeds safe integer range.');
    });
    group.records++;
    if (priced) {
      const cost = tokens.reduce((sum, count, i) =>
        count === 0 ? sum : sum + BigInt(count) * rateUnits(price.rate[i]), 0n);
      group.cost += cost;
      total += cost;
    } else {
      group.unpricedRecords++;
      unpricedRecords++;
    }
    groups.set(key, group);
  }

  let status = 'disabled';
  if (limit !== null) {
    if (total > limit) status = 'exceeded';
    else status = unpricedRecords ? 'unknown' : 'within';
  }

  return {
    schemaVersion: 1,
    pricingVersion: pricing.version,
    currency: 'USD',
    run,
    estimateComplete: unpricedRecords === 0,
    estimatedCostUsd: usd(total),
    records: records.length,
    unpricedRecords,
    budget: { limitUsd: limit === null ? null : usd(limit), mode, status },
    models: Array.from(groups.values(), group => ({
      provider: group.provider,
      model: group.model,
      rateKey: group.price?.key ?? null,
      usdPerMillion: group.price ? Object.fromEntries(tokenClasses.map((name, i) => [name, group.price.rate[i]])) : null,
      tokens: Object.fromEntries(tokenClasses.map((name, i) => [name, group.tokens[i]])),
      records: group.records,
      unpricedRecords: group.unpricedRecords,
      estimatedCostUsd: usd(group.cost),
    })).sort((a, b) => a.provider.localeCompare(b.provider) || a.model.localeCompare(b.model)),
  };
}

export function renderReport(report) {
  const title = report.estimateComplete ? 'Estimated cost' : 'Priced subtotal (incomplete)';
  const lines = [
    '## AI agent cost', '',
    `**${title}: $${report.estimatedCostUsd} USD** · ${report.records} usage record(s) · pricing \`${report.pricingVersion}\``,
  ];
  if (report.unpricedRecords) lines.push('', `${report.unpricedRecords} record(s) lack a model or token-class rate.`);
  if (report.budget.limitUsd !== null) {
    lines.push('', `Budget: **$${report.budget.limitUsd} USD** · **${report.budget.status}** (${report.budget.mode})`);
  }
  lines.push('', '| Provider / model | Uncached input | Output | Cache read | Cache write | Estimated USD |',
    '| --- | ---: | ---: | ---: | ---: | ---: |');
  for (const item of report.models.slice(0, 20)) {
    const cost = item.records === item.unpricedRecords ? 'unpriced' : `$${item.estimatedCostUsd}`;
    const partial = item.unpricedRecords && item.records !== item.unpricedRecords ? ' (partial)' : '';
    lines.push(`| \`${item.provider}/${item.model}\` | ${Object.values(item.tokens).join(' | ')} | ${cost}${partial} |`);
  }
  if (report.models.length > 20) lines.push('', 'See the JSON report for all model rows.');
  lines.push('', 'Estimates use standard API list prices.', '');
  return lines.join('\n');
}
