import { configName, parseConfig } from './config.js';
import { fenceProblems } from './markdown-fences.js';
import { missingMarkdownLinks, orphanedDocs } from './markdown-links.js';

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

export function analyze(
  files,
  changed = [],
  availablePaths = Object.keys(files),
  renames = new Map(),
  config = parseConfig(files[configName]),
  { includeLocations = false, scopeInventory } = {}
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
    for (const original of Object.keys(files)) {
      const normalized = normalizePath(original);
      if (config.ignored(normalized)) continue;
      const safe = original.split('/').every(part => part && part !== '.' && part !== '..');
      artifactPaths.set(normalized, safe && !artifactPaths.has(normalized) ? original : null);
    }
  }

  const paths = entries.map(([path]) => path);
  const inventory = [...new Set(availablePaths.map(normalizePath).filter(path => !config.ignored(path)))];
  const codeEntries = entries.filter(([path]) => sourcePattern.test(path));
  const candidates = scopeInventory ? scopeInventory.map(normalizePath).filter(path => sourcePattern.test(path) && !config.ignored(path)) : codeEntries.map(([path]) => path);
  const tests = new Set(candidates
    .filter(path => testPattern.test(path) || config.mappings.some(mapping => mapping.test.test(path))));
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

  const orphans = scopeInventory ? [] : orphanedDocs(entries, links);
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

  const readme = entries.find(([path]) =>
    /^readme(?:\.md|\.rst|\.txt)?$/i.test(path)
  );

  if (!readme && !scopeInventory) {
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

  if (!scopeInventory && !paths.some(path => /^\.github\/workflows\/[^/]+\.ya?ml$/.test(path))) {
    add(
      'ci.missing',
      'high',
      'Make checks repeatable',
      ['No GitHub Actions workflow found'],
      'Add CI that runs the actual project checks on pushes and pull requests.'
    );
  }

  // Inspect declared commands only. Presence is a readiness hint, not proof that a check passes.
  for (const [path, content] of entries.filter(([path]) => /(?:^|\/)package\.json$/.test(path))) {
    let manifest;
    try { manifest = JSON.parse(content.replace(/^\uFEFF/, '')); } catch { continue; }
    if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) continue;
    const scripts = manifest.scripts ?? {};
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
  }

  if (!scopeInventory && !paths.some(path => /^(?:license|copying)(?:\.[^/]+)?$/i.test(path))) {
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
    if (scopeInventory || config.ignored(name) || paths.includes(name) || paths.includes('.github/' + name)) continue;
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
      files: paths.length,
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
