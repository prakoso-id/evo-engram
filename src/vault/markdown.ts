import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';

export const AUTO_START = '<!-- evo-engram:auto-start -->';
export const AUTO_END = '<!-- evo-engram:auto-end -->';

/**
 * Parse a Markdown document with YAML frontmatter delimited by `---`.
 */
export function parseMarkdownDoc<T = Record<string, unknown>>(raw: string): {
  frontmatter: T;
  body: string;
} {
  const normalized = raw.replace(/\r\n/g, '\n');
  if (!normalized.startsWith('---\n')) {
    throw new Error('Missing opening YAML frontmatter delimiter');
  }

  const endIdx = normalized.indexOf('\n---\n', 4);
  const endIdxEof = normalized.endsWith('\n---') ? normalized.length - 4 : -1;

  let yamlText: string;
  let body: string;

  if (endIdx !== -1) {
    yamlText = normalized.slice(4, endIdx);
    body = normalized.slice(endIdx + 5).replace(/^\n+/, '').trimEnd();
  } else if (endIdxEof !== -1) {
    yamlText = normalized.slice(4, endIdxEof);
    body = '';
  } else {
    throw new Error('Missing closing YAML frontmatter delimiter');
  }

  const parsed = YAML.parse(yamlText);
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('YAML frontmatter must be a mapping object');
  }

  return { frontmatter: parsed as T, body };
}

const PREFERRED_KEY_ORDER = [
  'id',
  'kind',
  'run_id',
  'name',
  'category',
  'domain',
  'benchmark',
  'policy_model',
  'topic',
  'status',
  'importance',
  'effectiveness',
  'usage_count',
  'helpful_count',
  'unhelpful_count',
  'source',
  'role',
  'tags',
  'aliases',
  'related_ids',
  'archived',
  'opened_round',
  'merged_into',
  'next_id',
  'carried_from',
  'resolution',
  'created_at',
  'updated_at',
  'last_accessed',
  'last_validated',
  'perspectives',
  'attempts',
];

const PREFERRED_KEY_RANK = new Map(PREFERRED_KEY_ORDER.map((k, idx) => [k, idx]));

/**
 * Return a deterministically key-ordered copy of frontmatter so Git diffs
 * between teammates remain minimal and merge-friendly.
 */
export function canonicalizeFrontmatter(
  frontmatter: Record<string, unknown>,
): Record<string, unknown> {
  const keys = Object.keys(frontmatter).sort((a, b) => {
    const ra = PREFERRED_KEY_RANK.get(a);
    const rb = PREFERRED_KEY_RANK.get(b);
    if (ra !== undefined && rb !== undefined) return ra - rb;
    if (ra !== undefined) return -1;
    if (rb !== undefined) return 1;
    return a.localeCompare(b);
  });

  const out: Record<string, unknown> = {};
  for (const k of keys) {
    const val = frontmatter[k];
    if (val === undefined) continue;
    if (
      (k === 'tags' || k === 'aliases' || k === 'related_ids') &&
      Array.isArray(val) &&
      val.every((x) => typeof x === 'string')
    ) {
      out[k] = Array.from(new Set(val as string[])).sort((a, b) => a.localeCompare(b));
    } else {
      out[k] = val;
    }
  }
  return out;
}

/**
 * Serialize YAML frontmatter + Markdown body deterministically.
 */
export function serializeMarkdownDoc(
  frontmatter: Record<string, unknown>,
  body: string,
): string {
  const ordered = canonicalizeFrontmatter(frontmatter);
  const yamlStr = YAML.stringify(ordered, {
    lineWidth: 0,
    nullStr: 'null',
  }).trimEnd();

  const cleanBody = body.trim();
  if (!cleanBody) {
    return `---\n${yamlStr}\n---\n`;
  }
  return `---\n${yamlStr}\n---\n\n${cleanBody}\n`;
}

/**
 * Replace only the content inside `<!-- evo-engram:auto-start -->` ...
 * `<!-- evo-engram:auto-end -->`, preserving any human-written notes outside
 * the markers. If the file is new or markers were removed, wraps and appends
 * without discarding existing text.
 */
export function patchAutoSection(
  existingBody: string | null,
  generatedContent: string,
): string {
  const block = `${AUTO_START}\n${generatedContent.trim()}\n${AUTO_END}`;
  if (!existingBody || existingBody.trim().length === 0) {
    return block;
  }

  const startIdx = existingBody.indexOf(AUTO_START);
  const endIdx =
    startIdx !== -1 ? existingBody.indexOf(AUTO_END, startIdx + AUTO_START.length) : -1;

  if (startIdx !== -1 && endIdx !== -1) {
    const before = existingBody.slice(0, startIdx);
    const after = existingBody.slice(endIdx + AUTO_END.length);
    return `${before}${block}${after}`.trim();
  }

  return `${existingBody.trim()}\n\n${block}`;
}

/**
 * Atomic write: creates parent dirs, writes to a unique sibling `.tmp` file,
 * and renames over target so readers never observe partial files.
 */
export function atomicWriteFile(filePath: string, content: string): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });

  const rand = crypto.randomBytes(6).toString('hex');
  const tmpPath = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${rand}.tmp`);

  try {
    fs.writeFileSync(tmpPath, content, 'utf8');
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

/**
 * Generate a filesystem-safe slug from freeform text.
 */
export function slugify(text: string, maxLen = 40): string {
  const cleaned = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, maxLen)
    .replace(/-+$/g, '');
  return cleaned || 'item';
}

/**
 * Generate a compact random entity ID: `<prefix>_<8hex>`.
 */
export function shortId(prefix: string): string {
  const hex = crypto.randomUUID().replace(/-/g, '').slice(0, 8);
  return `${prefix}_${hex}`;
}
