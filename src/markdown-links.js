const normalize = path => {
  const parts = [];
  for (const part of path.replaceAll('\\', '/').split('/')) {
    if (!part || part === '.') continue;
    if (part === '..' && parts.length && parts.at(-1) !== '..') parts.pop();
    else parts.push(part);
  }
  return parts.join('/');
};

const labelKey = label => label.trim().replace(/\s+/g, ' ').toLowerCase();

function visibleMarkdown(text, { inlineCode = false } = {}) {
  let fence;

  return text.split(/\r\n|\n|\r/).map(line => {
    const marker = line.match(/^ {0,3}(`{3,}|~{3,})/);

    // A backtick info string cannot hold a backtick: ```code``` on one line is inline code.
    if (marker && (fence || marker[1][0] === '~' || !line.slice(marker[0].length).includes('`'))) {
      if (!fence) fence = marker[1];
      else if (
        marker[1][0] === fence[0] &&
        marker[1].length >= fence.length &&
        /^[ \t]*$/.test(line.slice(marker[0].length))
      ) fence = undefined;

      return '';
    }

    if (fence) return '';
    return inlineCode ? line : line.replace(/(`+).*?\1/g, code => ' '.repeat(code.length));
  });
}

// GitHub's heading slug: lowercase, punctuation dropped, each space turned into a hyphen.
function slugify(heading) {
  const letters = text => text.replace(/[^\p{L}\p{M}\p{Nd}\p{Nl}\p{Pc}\uE000 -]/gu, '');
  return letters(heading
    // Code is literal: <file> is not a tag and __init__ is not emphasis.
    .replace(/(`+)(.+?)\1/g, (_, ticks, code) => letters(code).replaceAll('_', '\uE000'))
    .replace(/!\[[^\]]*\](?:\([^)]*\)|\[[^\]]*\])/g, '')
    .replace(/\[([^\]]*)\](?:\([^)]*\)|\[[^\]]*\])/g, '$1')
    .replace(/<!--.*?-->|<\/?[a-z][^<>]*>|&#?\w+;/gi, '')
    .replace(/(?<![\p{L}\p{N}_])(_{1,3})(?=\S)(.+?)(?<=\S)\1(?![\p{L}\p{N}_])/gu, '$2'))
    .replace(/\uFE0F/g, '')
    .replaceAll('\uE000', '_')
    .toLowerCase()
    .replaceAll(' ', '-');
}

// Heading slugs plus explicit HTML id/name values and {#custom-id} suffixes.
function markdownAnchors(text) {
  const lines = visibleMarkdown(text.replace(/^\uFEFF/, ''), { inlineCode: true });
  const anchors = new Set();
  const repeats = new Map();

  for (const [index, line] of lines.entries()) {
    const container = line.replace(/^(?: {0,3}(?:>|[-*+]|\d+[.)])[ \t]+)*/, '');
    const atx = container.match(/^ {0,3}#{1,6}(?:[ \t]+(.*))?$/);
    const setext = /^ {0,3}(?:=+|-+)[ \t]*$/.test(lines[index + 1] ?? '');
    // GitHub also gives <h1>-<h6> an anchor. They may span a few lines.
    const html = /<h[1-6]\b/i.test(line) &&
      lines.slice(index, index + 10).join(' ').slice(0, 2000).match(/<h([1-6])\b[^<>]*>(.*?)<\/h\1>/i);
    if (!atx && !html && !(setext && line.trim())) continue;

    // Trim before images are dropped: GitHub keeps the space next to one as a hyphen.
    const heading = (atx ? (atx[1] ?? '').trim().replace(/(?:^|[ \t])#+$/, '') : html ? html[2] : line)
      .slice(0, 1000).trim();
    const custom = heading.match(/\{#([^\s{}]+)\}$/);
    if (custom) anchors.add(custom[1].toLowerCase()).add(slugify(heading.slice(0, custom.index).trim()));

    const slug = slugify(heading);
    let anchor = slug;
    // Repeated headings get -1, -2, ... and skip a suffix another heading already uses.
    while (repeats.has(anchor)) {
      repeats.set(slug, repeats.get(slug) + 1);
      anchor = `${slug}-${repeats.get(slug)}`;
    }
    repeats.set(anchor, 0);
    anchors.add(anchor);
  }

  for (const [tag] of lines.join('\n').matchAll(/<[a-z][^<>]*>/gi)) {
    for (const [, id] of tag.matchAll(/\s(?:id|name)\s*=\s*["']?([^"'\s>]+)/gi)) anchors.add(id.toLowerCase());
  }

  return anchors;
}

// The lowercased fragment, or undefined when it cannot name a heading: empty, #top, a bare
// "##" used for tooltips, a text fragment, a client-side route (#/guide) or a GitHub line link (#L10-L20).
function headingAnchor(destination) {
  try {
    const anchor = decodeURIComponent(destination.slice(destination.indexOf('#') + 1 || destination.length))
      .replace(/\\([!-/:-@[-`{-~])/g, '$1').toLowerCase().replace(/^user-content-|\uFE0F/g, '');
    if (anchor && anchor !== 'top' && !/^(?:#|:~:|!?\/|l\d+(?:c\d+)?(?:-l\d+(?:c\d+)?)?$)/.test(anchor)) return anchor;
  } catch { /* malformed percent-encoding */ }
}

// With anchors, also returns links whose #fragment is missing from the supplied text of their target.
export function missingMarkdownLinks(entries, availablePaths, { positions = false, anchors = false, onLink } = {}) {
  const known = new Set(availablePaths.map(normalize));

  const exists = path =>
    known.has(path) || [...known].some(p => p.startsWith(`${path}/`));

  const missing = [];
  const texts = new Map(anchors ? entries.filter(([p]) => /\.(md|markdown)$/i.test(p)) : []);
  const anchorsByPath = new Map();

  const hasAnchor = (path, anchor) => {
    if (!anchorsByPath.has(path)) anchorsByPath.set(path, markdownAnchors(texts.get(path)));
    return anchorsByPath.get(path).has(anchor);
  };

  for (const [source, text] of entries.filter(([p]) =>
    /\.(md|markdown)$/i.test(p)
  )) {
    const editable = positions
      ? text.replace(/<!--[\s\S]*?(?:-->|$)/g, comment => comment.replace(/[^\r\n]/g, ' '))
      : text;
    const lines = visibleMarkdown(editable);
    if (positions) {
      for (const [index, line] of lines.entries()) {
        if (/^(?: {4}|\t)/.test(line)) lines[index] = '';
      }
    }
    const definitions = new Map();

    function locate(match, index) {
      const [start, end] = match.indices[2] ?? match.indices[3];
      return { destination: match[2] ?? match[3], at: { line: index + 1, start, end } };
    }

    for (const [index, line] of lines.entries()) {
      const match = line.match(
        /^ {0,3}\[([^\]]+)\]:\s*(?:<([^>]+)>|(\S+))/d
      );

      if (match && !definitions.has(labelKey(match[1]))) {
        definitions.set(labelKey(match[1]), locate(match, index));
      }
    }

    const check = ({ destination, at }, line) => {
      onLink?.({ source, destination });
      if (/^(?:[a-z][a-z\d+.-]*:|\/|\?)/i.test(destination)) return;

      const local = destination.split(/[?#]/)[0];

      if (!local && !anchors) return;

      let decoded;

      try {
        decoded = decodeURIComponent(local).replace(
          /\\([\\()[\] ])/g,
          '$1'
        );
      } catch {
        return;
      }

      const directory = source.split('/').slice(0, -1).join('/');
      const target = local ? normalize(`${directory}/${decoded}`) : source;

      if (local && !exists(target)) {
        const link = { source, line, destination, target };
        if (positions) link.at = at;
        missing.push(link);
      } else if (texts.has(target)) {
        const anchor = headingAnchor(destination);
        if (anchor && !hasAnchor(target, anchor)) missing.push({ source, line, destination, target, anchor });
      }
    };

    lines.forEach((line, index) => {
      if (/^ {0,3}\[[^\]]+\]:/.test(line)) return;

      // Deliberately bounded Markdown subset: inline links/images (balanced one-level
      // parentheses), reference links/images, and shortcut references with definitions.
      const pattern = /!?\[([^\]]*)\](?:\(\s*(?:<([^>\n]+)>|((?:\\.|[^\s()\\]|\((?:\\.|[^()])*\))+))(?:\s+["'][^\n]*?["'])?\s*\)|\[([^\]]*)\])?/dg;

      for (const match of line.matchAll(pattern)) {
        if (match.index > 0 && line[match.index - 1] === '\\') continue;

        const link = match[2] !== undefined || match[3] !== undefined
          ? locate(match, index)
          : definitions.get(labelKey(match[4] || match[1]));
        if (link) check(link, index + 1);
      }
    });
  }

  return missing;
}

const markdownFile = /\.(?:md|markdown)$/i;
const docsFile = /(?:^|\/)docs?\//i;
const standalonePage = /(?:^|\/)(?:readme|index|summary|changelog|license|security|contributing|code_of_conduct)\.(?:md|markdown)$/i;

// Markdown files in docs/ that no other scanned Markdown page points to. links are
// the { source, destination } pairs reported by missingMarkdownLinks.
export function orphanedDocs(entries, links) {
  const pages = entries.filter(([path]) => markdownFile.test(path));
  const candidates = pages.map(([path]) => path)
    .filter(path => docsFile.test(path) && !standalonePage.test(path));
  if (!candidates.length) return [];

  const html = pages.flatMap(([source, text]) => visibleMarkdown(text).flatMap(line =>
    [...line.matchAll(/<a\s[^>]*?\bhref\s*=\s*["']([^"']+)["']/gi)].map(match => ({ source, destination: match[1] }))));
  const linkedBy = new Map();

  for (const { source, destination } of [...links, ...html]) {
    const pathPart = destination.split(/[?#]/)[0];
    if (!pathPart || /^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(pathPart)) continue;
    let path;
    try { path = decodeURIComponent(pathPart).replace(/\\([\\()[\] ])/g, '$1'); } catch { continue; }

    const target = path.startsWith('/')
      ? normalize(path)
      : normalize(`${source.split('/').slice(0, -1).join('/')}/${path}`);
    if (!linkedBy.has(target)) linkedBy.set(target, new Set());
    linkedBy.get(target).add(source);
  }

  // A link to a folder leads to the files GitHub lists there, and site generators
  // accept links without the .md extension.
  return candidates.filter(path => ![
    path, path.replace(markdownFile, ''), path.split('/').slice(0, -1).join('/')
  ].some(target => [...linkedBy.get(target) ?? []].some(source => source !== path)));
}

const docFilePattern = /\.(?:md|markdown|mdx|txt|rst|adoc)$/i;
const localPathPattern = /(?:^|[^A-Za-z0-9_./\\-])((?:\/Users\/[A-Za-z0-9._-]+(?:\/[^\s)"'`<>]+)*|\/home\/[A-Za-z0-9._-]+(?:\/[^\s)"'`<>]+)*|[A-Za-z]:(?:\\|\/)Users(?:\\|\/)[A-Za-z0-9._-]+(?:(?:\\|\/)[^\s)"'`<>]+)*))/g;
const placeholderUser = /^(?:user|username|name|your[-_]?name|your[-_]?user|example|me|dev)$/i;

export function leakedLocalPaths(entries) {
  const findings = [];

  for (const [source, text] of entries) {
    if (!docFilePattern.test(source)) continue;
    const isMarkdown = /\.(?:md|markdown|mdx)$/i.test(source);
    const lines = isMarkdown
      ? visibleMarkdown(text.replace(/^\uFEFF/, ''), { inlineCode: true })
      : text.replace(/^\uFEFF/, '').split(/\r\n|\n|\r/);

    for (const [index, line] of lines.entries()) {
      localPathPattern.lastIndex = 0;
      let match;
      while ((match = localPathPattern.exec(line)) !== null) {
        const snippet = match[1];
        const userMatch = snippet.match(/^(?:\/Users\/|\/home\/|[A-Za-z]:(?:\\|\/)Users(?:\\|\/))([^/\\]+)/i);
        if (userMatch && placeholderUser.test(userMatch[1].replace(/[.]+$/, ''))) continue;
        findings.push({
          source,
          line: index + 1,
          snippet
        });
      }
    }
  }

  return findings;
}
