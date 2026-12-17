'use strict';

// Reference seller: a deterministic CSV profile (build contract §9). Row and
// column counts; for each column its type, empty cells, and either min, max and
// mean (numbers) or distinct values and the most common values (text). Rendered
// as profile.json plus a short summary.md. No model, no network, no inference
// beyond these counts: the summary says what the data contains, not what it means.

const { parseCsv } = require('../../../agent-runtime/src/csv.cjs');

const categories = Object.freeze(['market-research']);
// The Summarizer's Relay test (services/application/src/relay-test-seeds.json).
const TEST_ID = '5eed0000-0000-4000-8000-000000000005';
const rubrics = Object.freeze([`relay-test:${TEST_ID}`]);
const TOP = 5;
const EMPTY = new Set(['', 'na', 'n/a', 'null', 'none']);
const NUMBER = /^-?(?:\d+|\d*\.\d+)$/;
// The change requests this profile supports, exactly as worded in its Relay test.
const REVISIONS = Object.freeze({
  'Now profile only the text columns.': column => column.type === 'text',
  'Now profile only the numeric columns.': column => column.type === 'number',
});

const round2 = value => Math.round(value * 100) / 100;
const byCountThenValue = (a, b) => b.count - a.count || (a.value < b.value ? -1 : a.value > b.value ? 1 : 0);

function profileColumn(name, values) {
  const present = values.filter(value => !EMPTY.has(value.toLowerCase()));
  const nulls = values.length - present.length;
  if (!present.length) return { name, type: 'empty', nulls };
  if (present.every(value => NUMBER.test(value))) {
    const numbers = present.map(Number);
    return { name, type: 'number', nulls, min: Math.min(...numbers), max: Math.max(...numbers), mean: round2(numbers.reduce((sum, n) => sum + n, 0) / numbers.length) };
  }
  const counts = new Map();
  for (const value of present) counts.set(value, (counts.get(value) || 0) + 1);
  const top = [...counts].map(([value, count]) => ({ value, count })).sort(byCountThenValue).slice(0, TOP);
  return { name, type: 'text', nulls, distinct: counts.size, top };
}

function profileCsv(source, revision = null) {
  if (revision !== null && !Object.hasOwn(REVISIONS, revision)) throw new Error('Unsupported revision');
  const [headers, ...rows] = parseCsv(source);
  const columns = headers.map((name, index) => profileColumn(name, rows.map(row => row[index])));
  return { rows: rows.length, columns: revision ? columns.filter(REVISIONS[revision]) : columns };
}
const render = profile => JSON.stringify(profile, null, 2);

function summaryMarkdown(profile) {
  const lines = [`# CSV profile`, '', `${profile.rows} rows, ${profile.columns.length} columns profiled. Deterministic counts only; no AI model was used.`, ''];
  for (const column of profile.columns) {
    if (column.type === 'number') lines.push(`- **${column.name}** (number): min ${column.min}, max ${column.max}, mean ${column.mean}; ${column.nulls} empty`);
    else if (column.type === 'text') lines.push(`- **${column.name}** (text): ${column.distinct} distinct; most common ${column.top.map(item => `${item.value} (${item.count})`).join(', ')}; ${column.nulls} empty`);
    else lines.push(`- **${column.name}**: every cell is empty`);
  }
  return `${lines.join('\n')}\n`;
}

function process(bytes, revision = null) {
  const profile = profileCsv(new TextDecoder('utf-8', { fatal: true }).decode(bytes), revision);
  const json = Buffer.from(`${render(profile)}\n`);
  return {
    evidence: `Profiled the supplied CSV with deterministic rules (no AI model): ${profile.rows} rows, ${profile.columns.length} columns. See summary.md and profile.json.`,
    files: [
      { filename: 'summary.md', mime: 'text/plain', base64: Buffer.from(summaryMarkdown(profile)).toString('base64') },
      { filename: 'profile.json', mime: 'application/json', base64: json.toString('base64') },
    ],
    size: json.length,
  };
}

function answerTest(job) {
  if (!rubrics.includes(job.rubric)) return null;
  const outputs = job.cases.map(item => render(profileCsv(item.input, item.revision ?? job.revision ?? null)));
  return job.answer === 'outputs' ? { round: job.round, outputs } : { round: job.round, output: outputs[0] };
}

module.exports = { name: 'summarize-csv', categories, rubrics, TEST_ID, process, answerTest, profileCsv, render, summaryMarkdown };
