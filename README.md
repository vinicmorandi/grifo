# grifo

Grounded question answering over Brazilian company and tax data. The agent
retrieves passages from a curated document set, answers citing the exact span
that supports each claim, audits its own answer against those passages, and
refuses when the audit does not hold.

The name comes from *"grifo nosso"* — the phrase Brazilian legal and academic
texts append to a quote when the emphasis is theirs. Citing the exact
highlighted passage is this project's whole point.

![grifo demo](docs/demo.gif)

*A law question answered with expandable sources and a claim-by-claim audit; a
live CNPJ lookup with the tool call and its payload in the open; and a
plausible-sounding question the corpus cannot answer being refused instead of
guessed.*

> **Status:** there is a chat UI, retrieval and tool calling work end to end, and
> the eval reached **13 of 13 on two OpenAI models** (gpt-4o-mini and
> gpt-5.6-luna): ten answers and three refusals, with tool precision scored both
> ways. Every run is in `eval/results/history.md`, including the 6/8 that started
> this and the regressions each model exposed on the way.
>
> Since September 2026 the default provider is **Gemini** (`src/gemini.ts`, through
> its OpenAI-compatible endpoint), with `gemini-embedding-001` for embeddings. The
> numbers above were measured before that switch; a Gemini run has not been
> recorded yet, so treat them as the OpenAI baseline.

## The interface

```bash
npm run serve      # http://localhost:3000
```

One page, served by `node:http`, with no build step and no front-end dependency.
For every answer it shows the passages cited with their character range and
similarity, a chip per tool call that expands into the arguments and the payload,
and the audit's verdict claim by claim. On a refusal it also shows the draft that
was thrown out, and why.

**What is streamed is the trace, not the draft.** A question takes about six
seconds, so silence reads as broken — but streaming tokens would mean showing
prose the audit might reject a moment later, and taking text back after someone
has read it is worse than making them wait. So the page streams the steps
(`buscando trechos`, `consultar_cnpj → BrasilAPI`, `auditando`) over SSE, and the
answer appears once, already checked.

Conversations are kept server-side so a follow-up can say "e ela é optante?"
without repeating the CNPJ. The rule that keeps that safe: **history is context
for understanding the question, never evidence for answering it.** Every turn
retrieves and calls tools again, and the audit only ever sees this turn's
evidence, so a value from two turns ago cannot be quoted as current. Checked end
to end: asked "e ela é optante do Simples?", the agent called `consultar_cnpj`
again with the CNPJ it resolved from the history.

## Why this exists

Getting an LLM to answer is easy. Knowing when the answer can be trusted is the
actual problem. This project treats three things as features rather than polish:

1. **Verifiable citations.** Every claim points at the chunk that supports it,
   and chunks carry the character range they came from, so a citation resolves
   to an exact span of the source document instead of a vague "according to the
   docs".
2. **Honest refusal.** A question the corpus cannot answer gets a refusal, not a
   plausible guess.
3. **Measured quality.** The eval harness scores grounded answers and correct
   refusals, and every run is saved to `eval/results/`, so a prompt change that
   makes things worse shows up as a regression instead of a surprise.

## How an answer is produced

```mermaid
flowchart LR
  Q[Question] --> EMB[embed]
  EMB --> SEARCH[(pgvector top-k)]
  SEARCH --> LOOP{agent loop<br/>max 5 turns}
  LOOP -->|calls a tool| TOOLS[consultar_cnpj<br/>consultar_cep<br/>calcular_enquadramento]
  TOOLS --> LOOP
  LOOP -->|answers| DRAFT[draft with citations]
  DRAFT --> AUDIT{every claim<br/>supported?}
  AUDIT -->|yes| OUT[answer + sources + tool calls]
  AUDIT -->|no| REFUSE[refusal]
  SEARCH -. no chunk .-> REFUSE
  DRAFT -. nothing attributed .-> REFUSE
  LOOP -. hit the cap .-> REFUSE
```

## Tools

Three, chosen to cover the two kinds that behave differently: calls that leave
the machine and can fail, and calculation that cannot.

| tool | what it does | evidence it produces |
|---|---|---|
| `consultar_cnpj` | company registration from the Receita's public base, including whether it opted into the Simples | BrasilAPI, falling back to minhareceita.org |
| `consultar_cep` | address for a postal code | BrasilAPI, falling back to ViaCEP |
| `calcular_enquadramento` | revenue against the ME / EPP / MEI ceilings | local calculation, with the ceilings and the articles they come from |

Both HTTP tools send a browser user agent, for the same reason the corpus loader
does: BrasilAPI answers 403 without one. Check digits are validated before a
CNPJ becomes a request, so an impossible number costs nothing. A tool that fails
does not sink the answer — the failure is handed back to the model, which is
expected to report it, and the audit accepts a failure report as grounded.

The iteration cap is the safety story: a model that keeps asking for tools burns
money invisibly, so the loop stops at five turns and says it stopped.

## Design decisions

- **The model that writes the answer does not get to grade it.** A second call
  sees only the question, the draft and the retrieved passages, and returns a
  structured verdict (`supported`, `unsupportedClaims`, `reason`). It costs an
  extra call per question, which is the price of not shipping confident
  nonsense.
- **Fail closed.** Three separate paths end in a refusal: nothing retrieved, an
  answer that cites no passage, and an answer the audit rejects. An answer that
  ignores the citation rule is treated as ungrounded even if it happens to be
  right.
- **pgvector instead of a dedicated vector database.** At the scale of a few
  thousand chunks, Postgres does the job. One less service to run, and the
  chunks live next to the metadata they are cited by.
- **No agent framework.** Plain functions behind two small interfaces
  (`Embedder`, `ChatModel`), which is what lets the whole answer pipeline be
  tested with fakes — no API key, no database, no network.
- **Chunks store offsets, not just text.** `char_start` / `char_end` are what
  turn "the model said so" into "here is the passage it read".
- **Official sources do not make it easy.** `planalto.gov.br` resets the
  connection unless the request looks like a browser, and it serves the text of
  LC 123 with no charset in the header and no meta tag — decoded as UTF-8 it
  comes out with over eleven thousand replacement characters. So the loader
  sends a browser user agent (override with `GRIFO_USER_AGENT`) and, when no
  charset is declared, decodes as UTF-8 and falls back to windows-1252 if that
  produces replacement characters. Mojibake that reaches the corpus gets
  embedded and later cited as if it were the law.
- **The corpus contradicts itself, and grounding alone does not fix that.** The
  Planalto page keeps superseded wording next to the wording in force: Art. 3º
  appears both with the old R$ 3,600,000 ceiling for a small business and with
  the text that replaced it. Both are literally in the corpus, so an answer
  citing either one passes the audit. That is why no eval case asserts a value
  that later legislation changed — a passage being real is not the same as it
  being current, and the fix belongs in ingestion metadata, not in the prompt.
- **The last version of an article wins, and the others are kept but hidden.**
  Amendments are listed chronologically on the Planalto page, so the last copy
  of an article is the one in force — verified on Art. 19, whose third copy is
  the post-LC 155/2016 text. Earlier copies are flagged `superseded` and skipped
  by search rather than dropped, so the heuristic stays visible and reversible.
  On LC 123 this affects 24 of 463 chunks. Filtering by annotation instead would
  have been backwards: "Redação dada pela Lei Complementar" marks the text an
  amendment *introduced*, and matching it would delete 136 chunks, current
  wording included.
- **No build step.** Node 22 strips the types at runtime, so there is no
  transpiler in the loop; `tsc` runs in CI as a typechecker only.

## Observability

Every entry point preloads `src/instrumentation.ts`, which sets up OpenTelemetry
through Logfire: HTTP calls, Postgres queries and model calls become spans of
the same trace. Without `LOGFIRE_TOKEN` nothing is exported, so tests, CI and a
fresh clone run exactly as before.

## Running locally

```bash
docker compose up -d                      # Postgres with pgvector on :5434
                                          # on an existing volume, apply db/002-versions.sql
cp .env.example .env                      # then fill in GEMINI_API_KEY
npm install

npm run ingest -- https://<página oficial>  # or a local .txt / .md / .html file
npm run ask -- "O que é o Simples Nacional?"

npm run eval                              # scores the cases in eval/questions.json

npm test                                  # unit tests, no key or database needed
npm run typecheck
```

`npm run eval` runs every case in `eval/questions.json` against the real
pipeline, prints what failed and why, and writes a timestamped result file to
`eval/results/` so a prompt change that costs accuracy shows up as a diff. Cases
come in two kinds: questions that must be answered with a citation from a given
document, and questions that must be refused — including one that sounds in
domain but is not (a municipal IPTU rate), which is the kind a grounded system
is supposed to turn down.

Ingesting the same document again replaces its chunks instead of duplicating
them. PDFs are not supported yet: the loader says so instead of silently
ingesting garbage.

## Known limitations

### What article-aware chunking fixed

The first eval run scored 6/8 (with OpenAI embeddings, before the switch to
Gemini; the ranks below were measured then). Both failures were retrieval, not
hallucination:
the model said it could not find the answer and the pipeline refused. Measuring
where the answering chunk actually ranked showed why.

| question | rank before | rank after | similarity |
|---|---|---|---|
| O que é o Simples Nacional? | 122 of 399 | **2** | 0.4577 → 0.6578 |
| CADIN sem notificação prévia? | 12 of 399 | **1** | 0.5575 → 0.7492 |

Art. 12 defines the Simples Nacional in one sentence, and under fixed-size
chunking it landed in the last 170 characters of an 870-character chunk whose
bulk was about something else. The chunk embedding averages everything in it, so
the definition was outvoted by its own neighbours. Raising `topK` would have
recovered the CADIN case and still missed this one, and full-text search rescues
neither: `plainto_tsquery` requires every term, and the question says "avisar"
where the law says "notificação prévia".

Splitting on `^Art. N` instead of by size fixed both. LC 123 has 158 articles
and 221 lowercase cross-references (`art. 966 do Código Civil`), so the marker
has to be a capital `Art.` at the start of a line — anything looser shreds the
text. Chunks went from 399 to 463 and no chunk crosses an article boundary.

### The audit had its own error rate, and what fixed it

One eval case was asked three times, same corpus and same models, and scored
differently each time:

| run | draft | audit | correct? |
|---|---|---|---|
| 1 | omitted the qualifier, stating a conditional rule as general | rejected | audit right |
| 2 | included the qualifier | approved | audit right |
| 3 | included the qualifier | rejected | **audit wrong** |

In run 3 the audit claimed the qualifier was not clearly stated in the cited
passages. It is stated verbatim: Art. 21 item III reads *"enquanto não
regulamentado pelo Comitê Gestor, até o último dia útil da primeira quinzena do
mês subseqüente"*, and that is the chunk the answer cited. A false refusal is
not free — the user is told the corpus cannot answer a question it answers word
for word.

Two changes went in. The verifier now returns **one verdict per claim with the
span it relies on, copied verbatim**, instead of a single boolean for the whole
answer. And two deterministic gates check its work against the context, because
anything decidable by string comparison does not need a second opinion:

- a rejection is overturned when a run of at least five consecutive words from
  the claim appears verbatim in the context — that is the answer quoting the
  source, not coinciding with it;
- an approval is dropped when the quote cannot be found in the context and the
  claim is not verbatim either, which is what catches a judge inventing its own
  evidence.

The eval then ran 8/8 three times in a row, the unstable case included. Worth
being precise about why: **the gates never fired.** Zero overrides across 23
audited claims in those three runs. What settled the judge was having to produce
the quote — asked for evidence, it finds Art. 21 item III and can no longer
claim the qualifier is missing. The gates are covered by unit tests built on
that same passage, but they have not yet caught anything live. They are a
backstop, not the fix.

### Auditing a tool result is a different problem than auditing a passage

A passage is prose, so a claim drawn from it should appear in it almost
verbatim. A tool result is structured data, where the risk is not paraphrase but
transcription — the model reporting a number the API never returned. So tool
claims are checked value by value instead, and getting that right took three
tries against the real thing:

- a CNPJ reads `00.000.000/0001-91` in a sentence and `00000000000191` in JSON,
  and splitting on punctuation made every correct answer look invented;
- a date is packed as `2005-11-03` and written out as "03 de novembro de 2005",
  so the output side has to be broken into components too;
- a failed call has no values at all, and checking it by value rejected the one
  honest thing the model could say, which is that the lookup failed.

Each of those rejected a correct answer before it was fixed. The lesson is not
subtle: a guard against hallucination that has never been tested against real
output is mostly a guard against being right.

### On tool claims, the audit quotes the answer back instead of the evidence

Requiring the verifier to quote its evidence is what settled the corpus path. On
tool claims it does not take: across five consecutive runs, **every quote was a
restatement of the answer** rather than a span of the tool output. Fixing a real
bug along the way — the tool evidence was being concatenated as an object, so the
auditor had been reading `[object Object]` — changed nothing about it.

So what guards the tool path is the deterministic value check, not the quote.
Rather than let the interface imply otherwise, each claim now carries
`quoteIsEvidence`, computed by looking for the quote in the evidence, and the page
shows a quote as a source only when it is one. A self-quote presented as a
citation is worse than no citation.

**The echo turned out to be the model, not the architecture.** Swapping
gpt-4o-mini for gpt-5.6-luna and re-running: the new judge quotes real tool
evidence every time (`quoteIsEvidence` 1/1 where the old one scored 0/5). The
instrumentation existed before the comparison did, which is what made the
comparison a measurement instead of an impression.

### A better judge breaks the gates differently

Switching models re-ran every assumption. gpt-5.6-luna rejects `temperature: 0`
and demands `reasoning_effort: 'none'` before it accepts function tools on
`chat/completions` — the adapter now learns those restrictions from the specific
400 and retries once, instead of hardcoding model families. And the new judge's
habits broke the deterministic gates in three ways, each of which rejected a
**correct** answer before it was fixed:

- it enumerates claims down to a single word — `"Não."`, `"transparência"` — and
  the gates treated "too short to check" as "failed the check". Unmeasurable is
  not failed: when neither the claim nor the quote reaches the floor the string
  checks need, the judge's verdict now stands;
- it quotes legislation the way a careful person does, skipping the inline
  annotations — the real Art. 13 reads *"...deste artigo; (Vide Lei Complementar
  nº 214, de 2025) Produção de efeitos V - Contribuição..."* and the judge quoted
  it without the parenthesis. `quoteAppearsIn` now accepts a quote that
  decomposes entirely into verbatim runs of three or more words, and still
  rejects one with any stretch that cannot be found;
- it also judges better: it caught the drafter stating that a company with
  corporate ownership "cannot exist" where the law says it cannot benefit from
  the regime — a correct rejection of an overstatement, kept.

After those fixes the eval is 13/13 with both models, and every intermediate
score is in the history.

### Revoked items inside a surviving article stay searchable

The last-version heuristic works on whole articles. An item revoked inside an
article that is otherwise in force is not caught: Art. 19 keeps a passage
marked *"(Revogado pela Lei Complementar nº 155, de 2016)"* because it belongs
to the surviving version of the article. Two chunks in the corpus open with that
annotation and ten mention it, out of 439 searchable.

### A passage being real is not the same as it being current

Covered under [Design decisions](#design-decisions): the Planalto page keeps
superseded wording beside the wording in force, so both pass the audit. No eval
case asserts a value that later legislation changed.

## Roadmap

- [x] Chunking that keeps source offsets, with unit tests
- [x] Postgres + pgvector schema for documents, chunks and embeddings
- [x] Ingestion of web pages and text files, with embeddings stored in pgvector
- [x] Retrieval and answers with verifiable citations
- [x] Refusal by second-pass audit of the answer against the sources
- [x] Eval harness scoring grounded answers and correct refusals
- [x] Eval runs recorded and versioned in `eval/results/`
- [x] Article-aware splitting for legal texts (6/8 → 8/8 on the eval)
- [ ] PDF ingestion for official manuals (the didactic material is not in HTML)
- [x] Version metadata per chunk, with superseded wording excluded from search
- [x] Per-claim audit with verbatim quotes, plus deterministic gates over the judge
- [ ] Catch items revoked inside a surviving article
- [x] Tool calling: CNPJ lookup, CEP, deterministic enquadramento calculator
- [x] Agent loop with an iteration cap, and tool precision scored in the eval
- [x] Chat UI streaming the trace, with sources, tool calls and the audit
- [x] Server-side conversations, with history as context and never as evidence
- [ ] Token budget per conversation, alongside the iteration cap
- [x] Demo GIF in this README
- [ ] Deploy

## License

MIT
