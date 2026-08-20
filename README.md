# grifo

Grounded question answering over Brazilian company and tax data. The agent
combines **retrieval** over a curated document set with **tool calls** to public
APIs, cites the source behind every answer, and refuses when it cannot ground
one.

The name comes from *"grifo nosso"* — the phrase Brazilian legal and academic
texts append to a quote when the emphasis is theirs. Citing the exact
highlighted passage is this project's whole point.

> **Status:** early. Ingestion is being built first. The
> [Roadmap](#roadmap) marks what already works and what does not, so nothing
> here claims more than the code does.

## Why this exists

Getting an LLM to answer is easy. Knowing when the answer can be trusted is the
actual problem. This project treats three things as features rather than polish:

1. **Verifiable citations.** Every factual claim points at the chunk or the API
   response that supports it. Chunks carry the character range they came from,
   so a citation resolves to an exact span of the source document instead of a
   vague "according to the docs".
2. **Honest refusal.** A question the corpus and the tools cannot answer gets a
   refusal, not a plausible guess.
3. **Measured quality.** An eval harness scores factual accuracy, tool choice
   and correct refusals. Results are versioned, so a prompt change that makes
   things worse shows up as a regression instead of a surprise.

## Architecture

```mermaid
flowchart LR
  Q[Question] --> A{Agent loop}
  A -->|retrieve| R[(pgvector search)]
  A -->|call tool| T[Public APIs<br/>CNPJ · CEP · tax calculator]
  R --> A
  T --> A
  A --> ANS[Answer with citations<br/>or refusal]
```

## Design decisions

- **pgvector instead of a dedicated vector database.** At the scale of a few
  thousand chunks, Postgres does the job. One less service to run, and the
  chunks live next to the metadata they are cited by.
- **No agent framework.** The loop is a few hundred lines of plain code. Written
  by hand to understand every step, and to keep the decisions visible when
  explaining the system to someone else.
- **Chunks store offsets, not just text.** `char_start` / `char_end` are what
  turn "the model said so" into "here is the passage it read".
- **Refusal is tested.** The eval set includes questions that must be refused;
  answering them counts as a failure.

## Running locally

```bash
docker compose up -d     # Postgres with pgvector on :5434
cp .env.example .env     # then fill in OPENAI_API_KEY
npm test                 # unit tests, no external services needed
```

## Roadmap

- [x] Chunking that keeps source offsets (`src/chunk.js`), with unit tests
- [x] Postgres + pgvector schema for documents, chunks and embeddings
- [ ] Ingestion: embed chunks and store them
- [ ] Retrieval and answers with citations
- [ ] Tool calling: CNPJ lookup (BrasilAPI), CEP, deterministic tax calculator
- [ ] Agent loop with iteration cap and token budget
- [ ] Eval harness with versioned results
- [ ] Chat UI showing tool calls and expandable sources

## License

MIT
