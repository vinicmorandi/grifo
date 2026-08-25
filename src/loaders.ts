import { readFile } from 'node:fs/promises';
import { basename, extname } from 'node:path';

import type { SourceDocument } from './chunk.ts';

/**
 * planalto.gov.br resets the connection for anything that does not look like a
 * browser, and it is where the actual legislation lives. Overridable through
 * GRIFO_USER_AGENT for anyone who would rather identify differently.
 */
const DEFAULT_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';

/**
 * Official sources arrive as web pages, so the HTML has to become text without
 * losing the paragraph structure the chunker relies on.
 */
export function htmlToText(html: string): string {
  const withoutNoise = html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(script|style|noscript|svg)\b[^>]*>[\s\S]*?<\/\1>/gi, '');

  const withBreaks = withoutNoise
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|section|article|h[1-6]|li|tr|td|th|blockquote)>/gi, '\n\n')
    .replace(/<li\b[^>]*>/gi, '- ');

  return decodeEntities(withBreaks.replace(/<[^>]+>/g, ''))
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function extractTitle(html: string): string | null {
  const match = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  if (!match?.[1]) return null;

  const title = decodeEntities(match[1]).replace(/\s+/g, ' ').trim();
  return title || null;
}

/**
 * Government pages are frequently latin1 and often declare nothing at all —
 * the text of LC 123 on planalto.gov.br sends no charset in the header and no
 * meta tag. Decoding it as UTF-8 yields thousands of replacement characters,
 * which would then be embedded and cited as if they were the law.
 *
 * So: trust a declared charset, and when there is none, let the replacement
 * characters decide.
 */
export function decodeBody(bytes: Uint8Array, contentType = ''): string {
  const declared = charsetFromContentType(contentType) ?? charsetFromMeta(bytes);

  if (declared) {
    const decoded = tryDecode(bytes, declared);
    if (decoded !== null) return decoded;
  }

  const utf8 = new TextDecoder('utf-8').decode(bytes);
  if (!utf8.includes('\uFFFD')) return utf8;

  const latin = tryDecode(bytes, 'windows-1252');
  return latin ?? utf8;
}

export async function loadFromUrl(
  url: string,
  fetchImpl: typeof fetch = fetch,
): Promise<SourceDocument> {
  const response = await fetchImpl(url, {
    headers: { 'user-agent': process.env.GRIFO_USER_AGENT || DEFAULT_USER_AGENT },
  });

  if (!response.ok) {
    throw new Error(`GET ${url} returned ${response.status}`);
  }

  const contentType = response.headers.get('content-type') ?? '';
  if (contentType.includes('pdf')) {
    throw new Error(
      `${url} is a PDF. PDF ingestion is not implemented yet — save the text and ingest the file.`,
    );
  }

  const body = decodeBody(new Uint8Array(await response.arrayBuffer()), contentType);
  const isHtml = contentType.includes('html') || /<html[\s>]/i.test(body);

  return {
    id: slugify(new URL(url).pathname || new URL(url).hostname),
    title: (isHtml ? extractTitle(body) : null) ?? new URL(url).hostname,
    text: isHtml ? htmlToText(body) : body.trim(),
    url,
  };
}

export async function loadFromFile(path: string): Promise<SourceDocument> {
  const isHtml = extname(path).toLowerCase() === '.html';
  const raw = decodeBody(await readFile(path), isHtml ? 'text/html' : 'text/plain');
  const name = basename(path, extname(path));

  return {
    id: slugify(name),
    title: (isHtml ? extractTitle(raw) : null) ?? name,
    text: isHtml ? htmlToText(raw) : raw.trim(),
  };
}

export function slugify(value: string): string {
  return (
    value
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 80) || 'documento'
  );
}

function charsetFromContentType(contentType: string): string | null {
  return /charset=["']?([\w-]+)/i.exec(contentType)?.[1] ?? null;
}

function charsetFromMeta(bytes: Uint8Array): string | null {
  // The meta tag is ASCII wherever it appears, so latin1 reads it safely.
  const head = new TextDecoder('windows-1252').decode(bytes.subarray(0, 4096));
  return /charset=["']?([\w-]+)/i.exec(head)?.[1] ?? null;
}

function tryDecode(bytes: Uint8Array, charset: string): string | null {
  try {
    return new TextDecoder(charset).decode(bytes);
  } catch {
    return null;
  }
}

function decodeEntities(text: string): string {
  const named: Record<string, string> = {
    amp: '&',
    lt: '<',
    gt: '>',
    quot: '"',
    apos: "'",
    nbsp: ' ',
    ndash: '–',
    mdash: '—',
    hellip: '…',
    aacute: 'á',
    eacute: 'é',
    iacute: 'í',
    oacute: 'ó',
    uacute: 'ú',
    atilde: 'ã',
    otilde: 'õ',
    ccedil: 'ç',
    acirc: 'â',
    ecirc: 'ê',
    ocirc: 'ô',
    agrave: 'à',
  };

  return text
    .replace(/&#(\d+);/g, (_, code: string) => String.fromCodePoint(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_, code: string) =>
      String.fromCodePoint(Number.parseInt(code, 16)),
    )
    .replace(/&([a-z]+);/gi, (whole, name: string) => named[name.toLowerCase()] ?? whole);
}
