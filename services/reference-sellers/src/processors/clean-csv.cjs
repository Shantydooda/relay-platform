'use strict';

// Reference seller: CSV cleaning. Reuses Relay's bounded CSV normalization
// (services/agent-runtime/src/csv.cjs): trim cells, drop empty and exact duplicate
// rows, sort, neutralize spreadsheet formulas. No model, no network.

const { normalizeCsv } = require('../../../agent-runtime/src/csv.cjs');

const categories = Object.freeze(['data-cleanup']);
const rubrics = Object.freeze(['csv-normalize-v1']);

// One delivery: the cleaned CSV and its report.
function process(bytes, revision = null) {
  const result = normalizeCsv(bytes, revision);
  const { inputRows, outputRows, duplicatesRemoved, columns } = result.report;
  return {
    evidence: `Cleaned the supplied CSV with deterministic rules (no AI model). ${inputRows} input rows, ${outputRows} output rows, ${duplicatesRemoved} exact duplicates removed, ${columns} columns. Formula-like cells were neutralized. See report.json.`,
    files: [
      { filename: 'cleaned.csv', mime: 'text/csv', base64: result.csv.toString('base64') },
      { filename: 'report.json', mime: 'application/json', base64: Buffer.from(JSON.stringify(result.report, null, 2)).toString('base64') },
    ],
    size: result.csv.length,
  };
}

// Relay's built-in CSV test (qualification.cjs, csv-normalize-v1).
function answerTest(job) {
  if (job.rubric !== 'csv-normalize-v1') return null;
  const result = normalizeCsv(Buffer.from(job.input), job.revision);
  const { inputRows, outputRows, duplicatesRemoved, sort } = result.report;
  return { round: job.round, csv: result.csv.toString('utf8'), report: { inputRows, outputRows, duplicatesRemoved, sort } };
}

module.exports = { name: 'clean-csv', categories, rubrics, process, answerTest };
