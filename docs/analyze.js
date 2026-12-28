import { configName, parseConfig } from './config.js';
import { fenceProblems } from './markdown-fences.js';
import { leakedLocalPaths, missingMarkdownLinks, orphanedDocs } from './markdown-links.js';
import { staleCopyrights, staleVersions } from './stale-text.js';

const sourcePattern =
  /\.(?:[cm]?[jt]sx?|py|go|rs|java|cs|cpp|c|h|rb|php|swift|kt)$/i;

const testPattern =
  /(?:^|\/)(?:tests?|__tests__|specs?|__specs__)(?:\/|$)|(?:^|\/)(?:test|spec)[._-][^/]+$|[._-](?:test|spec)\.[^/]+$|(?:Tests?|Specs?)\.[^/]+$/;

const conventionalDirectory =
  /^(?:src|lib|app|tests?|__tests__|specs?|__specs__)$/;

const normalizePath = path =>
  path
    .replaceAll('\\', '/')
    .replace(/^(?:\.\/)+/, '')
    .replace(/\/+/g, '/');

function stem(path) {
  return path
    .split('/')
    .at(-1)
    .replace(/\.[^.]+$/, '')
    .replace(/^(?:test|spec)[._-]+/i, '')
    .replace(/[._-](?:test|spec)$/i, '')
    .replace(/(?:Tests?|Specs?)$/, '');
}

/**
 * Match conventional source/test layouts while retaining feature directories.
 *
 * src/auth/user.ts           -> auth/user
 * tests/auth/user.spec.ts    -> auth/user
 * tests/billing/user.test.ts -> billing/user
 */
function moduleKey(path) {
  const parts = path.split('/');
  parts.pop();

  const directory = parts
    .join('/')
    .replace(/^src\/(?:main|test)\/(?:java|kotlin)(?:\/|$)/, '')
    .split('/')
    .filter(part => part && !conventionalDirectory.test(part))
    .join('/');

  return `${directory}/${stem(path)}`;
}

function indexTests(tests) {
  const index = new Map();

  for (const path of tests) {
    const key = moduleKey(path);
    const matches = index.get(key);

    if (matches) matches.push(path);
    else index.set(key, [path]);
  }

  return index;
}

// Count the lines of a file that end in CRLF and in LF only.
function countLineEndings(content) {
  let crlf = 0, lf = 0;
  for (let i = content.indexOf('\n'); i !== -1; i = content.indexOf('\n', i + 1)) {
    if (content[i - 1] === '\r') crlf++;
    else lf++;
  }
  return { crlf, lf };
}

// Count non-empty lines ending in spaces or tabs, and the first line number.
function countTrailingWhitespace(content, markdown) {
  let count = 0, first = 0, line = 1;
  for (let start = 0; start < content.length; line++) {
    const end = content.indexOf('\n', start);
    const stop = end === -1 ? content.length : end;
    let last = stop;
    if (end !== -1 && last > start && content[last - 1] === '\r') last--;
    let i = last;
    while (i > start && (content[i - 1] === ' ' || content[i - 1] === '\t')) i--;
    // Two trailing spaces after text encode a Markdown hard line break.
    const hardBreak = markdown && i > start && last - i >= 2 && /^ +$/.test(content.slice(i, last));
    if (i < last && !hardBreak) {
      count++;
      if (!first) first = line;
    }
    if (end === -1) break;
    start = end + 1;
  }
  return { count, first };
}

// Analyze simple shell commands only. Quoted arguments stay in their segment.
function scriptPathCandidates(command) {
  const parts = command.match(/"[^"$`\\\n]*"|'[^'\n]*'|&&|\|\||[;|]|[\w.@%+=:/-]+|[ \t]+|[\s\S]/g) ?? [];
  let words = [];
  let adjacent = false;
  const candidates = new Set();
  for (const part of [...parts, ';']) {
    if (/^[ \t]+$/.test(part)) { adjacent = false; continue; }
    if ([';', '&&', '||', '|'].includes(part)) {
      const index = words.findIndex(word => !/^[A-Za-z_]\w*=/.test(word));
      const program = words[index];
      if (['cd', 'pushd', 'popd', 'source', '.', 'eval'].includes(program)) break;
      if (program && /^\.\.?\//.test(program)) candidates.add(program);
      if (['node', 'node.exe', 'nodejs'].includes(program)) {
        let offset = index + 1;
        while (['--test', '--no-warnings', '--enable-source-maps'].includes(words[offset])) offset++;
        if (words[offset] === '--') offset++;
        const target = words[offset];
        if (target && !target.startsWith('-') && (target.includes('/') || /\.[\w]+$/.test(target))) {
          candidates.add(target);
        }
      }
      words = [];
      adjacent = false;
    } else if (/^[\w.@%+=:/-]+$/.test(part) || /^("[^"]*"|'[^']*')$/.test(part)) {
      if (adjacent) return [];
      adjacent = true;
      words.push(/^["']/.test(part) ? part.slice(1, -1) : part);
    } else {
      // An expansion, redirection, comment or other shell syntax needs a shell parser.
      return [];
    }
  }
  return [...candidates].filter(path => !/^[~/]|[$`*?{}%\[\]]/.test(path));
}

// Resolve a script path against the directory of its package.json; null if it leaves the scan root.
function resolveScriptPath(packagePath, target) {
  const parts = packagePath.split('/').slice(0, -1);
  for (const part of target.replaceAll('\\', '/').split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (!parts.length) return null;
      parts.pop();
    } else {
      parts.push(part);
    }
  }
  return parts.join('/');
}

function parseManifest(content) {
  try {
    const manifest = JSON.parse(content.replace(/^\uFEFF/, ''));
    return manifest && typeof manifest === 'object' && !Array.isArray(manifest) ? manifest : null;
  } catch { return null; }
}

// Look for a Node.js version next to a package.json and in the directories above it,
// so a workspace root covers its packages. A listed file that was not read counts as declared.
function declaresNodeVersion(packagePath, versionFiles) {
  const parts = packagePath.split('/').slice(0, -1);
  for (;;) {
    if (['.nvmrc', '.node-version', 'package.json'].some(name => versionFiles.has([...parts, name].join('/')))) return true;
    if (!parts.length) return false;
    parts.pop();
  }
}

export function analyze(
  files,
  changed = [],
  availablePaths = Object.keys(files),
  renames = new Map(),
  config = parseConfig(files[configName]),
  // The copyright check needs the year from the caller, so equal input gives an equal report.
  // Sizes maps paths to bytes, including files that are not read as text.
  { includeLocations = false, currentYear, scoped = false, sizes = new Map(), directories = new Set() } = {}
) {
  const entries = Object.entries(files).map(([path, content]) => [
    normalizePath(path),
    content
  ]).filter(([path]) => !config.ignored(path));

  // The shared report normalizes paths for Windows-style input. SARIF
  // artifact URIs must instead name the exact scanned file (a POSIX filename
  // may contain a literal backslash). A normalized collision is ambiguous.
  const artifactPaths = new Map();
  if (includeLocations) {
    for (const original of new Set([...Object.keys(files), ...sizes.keys()])) {
      const normalized = normalizePath(original);
      if (config.ignored(normalized)) continue;
      const safe = original.split('/').every(part => part && part !== '.' && part !== '..');
      artifactPaths.set(normalized, safe && !artifactPaths.has(normalized) ? original : null);
    }
  }

  const inventory = [...new Set(availablePaths.map(normalizePath).filter(path => !config.ignored(path)))];
  const paths = scoped ? inventory : entries.map(([path]) => path);
  const codeEntries = entries.filter(([path]) => sourcePattern.test(path));
  const tests = new Set(paths.filter(path => sourcePattern.test(path) &&
    (testPattern.test(path) || config.mappings.some(mapping => mapping.test.test(path)))));
  const sources = codeEntries.filter(([path]) => !tests.has(path));
  const testsByModule = indexTests([...tests].filter(path => testPattern.test(path)));
  const testsFor = path => [
    ...(testsByModule.get(moduleKey(path)) ?? []),
    ...config.mappings.map(mapping => mapping.related(path)).filter(test => tests.has(test))
  ];

  const findings = [];

  const add = (id, priority, title, evidence, action, locations = []) => {
    priority = config.severity[id.split(':', 1)[0]] ?? priority;
    if (priority !== 'off') findings.push({
      id, priority, title, evidence, action,
      ...(includeLocations ? { locations: locations.map(location => {
        const path = artifactPaths.get(location.path);
        return path ? { ...location, path } : null;
      }) } : {})
    });
  };

  const linkReviews = [];
  const known = new Set(inventory);
  const knownDirs = new Set();
  for (const item of known) {
    for (let i = item.indexOf('/'); i !== -1; i = item.indexOf('/', i + 1)) knownDirs.add(item.slice(0, i));
  }
  const changedSet = new Set(changed.map(normalizePath).filter(path => !config.ignored(path)));
  const links = [];
  for (const link of missingMarkdownLinks(entries, inventory, { anchors: true, onLink: link => links.push(link) })) {
    if (link.anchor) {
      add(
        `docs.anchor:${link.source}:${link.line}:${link.target}#${link.anchor}`,
        'medium',
        'Repair a broken Markdown heading link',
        [`${link.source}:${link.line}: ${link.destination} -> ${link.target}#${link.anchor}`],
        'Point the link at a current heading or restore the old one. Anchors are matched against GitHub-style heading slugs and HTML ids.',
        [{ path: link.source, line: link.line }]
      );
      continue;
    }
    if (config.ignored(link.target) || config.severity['docs.link'] === 'off') continue;
    const candidate = renames.get(link.target);
    const suggestion = known.has(candidate) ? candidate : undefined;
    const evidence = `${link.source}:${link.line}: ${link.destination} -> ${link.target}`;
    if (suggestion || changedSet.has(link.source) || changedSet.has(link.target)) {
      linkReviews.push(`Missing from inventory: ${evidence}` +
        (suggestion ? `. Git rename suggestion: ${suggestion}` : ''));
    }
    add(
      `docs.link:${link.source}:${link.line}:${link.target}`,
      'medium',
      'Repair a missing local Markdown target',
      [evidence],
      suggestion
        ? `Git rename suggestion: ${suggestion} (repository path). Verify before updating the link.`
        : 'Restore the target or update the link relative to the source file directory. Only local path existence is checked.',
      [{ path: link.source, line: link.line }]
    );
  }

  const orphans = scoped ? [] : orphanedDocs(entries, links);
  if (orphans.length) {
    add(
      'docs.orphan',
      'low',
      'Review docs that no other page links to',
      orphans,
      'Link each page from the README or a related page, or remove it if it is outdated. Navigation files of documentation sites are not read.',
      orphans.map(path => ({ path }))
    );
  }

  for (const { path, line, fence, expected, found } of fenceProblems(entries)) {
    if (fence) {
      add(
        `docs.fence:${path}:${line}`,
        'medium',
        'Close a Markdown code block',
        [`${path}:${line}: ${fence} is never closed`],
        'Add the closing fence. If this block looks complete, check the fences above it: a missing one shifts all that follow.',
        [{ path, line }]
      );
    } else {
      add(
        `docs.json:${path}:${line}`,
        'low',
        'Fix invalid JSON in a Markdown code block',
        [`${path}:${line}: expected ${expected} but found ${found}`],
        'Correct the snippet so it can be copied. Use another language tag if it is not meant to be JSON.',
        [{ path, line }]
      );
    }
  }

  for (const { path, line, range } of staleCopyrights(entries, currentYear)) {
    add(
      `docs.copyright:${path}:${line}`,
      'low',
      'Review an outdated copyright year range',
      [`${path}:${line}: ${range}`],
      'If the project was changed after that year, extend the range. An older range is still valid for older work.',
      [{ path, line }]
    );
  }

  const versionIds = new Set();
  for (const { path, line, found, version } of staleVersions(entries)) {
    // The same example may be twice on one line.
    const id = `docs.version:${path}:${line}:${found}`;
    if (versionIds.has(id)) continue;
    versionIds.add(id);
    add(
      id,
      'low',
      'Update an outdated version in the docs',
      [`${path}:${line}: ${found} -> ${version}`],
      'Use the version from package.json, or leave the version out so the example does not go stale.',
      [{ path, line }]
    );
  }

  for (const leak of leakedLocalPaths(entries)) {
    add(
      `docs.local-paths:${leak.source}:${leak.line}:${leak.snippet}`,
      'medium',
      'Remove leaked local filesystem path from documentation',
      [`${leak.source}:${leak.line}: ${leak.snippet}`],
      'Replace personal absolute local paths with repository-relative paths or explicit placeholders.',
      [{ path: leak.source, line: leak.line }]
    );
  }

  const readme = entries.find(([path]) =>
    /^readme(?:\.md|\.rst|\.txt)?$/i.test(path)
  );

  if (!paths.some(path => /^readme(?:\.md|\.rst|\.txt)?$/i.test(path))) {
    add(
      'docs.readme',
      'high',
      'Add a project entry point',
      ['No root README found'],
      'Document purpose, setup, one runnable example and the test command.'
    );
  } else if (readme) {
    const sections = [
      ['setup', /install|setup|getting started|quick.?start/i],
      ['testing', /test|verification/i],
      ['usage', /usage|example|how to use/i]
    ];

    for (const [section, pattern] of sections) {
      if (!pattern.test(readme[1])) {
        add(
          `docs.${section}`,
          'medium',
          `Document ${section}`,
          [readme[0]],
          `Add a ${section} section with commands verified by a maintainer.`,
          [{ path: readme[0] }]
        );
      }
    }
  }

  if (!paths.some(path => /^\.github\/workflows\/[^/]+\.ya?ml$/.test(path))) {
    add(
      'ci.missing',
      'high',
      'Make checks repeatable',
      ['No GitHub Actions workflow found'],
      'Add CI that runs the actual project checks on pushes and pull requests.'
    );
  }

  const versionFiles = new Set(inventory.filter(path =>
    /(?:^|\/)(?:package\.json|\.nvmrc|\.node-version)$/.test(path) && !directories.has(path) && !knownDirs.has(path)));
  // Check each supplied declaration once, even when many workspace packages share it.
  for (const [path, content] of entries) {
    if (!versionFiles.has(path)) continue;
    const version = /(?:^|\/)package\.json$/.test(path) ? parseManifest(content)?.engines?.node : content;
    if (typeof version !== 'string' || !version.trim()) versionFiles.delete(path);
  }
  // Inspect declared commands only. Presence is a readiness hint, not proof that a check passes.
  for (const [path, content] of entries.filter(([path]) => /(?:^|\/)package\.json$/.test(path))) {
    const manifest = parseManifest(content);
    if (!manifest) continue;
    const scripts = manifest.scripts && typeof manifest.scripts === 'object' && !Array.isArray(manifest.scripts) ? manifest.scripts : {};
    const script = name => Object.hasOwn(scripts, name) && typeof scripts[name] === 'string' ? scripts[name].trim() : '';
    const test = script('test');
    if (!test || /^echo\s+(?:"Error: no test specified"|'Error: no test specified'|Error: no test specified)(?:\s*&&\s*exit\s+1)?$/.test(test)) {
      add(`ci.npm-test:${path}`, 'medium', 'Review the npm test script',
        [path, test ? 'Default npm test placeholder' : 'No non-empty npm test script'],
        'Define a real test command if applicable. A declared script does not prove test coverage.', [{ path }]);
    }
    if (!script('lint')) {
      add(`ci.npm-lint:${path}`, 'low', 'Consider an npm lint script',
        [path, 'No non-empty npm lint script'], 'Document or define the project lint command if applicable.', [{ path }]);
    }
    if (!script('build')) {
      add(`ci.npm-build:${path}`, 'low', 'Consider an npm build script',
        [path, 'No non-empty npm build script'], 'Document or define the project build command if applicable.', [{ path }]);
    }
    if (!declaresNodeVersion(path, versionFiles)) {
      add(`ci.node-version:${path}`, 'low', 'Declare the supported Node.js version',
        [path, 'No engines.node, .nvmrc or .node-version'],
        'Set engines.node to the versions the project is tested with, or add a .nvmrc or .node-version file.', [{ path }]);
    }
    const missingTargets = new Map();
    for (const [name, command] of Object.entries(scripts)) {
      if (typeof command !== 'string' || !command.trim()) continue;
      for (const target of scriptPathCandidates(command)) {
        if (/(?:^|\/)node_modules\//.test(target)) continue;
        const resolved = resolveScriptPath(path, target);
        if (!resolved || config.ignored(resolved) || known.has(resolved) || knownDirs.has(resolved) ||
            ['.js', '.json', '.node'].some(ext => known.has(resolved + ext))) continue;
        const names = missingTargets.get(resolved) ?? [];
        names.push(name);
        missingTargets.set(resolved, names);
      }
    }
    for (const [resolved, names] of missingTargets) {
      add(
        `ci.npm-script-path:${path}:${resolved}`,
        'medium',
        'Repair a broken npm script path',
        [path, `${names.map(name => `scripts.${name}`).join(', ')} -> ${resolved}`],
        'Restore the referenced file or update the script to point at an existing relative path.',
        [{ path }]
      );
    }
  }

  if (!paths.some(path => /^(?:license|copying)(?:\.[^/]+)?$/i.test(path))) {
    add(
      'license.missing',
      'medium',
      'Clarify reuse permissions',
      ['No root license file found'],
      'Choose and add a license appropriate to the project.'
    );
  }

  // Community files are readiness suggestions, not a review of their contents.
  for (const [id, name, action] of [
    ['community.contributing', 'CONTRIBUTING.md', 'Document contribution steps and the project checks.'],
    ['community.security', 'SECURITY.md', 'Document how to report security vulnerabilities privately.'],
    ['community.code-of-conduct', 'CODE_OF_CONDUCT.md', 'Document community behavior expectations and reporting channels.']
  ]) {
    if (config.ignored(name) || paths.includes(name) || paths.includes('.github/' + name)) continue;
    add(id, 'low', 'Review missing community documentation', [name + ' (root or .github/)'], action);
  }

  const unmatched = sources
    .filter(([path]) => !testsFor(path).length)
    .map(([path]) => path);

  if (unmatched.length) {
    add(
      'tests.mapping',
      'medium',
      'Review modules without matching test names',
      unmatched,
      'Check existing integration coverage first; add behavior tests for uncovered boundaries and failure paths. Filename and directory matching is a heuristic, not coverage.',
      unmatched.map(path => ({ path }))
    );
  }

  const large = [...sizes]
    .map(([path, size]) => [normalizePath(path), size])
    .filter(([path, size]) => size > config.maxFileBytes && !config.ignored(path))
    .sort((a, b) => b[1] - a[1]);
  if (large.length) {
    add(
      'files.large',
      'low',
      'Review unusually large files',
      large.map(([path, size]) => `${path}: ${(size / 1000000).toFixed(1)} MB`),
      'Check that each file belongs in the repository. Add generated files to .gitignore, or track large assets with Git LFS.',
      large.map(([path]) => ({ path }))
    );
  }

  // Either file is enough to keep line endings consistent.
  if (!known.has('.gitattributes') && !known.has('.editorconfig')) {
    const mixed = entries
      .map(([path, content]) => ({ path, ...countLineEndings(content) }))
      .filter(({ crlf, lf }) => crlf && lf);
    if (mixed.length) {
      add(
        'files.line-endings',
        'low',
        'Set a line ending rule for files with mixed endings',
        mixed.map(({ path, crlf, lf }) => `${path}: ${crlf} CRLF, ${lf} LF`),
        'Add a root .gitattributes with "* text=auto" or an .editorconfig with end_of_line, then normalize these files.',
        mixed.map(({ path }) => ({ path }))
      );
    }
  }

  const trailingWhitespace = [];
  const missingFinalNewline = [];
  for (const [path, content] of entries) {
    if (!content) continue;
    if (!content.endsWith('\n')) missingFinalNewline.push(path);
    const { count, first } = countTrailingWhitespace(content, /\.(?:md|markdown)$/i.test(path));
    if (count) trailingWhitespace.push({ path, count, first });
  }
  if (trailingWhitespace.length) {
    add(
      'files.trailing-whitespace',
      'low',
      'Trim trailing whitespace from text files',
      trailingWhitespace.map(({ path, count, first }) =>
        `${path}: ${count} ${count === 1 ? 'line' : 'lines'} with trailing whitespace, first at line ${first}`),
      'Remove spaces and tabs at the end of these lines. Many editors can trim trailing whitespace on save.',
      trailingWhitespace.map(({ path, first }) => ({ path, line: first }))
    );
  }
  if (missingFinalNewline.length) {
    add(
      'files.final-newline',
      'low',
      'Add a missing final newline to text files',
      missingFinalNewline.map(path => `${path}: missing final newline`),
      'End each file with a newline character so tools and diffs handle it consistently.',
      missingFinalNewline.map(path => ({ path }))
    );
  }

  for (const [path, content] of sources) {
    const lines = content.split(/\r\n|\n|\r/);

    if (lines.length > 400) {
      add(
        `size:${path}`,
        'medium',
        'Review a large module before changing it',
        [`${path}: ${lines.length} lines`],
        'Identify public behavior and add characterization tests before extracting responsibilities.',
        [{ path }]
      );
    }

    const markers = [];
    const markerLocations = [];

    for (let index = 0; index < lines.length; index++) {
      if (/\b(?:TODO|FIXME|HACK)\b/.test(lines[index])) {
        markers.push(`${path}:${index + 1}`);
        if (includeLocations) markerLocations.push({ path, line: index + 1 });
      }
    }

    if (markers.length) {
      add(
        `debt:${path}`,
        'low',
        'Triage maintenance markers',
        markers,
        'Validate each marker and convert actionable work into a scoped issue.',
        markerLocations
      );
    }
  }

  const changedSources = sources.filter(([path]) => changedSet.has(path));
  const relatedTests = new Set();

  for (const [path] of changedSources) {
    for (const test of testsFor(path)) {
      relatedTests.add(test);
    }
  }

  // Explicitly changed tests should also be included in the review plan.
  for (const test of tests) {
    if (changedSet.has(test)) relatedTests.add(test);
  }

  return {
    schemaVersion: 1,

    summary: {
      files: entries.length,
      sourceFiles: sources.length,
      testFiles: codeEntries.length - sources.length,
      findings: findings.length
    },

    findings,

    changePlan: {
      changed: [...changedSet],
      relatedTests: [...relatedTests],
      checklist: changedSet.size
        ? [
            ...linkReviews,
            'Explain the user-visible behavior change.',
            'Verify failure paths and backward compatibility.',
            'Run relevant tests, then the project check suite.',
            'Update documentation and record rollback steps.'
          ]
        : []
    },

    limitations: [
      'Static heuristics only; no code execution, semantic call graph or measured test coverage.',
      'Only supplied text files are analyzed. Review recommendations before applying changes.',
      'Test matching uses filenames and conventional directory layouts. Shared integration tests, custom layouts and multiple source files with the same module key may require manual review.',
      'Markdown links: bounded inline/reference syntax only; anchors are compared with GitHub-style heading slugs; no external URL, HTML link or instruction validation. Missing targets may be excluded from the supplied inventory.'
    ]
  };
}

export function toMarkdown(report) {
  const { summary, findings, changePlan, limitations } = report;
  const singleLine = value => String(value).replace(/[\r\n]/g, ' ');

  return [
    '# RepoRelief maintenance plan',
    '',
    `${summary.files} files · ${summary.sourceFiles} source files · ${summary.testFiles} test files · ${summary.findings} findings`,
    '',
    ...findings.flatMap(finding => [
      `## [${finding.priority}] ${finding.title}`,
      '',
      ...finding.evidence.map(item => `- ${singleLine(item)}`),
      '',
      singleLine(finding.action),
      ''
    ]),
    '## Change review',
    '',
    ...changePlan.checklist.map(item => `- [ ] ${singleLine(item)}`),
    '',
    'Related tests (filename and directory heuristic):',
    '',
    ...(changePlan.relatedTests.length
      ? changePlan.relatedTests.map(path => `- ${singleLine(path)}`)
      : ['- No related tests identified.']),
    '',
    '## Limits',
    '',
    ...limitations.map(item => `- ${singleLine(item)}`),
    ''
  ].join('\n');
}
