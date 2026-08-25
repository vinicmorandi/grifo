import type { ChatModel } from './ports.ts';
import { VERIFIER_SYSTEM, buildVerifierPrompt } from './prompts.ts';

/**
 * The audit is a judge, and a judge has its own error rate.
 *
 * Measured on this corpus: asked how tributes are collected, the same draft was
 * approved on one run and rejected on the next, the rejection claiming that
 * "enquanto não regulamentado pelo Comitê Gestor" was not stated in the cited
 * passages. Art. 21 item III states it verbatim. A false rejection is not free —
 * the user is told the corpus cannot answer something it answers word for word.
 *
 * So the model's verdict is not final. It must name each claim, say where the
 * claim came from, and quote the evidence, and then deterministic gates check
 * its work. Anything decidable by string comparison is decided that way,
 * because code does not need a second opinion.
 *
 * Evidence comes in two shapes and is checked in two ways. A passage is prose,
 * so a claim drawn from it should appear in it almost verbatim. A tool result is
 * structured data, where the risk is not paraphrase but transcription: the model
 * reporting a number or a status the API never returned. So a tool claim is
 * checked value by value.
 */

export type ClaimOrigin = 'corpus' | 'tool';

export interface ClaimCheck {
  claim: string;
  origin: ClaimOrigin;
  /** Which tool the claim came from, empty for corpus claims. */
  tool: string;
  supported: boolean;
  /** Span the model says supports the claim, meant to be verbatim. */
  quote: string;
  /** Which numbered passage, or 0 when the model named none. */
  marker: number;
  /**
   * Whether the quote is actually in the evidence. Measured, because on tool
   * claims the judge tends to quote the answer back instead of the data, and a
   * self-quote presented as a source is worse than no quote at all.
   */
  quoteIsEvidence: boolean;
  /** Set when a deterministic gate disagreed with the model. */
  override?: 'rejection-overturned' | 'quote-rejected' | 'tool-value-missing';
}

export interface Verification {
  supported: boolean;
  claims: ClaimCheck[];
  unsupportedClaims: string[];
  reason: string;
}

export interface ToolEvidence {
  /** The call and its result, serialized as the model saw it. */
  output: string;
  /** False when the call failed, in which case there is no value to check. */
  ok: boolean;
}

export interface Evidence {
  context: string;
  /** Tool evidence, keyed by tool name. */
  toolOutputs: Map<string, ToolEvidence>;
}

/** A verbatim run this long is the answer quoting the source, not coinciding with it. */
export const MIN_VERBATIM_WORDS = 5;

export const VERIFICATION_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    claims: {
      type: 'array',
      description: 'uma entrada por afirmação factual da resposta',
      items: {
        type: 'object',
        properties: {
          claim: { type: 'string', description: 'a afirmação, nas palavras da resposta' },
          origin: {
            type: 'string',
            enum: ['corpus', 'ferramenta'],
            description: 'de onde a afirmação vem',
          },
          tool: { type: 'string', description: 'nome da ferramenta, ou vazio' },
          supported: { type: 'boolean' },
          quote: {
            type: 'string',
            description:
              'o texto da evidência que sustenta a afirmação, copiado LITERALMENTE; vazio se não houver',
          },
          marker: { type: 'integer', description: 'o número do trecho citado, ou 0' },
        },
        required: ['claim', 'origin', 'tool', 'supported', 'quote', 'marker'],
        additionalProperties: false,
      },
    },
    reason: { type: 'string', description: 'uma frase explicando o veredito geral' },
  },
  required: ['claims', 'reason'],
  additionalProperties: false,
};

interface RawClaim {
  claim?: string;
  origin?: string;
  tool?: string;
  supported?: boolean;
  quote?: string;
  marker?: number;
}

interface RawVerification {
  claims?: RawClaim[];
  reason?: string;
}

export async function verifyAnswer(
  chat: ChatModel,
  input: { question: string; answer: string; evidence: Evidence },
): Promise<Verification> {
  const toolEvidence = [...input.evidence.toolOutputs]
    .map(([name, evidence]) => '[' + name + '] ' + evidence.output)
    .join('\n\n');

  const raw = await chat.json<RawVerification>({
    system: VERIFIER_SYSTEM,
    user: buildVerifierPrompt(input.question, input.answer, input.evidence.context, toolEvidence),
    schemaName: 'verification',
    schema: VERIFICATION_SCHEMA,
  });

  const claims: ClaimCheck[] = (raw.claims ?? []).map((claim) => ({
    claim: claim.claim ?? '',
    origin: claim.origin === 'ferramenta' || claim.origin === 'tool' ? 'tool' : 'corpus',
    tool: claim.tool ?? '',
    supported: Boolean(claim.supported),
    quote: claim.quote ?? '',
    marker: Number.isFinite(claim.marker) ? Number(claim.marker) : 0,
    quoteIsEvidence: false,
  }));

  return settle(applyGates(claims, input.evidence), raw.reason ?? '');
}

/**
 * Checks the judge against the evidence. A rejected corpus claim that appears
 * verbatim is reinstated; an approved claim whose quote cannot be found is
 * dropped; an approved tool claim whose numbers are not in the tool output is
 * dropped.
 */
export function applyGates(claims: ClaimCheck[], evidence: Evidence): ClaimCheck[] {
  return claims.map((claim) =>
    claim.origin === 'tool' ? gateToolClaim(claim, evidence) : gateCorpusClaim(claim, evidence),
  );
}

function gateCorpusClaim(input: ClaimCheck, evidence: Evidence): ClaimCheck {
  const quoted = quoteAppearsIn(input.quote, evidence.context);
  const claim: ClaimCheck = { ...input, quoteIsEvidence: quoted };
  const verbatim = longestVerbatimRun(claim.claim, evidence.context) >= MIN_VERBATIM_WORDS;

  if (!claim.supported) {
    return verbatim ? { ...claim, supported: true, override: 'rejection-overturned' } : claim;
  }

  if (quoted || verbatim) return claim;

  // Some judges enumerate claims down to a single word ("transparência", quote
  // "da transparência"): both sit below what the string checks can measure, so
  // neither check could ever pass. Unmeasurable is not failed — demoting these
  // rejected correct answers, so the judge's approval stands.
  const quoteCheckable = normalizeWords(claim.quote).length >= 3;
  const claimCheckable = normalizeWords(claim.claim).length >= MIN_VERBATIM_WORDS;
  if (!quoteCheckable && !claimCheckable) return claim;

  return { ...claim, supported: false, override: 'quote-rejected' };
}

function gateToolClaim(input: ClaimCheck, evidence: Evidence): ClaimCheck {
  const evidenceForTool = toolEvidenceFor(input.tool, evidence.toolOutputs);
  const claim: ClaimCheck = {
    ...input,
    quoteIsEvidence: evidenceForTool
      ? quoteAppearsIn(input.quote, evidenceForTool.output)
      : false,
  };

  // No tool ran, so there is nothing a tool claim could have been drawn from.
  if (!evidenceForTool) {
    return claim.supported ? { ...claim, supported: false, override: 'tool-value-missing' } : claim;
  }

  // A call that failed has no values to compare against, and reporting the
  // failure is exactly what the answer should do. Checking it by value rejects
  // the honest outcome.
  if (!evidenceForTool.ok) return claim;

  const output = evidenceForTool.output;
  const check = checkToolValues(claim.claim, output);

  if (!claim.supported) {
    return check === 'ok' && claim.quoteIsEvidence
      ? { ...claim, supported: true, override: 'rejection-overturned' }
      : claim;
  }

  // Wrong numbers sink the claim no matter what: transcription is the risk this
  // gate exists for. A claim whose words find no echo survives only on a quote
  // that verifiably exists in the output. And a claim with nothing checkable —
  // the judge split "Não." into a claim of its own — is not a failed check, so
  // the judge's approval stands; demoting it rejected a correct answer.
  if (check === 'ok' || check === 'nothing-to-check') return claim;
  if (check === 'words-missing' && claim.quoteIsEvidence) return claim;

  return { ...claim, supported: false, override: 'tool-value-missing' };
}

function toolEvidenceFor(
  tool: string,
  outputs: Map<string, ToolEvidence>,
): ToolEvidence | null {
  if (outputs.size === 0) return null;

  const exact = outputs.get(tool);
  if (exact) return exact;

  // The model named a tool that did not run; fall back to everything that did.
  const all = [...outputs.values()];
  return {
    output: all.map((evidence) => evidence.output).join('\n'),
    ok: all.some((evidence) => evidence.ok),
  };
}

export function settle(claims: ClaimCheck[], modelReason: string): Verification {
  const unsupported = claims.filter((claim) => !claim.supported);

  // An audit that listed nothing did not do its job, and that is not permission
  // to answer.
  const supported = claims.length > 0 && unsupported.length === 0;

  const reason = supported
    ? modelReason || 'todas as afirmações foram localizadas na evidência'
    : claims.length === 0
      ? 'a auditoria não listou nenhuma afirmação para verificar'
      : modelReason || 'sem base na evidência: ' + (unsupported[0]?.claim ?? '');

  return {
    supported,
    claims,
    unsupportedClaims: unsupported.map((claim) => claim.claim),
    reason,
  };
}

/**
 * Whether the quote exists in the evidence. A contiguous match settles it, but
 * an honest judge quoting legislation skips the inline annotations — the real
 * Art. 13 reads "...deste artigo; (Vide Lei Complementar nº 214, de 2025)
 * Produção de efeitos V - Contribuição..." and the judge quoted it without the
 * parenthesis, which is a better quote, not a fabricated one. So a fragmented
 * quote also counts, as long as it decomposes entirely into verbatim runs of at
 * least three words each. A quote with any stretch that cannot be found stays
 * rejected.
 */
export function quoteAppearsIn(quote: string, haystack: string): boolean {
  const words = normalizeWords(quote);
  if (words.length < 3) return false;

  const hay = padded(normalizeWords(haystack));
  if (hay.includes(' ' + words.join(' ') + ' ')) return true;

  const MIN_SEGMENT = 3;
  let i = 0;

  while (i < words.length) {
    // A leftover shorter than a segment ("de que trata o" cut mid-sentence)
    // cannot be checked meaningfully and does not condemn the rest.
    if (words.length - i < MIN_SEGMENT) return true;

    let matched = 0;
    for (let length = words.length - i; length >= MIN_SEGMENT; length--) {
      if (hay.includes(' ' + words.slice(i, i + length).join(' ') + ' ')) {
        matched = length;
        break;
      }
    }

    if (matched === 0) return false;
    i += matched;
  }

  return true;
}

/** Length, in words, of the longest run of the claim found verbatim in the text. */
export function longestVerbatimRun(claim: string, haystack: string): number {
  const words = normalizeWords(claim);
  const text = padded(normalizeWords(haystack));
  let best = 0;

  for (let from = 0; from < words.length; from++) {
    for (let length = words.length - from; length > best; length--) {
      const phrase = words.slice(from, from + length).join(' ');
      if (text.includes(' ' + phrase + ' ')) {
        best = length;
        break;
      }
    }
  }

  return best;
}

/**
 * For structured evidence, what matters is whether the values survived the trip.
 *
 * Numbers carry the check: every number in the claim has to appear in the tool
 * output, which is what catches a date, a status year or a ceiling being
 * misreported. Prose around them is not required to match, because a JSON key
 * reads "limites" where the sentence says "limite" — demanding shared wording
 * against structured data rejects correct answers.
 *
 * Formatting is the trap. A CNPJ reads "00.000.000/0001-91" in prose and
 * "00000000000191" in JSON; a value reads "R$ 500.000,00" against 500000. So
 * each number is reduced to variants — every digit, and the pt-BR numeric value
 * — and one match is enough.
 *
 * A claim with no numbers falls back to word overlap, so an invented status or
 * company name still has to appear somewhere in the output.
 */
export function valuesAppearIn(claim: string, output: string): boolean {
  return checkToolValues(claim, output) === 'ok';
}

export type ToolValueCheck = 'ok' | 'numbers-missing' | 'words-missing' | 'nothing-to-check';

export function checkToolValues(claim: string, output: string): ToolValueCheck {
  const available = numericVariants(output, true);
  const numbers = [...claim.matchAll(NUMERIC_RUN)].map((match) => match[0]);

  for (const number of numbers) {
    const variants = [...numericVariants(number)];
    if (variants.length > 0 && !variants.some((variant) => available.has(variant))) {
      return 'numbers-missing';
    }
  }

  if (numbers.length > 0) return 'ok';

  const words = normalizeWords(claim).filter((word) => word.length >= 4);
  if (words.length === 0) return 'nothing-to-check';

  const haystack = padded(normalizeWords(output));
  return words.some((word) => haystack.includes(' ' + word + ' ')) ? 'ok' : 'words-missing';
}

const NUMERIC_RUN = /\d[\d.,/-]*\d|\d/g;

/**
 * Every way the same number could be written. The output side is also broken
 * into components, because JSON packs a date as "2005-11-03" while the sentence
 * says "03 de novembro de 2005" — two runs that have to find each other.
 */
function numericVariants(text: string, expandComponents = false): Set<string> {
  const variants = new Set<string>();

  const add = (value: string): void => {
    if (!value) return;
    variants.add(value);
    const trimmed = value.replace(/^0+(?=\d)/, '');
    if (trimmed) variants.add(trimmed);
  };

  for (const match of text.matchAll(NUMERIC_RUN)) {
    const raw = match[0];

    add(raw.replace(/\D/g, ''));

    const asNumber = Number(raw.replace(/\./g, '').replace(',', '.'));
    if (Number.isFinite(asNumber)) add(String(Math.trunc(asNumber)));

    if (expandComponents) {
      for (const part of raw.split(/[./,-]/)) add(part);
    }
  }

  return variants;
}

function normalizeWords(text: string): string[] {
  return text
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(' ')
    .filter(Boolean);
}

function padded(words: string[]): string {
  return ' ' + words.join(' ') + ' ';
}
