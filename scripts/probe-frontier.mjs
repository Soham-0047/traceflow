/**
 * Session 20 probe harness: verifies each frontier-closure phrase end to end
 * against the full AnswerResult BEFORE the case moves into the regression
 * tier (the repo's documented methodology — see eval.ts's corpus comments).
 *
 * Usage: node scripts/probe-frontier.mjs   (after npm run build -w @traceflow/core)
 */
import { answerQuery, scoreIntents } from '../packages/core/dist/index.js';
import { sampleGraph } from '../packages/core/dist/fixtures.js';

const targets = JSON.parse(process.argv[2] ?? '[]');

/** One probe: question + expected {intent, personId?, epicId?, decisionId?}. */
function probe(question, expect) {
  const result = answerQuery(sampleGraph, question);
  const data = result.data ?? {};
  const actual = {
    understood: result.understood,
    intent: result.understood ? result.intent : null,
    personId: typeof data.personId === 'string' ? data.personId : null,
    epicId: data.epic?.id ?? null,
    decisionId: data.decision?.id ?? null,
  };
  const ok =
    actual.understood === (expect.understood ?? true) &&
    (expect.intent === undefined ? actual.intent === null : actual.intent === expect.intent) &&
    (expect.personId === undefined || actual.personId === expect.personId) &&
    (expect.epicId === undefined || actual.epicId === expect.epicId) &&
    (expect.decisionId === undefined || actual.decisionId === expect.decisionId);
  console.log(`${ok ? 'PASS' : 'FAIL'} | ${question} | scores ${JSON.stringify(scoreIntents(question))} | ${ok ? '' : 'actual ' + JSON.stringify(actual) + ' vs ' + JSON.stringify(expect)}`);
  return ok;
}

let allOk = true;
for (const t of targets) allOk = probe(t.q, t.expect) && allOk;
process.exit(allOk ? 0 : 1);
