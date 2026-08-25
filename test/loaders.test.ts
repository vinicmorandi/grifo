import assert from 'node:assert/strict';
import test from 'node:test';

import { decodeBody, extractTitle, htmlToText, loadFromUrl, slugify } from '../src/loaders.ts';

const page = `<!doctype html>
<html><head><title>Perguntas frequentes &ndash; Simples Nacional</title>
<style>.a{color:red}</style><script>var x = 1 < 2;</script></head>
<body>
  <h1>Simples Nacional</h1>
  <p>O regime unifica tributos.</p>
  <ul><li>Microempresa</li><li>Empresa de pequeno porte</li></ul>
  <p>Prazo: dia 20 de cada m&ecirc;s.</p>
</body></html>`;

test('script, style and markup are stripped but paragraphs survive', () => {
  const text = htmlToText(page);

  assert.doesNotMatch(text, /var x/);
  assert.doesNotMatch(text, /color:red/);
  assert.doesNotMatch(text, /</);
  assert.match(text, /Simples Nacional\n\nO regime unifica tributos\./);
});

test('list items become readable lines', () => {
  assert.match(htmlToText(page), /- Microempresa/);
});

test('entities are decoded', () => {
  assert.match(htmlToText(page), /dia 20 de cada mês/);
  assert.equal(extractTitle(page), 'Perguntas frequentes – Simples Nacional');
});

test('a page without a title reports none', () => {
  assert.equal(extractTitle('<html><body>oi</body></html>'), null);
});

test('ids are slugs without accents', () => {
  assert.equal(slugify('Guia do Simples Nacional — 2026'), 'guia-do-simples-nacional-2026');
  assert.equal(slugify('/perguntas frequentes/'), 'perguntas-frequentes');
  assert.equal(slugify('!!!'), 'documento');
});

test('a fetched page becomes a document with title, text and url', async () => {
  const fakeFetch = (async () =>
    new Response(page, {
      status: 200,
      headers: { 'content-type': 'text/html; charset=utf-8' },
    })) as unknown as typeof fetch;

  const doc = await loadFromUrl('https://exemplo.gov.br/faq/simples', fakeFetch);

  assert.equal(doc.id, 'faq-simples');
  assert.equal(doc.title, 'Perguntas frequentes – Simples Nacional');
  assert.equal(doc.url, 'https://exemplo.gov.br/faq/simples');
  assert.match(doc.text, /O regime unifica tributos\./);
});

test('a PDF is refused with a message that says what to do', async () => {
  const fakeFetch = (async () =>
    new Response('%PDF-1.7', {
      status: 200,
      headers: { 'content-type': 'application/pdf' },
    })) as unknown as typeof fetch;

  await assert.rejects(
    () => loadFromUrl('https://exemplo.gov.br/manual.pdf', fakeFetch),
    /PDF ingestion is not implemented yet/,
  );
});

test('latin1 bytes with nothing declared are decoded by falling back', () => {
  // What planalto.gov.br actually serves: no charset header, no meta tag.
  const bytes = Buffer.from('Produção de efeito, art. 5º', 'latin1');

  assert.equal(decodeBody(bytes), 'Produção de efeito, art. 5º');
  assert.doesNotMatch(decodeBody(bytes), /�/);
});

test('a declared charset is respected over the fallback', () => {
  const bytes = Buffer.from('Inscrição no CADIN', 'latin1');

  assert.equal(decodeBody(bytes, 'text/html; charset=iso-8859-1'), 'Inscrição no CADIN');
});

test('a charset declared in a meta tag is used', () => {
  const html = '<html><head><meta charset="iso-8859-1"></head><body>Anexo à lei</body></html>';

  assert.match(decodeBody(Buffer.from(html, 'latin1'), 'text/html'), /Anexo à lei/);
});

test('utf-8 content is left alone', () => {
  const bytes = Buffer.from('Situação cadastral — ativa', 'utf8');

  assert.equal(decodeBody(bytes, 'text/html; charset=utf-8'), 'Situação cadastral — ativa');
  assert.equal(decodeBody(bytes), 'Situação cadastral — ativa');
});

test('a page served as latin1 keeps its accents through the loader', async () => {
  const latin1Page = Buffer.from(
    '<html><head><title>Lei Complementar nº 123</title></head><body><p>Microempresa e empresa de pequeno porte.</p></body></html>',
    'latin1',
  );

  const fakeFetch = (async () =>
    new Response(latin1Page, {
      status: 200,
      headers: { 'content-type': 'text/html' },
    })) as unknown as typeof fetch;

  const doc = await loadFromUrl('https://www.planalto.gov.br/lcp123.htm', fakeFetch);

  assert.equal(doc.title, 'Lei Complementar nº 123');
  assert.match(doc.text, /Microempresa e empresa de pequeno porte\./);
});

test('an error response is reported with its status', async () => {
  const fakeFetch = (async () => new Response('nope', { status: 404 })) as unknown as typeof fetch;

  await assert.rejects(() => loadFromUrl('https://exemplo.gov.br/x', fakeFetch), /returned 404/);
});
