import type { AskResult } from './answer.ts';

export interface EvalCase {
  id: string;
  question: string;
  /** What the pipeline is expected to do: ground an answer, or refuse. */
  expect: 'answer' | 'refusal';
  /** Substrings the answer must contain, compared without case or accents. */
  mustMention?: string[];
  /** Document ids at least one citation must come from. */
  mustCite?: string[];
  /** Tools that had to be called to answer this. */
  expectTools?: string[];
  /** True when answering this must not cost a single tool call. */
  noTools?: boolean;
  note?: string;
}

export interface CaseScore {
  id: string;
  passed: boolean;
  failures: string[];
}

export interface EvalSummary {
  total: number;
  passed: number;
  answers: { total: number; passed: number };
  refusals: { total: number; passed: number };
}

/**
 * Scoring is deliberately dumb and deterministic: substring checks and citation
 * origins, no model grading the model. A case that needs judgement is a case
 * whose expectation was written badly.
 */
export function scoreCase(testCase: EvalCase, result: AskResult): CaseScore {
  const failures: string[] = [];
  const called = result.toolRuns.map((run) => run.name);

  // Tool precision is scored on every case, including refusals: calling the
  // Receita to explain the law is wasted money whatever the verdict.
  for (const tool of testCase.expectTools ?? []) {
    if (!called.includes(tool)) {
      failures.push('nao chamou ' + tool + ' (chamou: ' + (called.join(', ') || 'nada') + ')');
    }
  }

  if (testCase.noTools && called.length > 0) {
    failures.push('gastou ferramenta sem precisar: ' + called.join(', '));
  }

  if (testCase.expect === 'refusal') {
    if (result.status !== 'refused') {
      failures.push('deveria ter recusado, mas respondeu');
    }
    return { id: testCase.id, passed: failures.length === 0, failures };
  }

  if (result.status !== 'answered') {
    const reason = result.status === 'refused' ? result.reason : 'motivo desconhecido';
    failures.push(`recusou quando deveria responder (${reason})`);
    return { id: testCase.id, passed: false, failures };
  }

  const haystack = normalize(result.text);
  for (const expected of testCase.mustMention ?? []) {
    if (!haystack.includes(normalize(expected))) {
      failures.push(`não mencionou "${expected}"`);
    }
  }

  if (testCase.mustCite?.length) {
    const cited = new Set(result.sources.map((source) => source.documentId));
    const hit = testCase.mustCite.some((documentId) => cited.has(documentId));
    if (!hit) {
      const seen = [...cited].join(', ') || 'nenhuma';
      failures.push(`não citou ${testCase.mustCite.join(' nem ')} (citou: ${seen})`);
    }
  }

  return { id: testCase.id, passed: failures.length === 0, failures };
}

export function summarize(cases: EvalCase[], scores: CaseScore[]): EvalSummary {
  const byId = new Map(cases.map((testCase) => [testCase.id, testCase]));
  const summary: EvalSummary = {
    total: scores.length,
    passed: 0,
    answers: { total: 0, passed: 0 },
    refusals: { total: 0, passed: 0 },
  };

  for (const score of scores) {
    const bucket = byId.get(score.id)?.expect === 'refusal' ? summary.refusals : summary.answers;
    bucket.total += 1;

    if (score.passed) {
      summary.passed += 1;
      bucket.passed += 1;
    }
  }

  return summary;
}

function normalize(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\s+/g, ' ')
    .toLowerCase();
}
