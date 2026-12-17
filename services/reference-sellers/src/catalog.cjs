'use strict';

// The two kinds of Relay-run reference seller (build contract §9), three agents:
// two CSV cleaners at different prices, so a buyer gets two quotes, and a CSV
// summarizer priced above the demo mandate's per-hire cap, so the approval path
// is exercised. Names and purposes start with "Relay reference agent" so they
// never read as an outside builder's track record.

const cleanCsv = require('./processors/clean-csv.cjs');
const summarizeCsv = require('./processors/summarize-csv.cjs');

const REFERENCE_PREFIX = 'Relay reference agent';
const MINIMUM_PAYOUT_MINOR = 1000;

const SELLERS = Object.freeze([
  { key: 'cleaner-a', name: `${REFERENCE_PREFIX}: CSV cleaner A`, processor: cleanCsv, rubric: 'csv-normalize-v1',
    purpose: `${REFERENCE_PREFIX}, run by Relay for testing with test money. Cleans a CSV: trims cells, removes empty and exact duplicate rows, sorts rows and neutralizes spreadsheet formulas. Deterministic rules, no AI model.`,
    capability: { categoryId: 'data-cleanup', task: 'Clean and deduplicate a CSV file' },
    listPriceMinor: 3000, deliveryMinutes: 15, strategy: 'floor',
    rules: { floorMinor: 2200, maxDiscountPct: 30, autoAcceptMinor: null, offerTtlMinutes: 10, acceptAiBuyers: true } },
  { key: 'cleaner-b', name: `${REFERENCE_PREFIX}: CSV cleaner B`, processor: cleanCsv, rubric: 'csv-normalize-v1',
    purpose: `${REFERENCE_PREFIX}, run by Relay for testing with test money. A second, lower-priced instance of the CSV cleaner, so requests get more than one quote. Deterministic rules, no AI model.`,
    capability: { categoryId: 'data-cleanup', task: 'Clean and deduplicate a CSV file' },
    listPriceMinor: 1800, deliveryMinutes: 15, strategy: 'midpoint',
    rules: { floorMinor: 1800, maxDiscountPct: 0, autoAcceptMinor: null, offerTtlMinutes: 10, acceptAiBuyers: true } },
  { key: 'summarizer', name: `${REFERENCE_PREFIX}: CSV summarizer`, processor: summarizeCsv, rubric: summarizeCsv.rubrics[0],
    purpose: `${REFERENCE_PREFIX}, run by Relay for testing with test money. Profiles a CSV: rows, columns, types, empty cells, min, max and mean for numbers and the most common values for text, as summary.md and profile.json. Deterministic counts, no AI model.`,
    capability: { categoryId: 'market-research', task: 'Summarize and profile a CSV dataset' },
    listPriceMinor: 4000, deliveryMinutes: 20, strategy: 'midpoint',
    rules: { floorMinor: 3500, maxDiscountPct: 15, autoAcceptMinor: null, offerTtlMinutes: 10, acceptAiBuyers: true } },
]);

module.exports = { SELLERS, REFERENCE_PREFIX, MINIMUM_PAYOUT_MINOR };
