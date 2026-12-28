export const configName = '.reporeliefrc.json';
export const maxConfigBytes = 512000;

// Every check the audit can report, with the severity used unless the
// project config overrides it under "severity". --list-rules prints this.
export const rules = [
  { id: 'docs.readme', severity: 'high', description: 'No root README found' },
  { id: 'docs.setup', severity: 'medium', description: 'README has no setup or install section' },
  { id: 'docs.testing', severity: 'medium', description: 'README has no testing section' },
  { id: 'docs.usage', severity: 'medium', description: 'README has no usage or example section' },
  { id: 'docs.link', severity: 'medium', description: 'Markdown link to a missing local target' },
  { id: 'docs.anchor', severity: 'medium', description: 'Markdown link to a missing heading anchor' },
  { id: 'docs.orphan', severity: 'low', description: 'Doc page that no other page links to' },
  { id: 'docs.local-paths', severity: 'medium', description: 'Leaked personal absolute path in documentation' },
  { id: 'docs.fence', severity: 'medium', description: 'Unclosed Markdown code fence' },
  { id: 'docs.json', severity: 'low', description: 'Invalid JSON in a Markdown code block' },
  { id: 'docs.copyright', severity: 'low', description: 'Outdated copyright year range' },
  { id: 'docs.version', severity: 'low', description: 'Outdated version mentioned in the docs' },
  { id: 'ci.missing', severity: 'high', description: 'No GitHub Actions workflow found' },
  { id: 'ci.npm-test', severity: 'medium', description: 'Missing or placeholder npm test script' },
  { id: 'ci.npm-lint', severity: 'low', description: 'No npm lint script' },
  { id: 'ci.npm-build', severity: 'low', description: 'No npm build script' },
  { id: 'license.missing', severity: 'medium', description: 'No root license file found' },
  { id: 'community.contributing', severity: 'low', description: 'No CONTRIBUTING.md in the root or .github/' },
  { id: 'community.security', severity: 'low', description: 'No SECURITY.md in the root or .github/' },
  { id: 'community.code-of-conduct', severity: 'low', description: 'No CODE_OF_CONDUCT.md in the root or .github/' },
  { id: 'tests.mapping', severity: 'medium', description: 'Source module without a matching test name' },
  { id: 'files.large', severity: 'low', description: 'File over the maxFileSizeMB limit' },
  { id: 'files.line-endings', severity: 'low', description: 'Mixed CRLF and LF endings with no line-ending rule file' },
  { id: 'files.trailing-whitespace', severity: 'low', description: 'Trailing whitespace in text files' },
  { id: 'files.final-newline', severity: 'low', description: 'Missing final newline in text files' },
  { id: 'size', severity: 'medium', description: 'Source file over 400 lines' },
  { id: 'debt', severity: 'low', description: 'TODO, FIXME or HACK markers in source files' }
];
export const ruleIds = rules.map(rule => rule.id);
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const fail = message => { throw new Error(message); };
const relative = value => typeof value === 'string' && value.length > 0 &&
  !value.includes('\\') && value.split('/').every(part => part && part !== '.' && part !== '..');
const escape = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Match * and ? within one segment without running a user-supplied regexp.
function matchesPart(glob, text) {
  let p = 0, i = 0, star = -1, retry = 0;
  while (i < text.length) {
    if (glob[p] === '*') { star = p++; retry = i; }
    else if (glob[p] === '?' || glob[p] === text[i]) { p++; i++; }
    else if (star !== -1) { p = star + 1; i = ++retry; }
    else return false;
  }
  while (glob[p] === '*') p++;
  return p === glob.length;
}

// A matching directory excludes its descendants. ** consumes zero or more segments.
function ignoredBy(pattern, parts) {
  let ends = [0];
  for (const part of pattern) {
    if (part === '**') ends = Array.from({ length: parts.length - ends[0] + 1 }, (_, i) => ends[0] + i);
    else ends = ends.filter(i => i < parts.length && matchesPart(part, parts[i])).map(i => i + 1);
    if (!ends.length) return false;
  }
  return true;
}

function template(value) {
  if (!relative(value)) fail('testPatterns paths must be repo-relative templates');
  const tokens = value.match(/\{(?:path|package)\}/g) ?? [];
  if (!tokens.includes('{path}') || new Set(tokens).size !== tokens.length ||
      /[{}]/.test(value.replace(/\{(?:path|package)\}/g, ''))) {
    fail('testPatterns paths require one {path} and may contain one {package}');
  }
  const parts = value.split(/(\{path\}|\{package\})/);
  const regex = new RegExp('^' + parts.map(part =>
    part === '{path}' ? '(?<path>[\\s\\S]+)' : part === '{package}' ? '(?<package>[^/]+)' : escape(part)
  ).join('') + '$');
  return { regex, tokens };
}

export function parseConfig(text) {
  let config = {};
  if (text !== undefined) {
    try { config = JSON.parse(text); } catch { fail('invalid JSON'); }
  }
  if (!object(config) || Object.keys(config).some(key => !['$schema', 'ignore', 'testPatterns', 'maxFileSizeMB', 'severity'].includes(key)))
    fail('expected an object with ignore, testPatterns, maxFileSizeMB or severity');
  const { ignore = [], testPatterns = [], maxFileSizeMB = 5, severity = {} } = config;
  if (config.$schema !== undefined && typeof config.$schema !== 'string') fail('$schema must be a string');
  if (!Array.isArray(ignore) || !ignore.every(relative)) fail('ignore must be an array of repo-relative globs');
  if (!Array.isArray(testPatterns)) fail('testPatterns must be an array of source/test mappings');
  if (typeof maxFileSizeMB !== 'number' || !(maxFileSizeMB > 0)) fail('maxFileSizeMB must be a number above 0');
  if (!object(severity) || Object.entries(severity).some(([id, level]) =>
    !ruleIds.includes(id) || !['off', 'low', 'medium', 'high'].includes(level))) fail('invalid rule or level in severity');

  const ignores = ignore.map(glob => glob.split('/'));
  const mappings = testPatterns.map(mapping => {
    if (!object(mapping) || Object.keys(mapping).some(key => !['source', 'test'].includes(key)))
      fail('testPatterns expects {source, test} mappings');
    const source = template(mapping.source);
    const test = template(mapping.test);
    if (source.tokens.length !== test.tokens.length) fail('source and test must use the same placeholders');
    return {
      test: test.regex,
      related(path) {
        const match = source.regex.exec(path);
        return match && mapping.test.replace(/\{(path|package)\}/g, (_, key) => match.groups[key]);
      }
    };
  });
  return {
    ignored: path => {
      if (!ignores.length) return false;
      const parts = path.split('/');
      return ignores.some(glob => ignoredBy(glob, parts));
    },
    mappings, severity,
    maxFileBytes: maxFileSizeMB * 1000000
  };
}
