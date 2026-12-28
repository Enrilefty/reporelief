#!/usr/bin/env node
import { lstat, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile, execFileSync } from 'node:child_process';
import { configName, maxConfigBytes, parseConfig, rules, ruleIds } from '../src/config.js';
import { analyze, toMarkdown } from '../src/analyze.js';
import { toSarif } from '../src/sarif.js';
import { toHtml } from '../src/html.js';
import { healthScore, scoreSummary } from '../src/score.js';
import { watchDirectories } from '../src/watch.js';
import { suggestLinkFixes, unifiedDiff, writeLinkFix } from '../src/fix-links.js';
import { parseArgs } from 'node:util';

function usageError(message) {
  console.error('RepoRelief: ' + message);
  process.exit(1);
}

const priorities = ['high', 'medium', 'low'];
let parsed;
try {
  parsed = parseArgs({
    allowPositionals: true,
    options: {
      help: { type: 'boolean' },
      json: { type: 'boolean' },
      changed: { type: 'string' },
      'diff-only': { type: 'boolean' },
      format: { type: 'string' },
      'fail-on': { type: 'string' },
      score: { type: 'boolean' },
      'min-score': { type: 'string' },
      'init-checklist': { type: 'boolean' },
      init: { type: 'boolean' },
      force: { type: 'boolean' },
      config: { type: 'string' },
      output: { type: 'string' },
      'fix-links': { type: 'boolean' },
      'dry-run': { type: 'boolean' },
      write: { type: 'boolean' },
      watch: { type: 'boolean' },
      only: { type: 'string', multiple: true },
      skip: { type: 'string', multiple: true },
      'list-rules': { type: 'boolean' }
    }
  });
} catch (error) {
  usageError(error.message);
}
const { values, positionals } = parsed;
if (values.help) {
  console.log(`Usage: reporelief [directory] [--format table|json|markdown|sarif|html] [--changed BASE | --diff-only]
                   [--fail-on high|medium|low] [--score] [--min-score 0-100]
                   [--only RULE[,RULE...]] [--skip RULE[,RULE...]]
                   [--json] [--config PATH] [--output FILE]
       reporelief [directory] --watch [--format table|markdown] [--changed BASE | --diff-only] [--score] [--config PATH]
       reporelief [directory] --init-checklist [--config PATH] [--output FILE]
       reporelief [directory] --init [--force] [--config PATH]
       reporelief [directory] --fix-links [--dry-run | --write] [--config PATH]
       reporelief --list-rules [--format table|json]
--output FILE saves the report to a new UTF-8 file and creates parent directories.
--config PATH overrides the default .reporeliefrc.json in the scanned directory.
Default output is Markdown. --json aliases --format json.
--format html writes one self-contained report with search and severity filters.
--fail-on exits 2 for findings at or above the threshold.
--diff-only scans staged and unstaged tracked files using their working-tree contents.
--score adds a 0-100 health score with a grade from A to F to the report.
--min-score exits 2 when the health score is lower.
--only runs only the listed rule families; --skip leaves them out. Repeat the flag or separate names with commas. Unknown rule names exit 1.
--init-checklist prints Markdown tasks grouped by priority.
--init writes a starter config and refuses to replace one unless --force is given.
--watch audits again after a file changes and stops with Ctrl+C. Ignored directories are not watched.
--fix-links previews a unified diff. Add --write to apply the suggested edits.
--list-rules prints every rule ID, its default severity and a one-line description, then exits without scanning.
Test matching is a filename heuristic. Coverage is never measured.`);
  process.exit(0);
}
function parseRules(flag, groups) {
  const selected = [];
  for (const group of groups ?? []) {
    if (!group.trim()) usageError(`--${flag} requires at least one rule`);
    for (const part of group.split(',')) {
      const rule = part.trim();
      if (!rule) usageError(`--${flag} requires at least one rule`);
      if (!ruleIds.includes(rule)) usageError(`Unknown rule in --${flag}: ${rule}. Supported rules: ${ruleIds.join(', ')}`);
      if (!selected.includes(rule)) selected.push(rule);
    }
  }
  return selected;
}
const onlyRules = parseRules('only', values.only);
const skipRules = parseRules('skip', values.skip);
const checklist = values['init-checklist'];
if (values['diff-only'] && values.changed !== undefined) usageError('--diff-only and --changed cannot be used together.');
if (values.init) {
  for (const key of ['json', 'changed', 'diff-only', 'format', 'fail-on', 'score', 'min-score', 'init-checklist', 'fix-links', 'dry-run', 'write', 'output', 'only', 'skip', 'list-rules']) {
    if (key in values) usageError('--' + key + ' and --init cannot be used together.');
  }
} else if (values.force) usageError('--force requires --init.');
const fixLinks = values['fix-links'];
if (fixLinks) {
  for (const key of ['json', 'changed', 'diff-only', 'format', 'fail-on', 'score', 'min-score', 'init-checklist', 'output', 'only', 'skip', 'list-rules']) {
    if (key in values) usageError('--' + key + ' and --fix-links cannot be used together.');
  }
  if (values.write && values['dry-run']) usageError('--dry-run and --write cannot be used together.');
} else if (values.write || values['dry-run']) {
  usageError('--dry-run and --write require --fix-links.');
}
if (values.watch) {
  for (const key of ['init', 'init-checklist', 'fix-links', 'output', 'fail-on', 'min-score', 'json', 'list-rules']) {
    if (key in values) usageError('--' + key + ' and --watch cannot be used together.');
  }
  if (!['table', 'markdown', undefined].includes(values.format)) usageError('--watch prints a table or Markdown.');
}
const threshold = values['fail-on'];
const format = values.format ?? (values.json ? 'json' : values.watch || values['list-rules'] ? 'table' : 'markdown');
if (checklist) {
  for (const key of ['json', 'changed', 'format', 'fail-on', 'score', 'min-score', 'list-rules']) {
    if (key in values) usageError(`--${key} and --init-checklist cannot be used together.`);
  }
}
if (values.json && format !== 'json') usageError('Conflicting output formats');
if (!['json', 'markdown', 'table', 'sarif', 'html'].includes(format)) usageError('Invalid --format');
if (threshold !== undefined && !priorities.includes(threshold)) usageError('Invalid --fail-on');
const minScore = values['min-score'];
if (minScore !== undefined && !/^(?:100|[1-9]?\d)$/.test(minScore)) usageError('--min-score requires a whole number from 0 to 100');
if (values.score && format === 'sarif') usageError('--score cannot be added to a SARIF report. Use --min-score to check it.');
if (values['list-rules']) {
  for (const key of ['only', 'skip', 'changed', 'diff-only', 'fail-on', 'score', 'min-score', 'force', 'config', 'output']) {
    if (key in values) usageError('--' + key + ' and --list-rules cannot be used together.');
  }
  if (!['table', 'json'].includes(format)) usageError('--list-rules prints a table or JSON.');
  if (positionals.length) usageError('--list-rules does not take a directory.');
  if (format === 'json') console.log(JSON.stringify(rules, null, 2));
  else {
    const width = Math.max(...rules.map(rule => rule.id.length));
    console.log('Rule'.padEnd(width) + '  Severity  Description');
    for (const rule of rules) {
      console.log(rule.id.padEnd(width) + '  ' + rule.severity.padEnd(8) + '  ' + rule.description);
    }
  }
  process.exit(0);
}
if (positionals.length > 1) usageError('Expected one directory');
if (values.changed !== undefined && (!values.changed || values.changed.startsWith('-'))) {
  usageError('--changed requires a git revision');
}
if (values.config !== undefined && (!values.config || values.config.startsWith('-'))) {
  usageError('--config requires a path');
}
if (values.output !== undefined && (!values.output || values.output.startsWith('-'))) {
  usageError('--output requires a file path');
}
const directory = positionals[0] ?? '.';
let root, config;

async function initConfig() {
  const path = values.config === undefined ? join(root, configName) : resolve(values.config);
  const starter = { $schema: 'https://raw.githubusercontent.com/brunnojob/reporelief/main/reporelief.schema.json', ignore: [], testPatterns: [], severity: {} };
  const text = JSON.stringify(starter, null, 2) + '\n';
  try {
    await writeFile(path, text, { flag: 'wx' });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    if (!values.force) throw new Error(`${path} already exists. Use --force to replace the config.`);

    const info = await lstat(path);
    if (!info.isFile()) throw new Error(`${path} is not a regular file.`);
    const tempDir = await mkdtemp(join(dirname(path), '.reporelief-init-'));
    try {
      const temp = join(tempDir, configName);
      await writeFile(temp, text, { flag: 'wx', mode: info.mode & 0o777 });
      await rename(temp, path);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  }
  console.error('Wrote %s.', path);
}

async function loadConfig(path, explicit) {
  try {
    const info = await lstat(path);
    if (!explicit && info.isSymbolicLink()) return parseConfig();
    if (!info.isFile() || info.size > maxConfigBytes) throw new Error('expected a regular file of at most 512 KB');
    return parseConfig(await readFile(path, 'utf8'));
  } catch (error) {
    if (!explicit && error.code === 'ENOENT') return parseConfig();
    throw new Error(`${path}: ${error.message}`);
  }
}

// Treat CLI filters like temporary severity overrides so findings, thresholds,
// checklists, scoring and every report format see the same rule set.
function withRuleFilters(config) {
  if (!onlyRules.length && !skipRules.length) return config;
  const severity = { ...config.severity };
  for (const rule of ruleIds) {
    if ((onlyRules.length && !onlyRules.includes(rule)) || skipRules.includes(rule)) severity[rule] = 'off';
  }
  return { ...config, severity };
}
const ignored = new Set(['.git', 'node_modules', 'vendor', 'dist', 'build', 'coverage', '.next', '.venv', '__pycache__']);
const files = {};
const availablePaths = [];
const directories = new Set();
const sizes = new Map();
let bytes = 0;

function codeSpan(value) {
  const text = value.replace(/[\r\n]+/g, ' ');
  // A decoded Markdown destination can itself contain backticks.
  const ticks = text.match(/`+/g);
  if (!ticks) return `\`${text}\``;
  const longest = ticks.reduce((length, run) => Math.max(length, run.length), 0);
  const fence = '`'.repeat(longest + 1);
  return `${fence} ${text} ${fence}`;
}

function toChecklist({ findings }) {
  const sections = [];
  for (const priority of ['high', 'medium', 'low']) {
    const tasks = findings
      .filter(finding => finding.priority === priority)
      .flatMap(({ evidence, action }) => evidence.map(item => `- [ ] ${codeSpan(item)}: ${action}`))
      .sort();
    if (tasks.length) {
      const label = priority[0].toUpperCase() + priority.slice(1);
      sections.push(`## ${label} priority\n\n${tasks.join('\n')}`);
    }
  }
  return sections.length ? sections.join('\n\n') + '\n' : '';
}

const skipped = (path, name) => ignored.has(name) || config.ignored(path) || /^\.env(?:\.|$)/.test(name);

async function walk(relative = '', scope = null) {
  for (const entry of await readdir(join(root, relative), { withFileTypes: true })) {
    const path = relative ? `${relative}/${entry.name}` : entry.name;
    if (entry.isSymbolicLink() || skipped(path, entry.name)) continue;
    availablePaths.push(path);
    if (availablePaths.length > 10000) throw new Error('Inventory limit exceeded (10,000 entries).');
    if (entry.isDirectory()) {
      directories.add(path);
      await walk(path, scope);
    }
    else if (entry.isFile() && (scope === null || scope.has(path))) {
      const { size } = await stat(join(root, path));
      if (size > config.maxFileBytes) sizes.set(path, size);
      if (/\.(png|jpg|gif|zip|pdf|lock|woff2?)$/i.test(entry.name) || size > 512000) continue;
      const buffer = await readFile(join(root, path));
      if (buffer.includes(0)) continue;
      bytes += buffer.length;
      if (bytes > 20000000 || Object.keys(files).length >= 10000) throw new Error('Scan limit exceeded (20 MB / 10,000 files). Choose a smaller directory.');
      files[path] = buffer.toString('utf8');
    }
  }
}
async function repairLinks() {
  const { fixes, unresolved } = config.severity['docs.link'] === 'off'
    ? { fixes: [], unresolved: [] }
    : suggestLinkFixes(files, availablePaths, { directories, ignored: config.ignored });
  process.stdout.write(fixes.map(unifiedDiff).join(''));
  for (const { source, line, destination, matches } of unresolved) {
    const reason = matches.length ? 'equally close: ' + matches.join(', ') : 'no matching path';
    console.error('No suggestion: %s:%d: %s (%s)', source, line, destination, reason);
  }

  let links = 0;
  for (const fix of fixes) {
    if (values.write) {
      try {
        if (!(await writeLinkFix(root, fix))) throw new Error('file changed during the scan or is not UTF-8');
      } catch (error) {
        console.error('Not written: %s (%s).', fix.path, error.message);
        process.exitCode = 1;
        continue;
      }
    }
    links += fix.links;
  }
  const count = links + (links === 1 ? ' link' : ' links');
  console.error(values.write ? 'Updated ' + count + '.' :
    'Dry run: ' + count + ' can be updated.' + (links ? ' Add --write to edit the files.' : ''));
}

// Run each audit in its own process, so it starts from a clean state.
async function watchAudits() {
  const configPath = values.config === undefined ? join(root, configName) : resolve(values.config);
  const args = [fileURLToPath(import.meta.url), root, '--format', format];
  if (values.changed !== undefined) args.push('--changed', values.changed);
  if (values['diff-only']) args.push('--diff-only');
  if (values.score) args.push('--score');
  if (values.config !== undefined) args.push('--config', configPath);
  for (const rule of onlyRules) args.push('--only', rule);
  for (const rule of skipRules) args.push('--skip', rule);

  let child;
  let stopped = false;
  const { finished, close } = watchDirectories(root, {
    files: [{ directory: dirname(configPath), name: basename(configPath) }],
    async loadSkip() {
      // The audit reports an invalid config. Keep the last ignore rules until it is fixed.
      config = await loadConfig(configPath, values.config !== undefined).catch(() => config ?? parseConfig());
      return skipped;
    },
    run: () => new Promise(done => {
      child = execFile(process.execPath, args, { encoding: 'utf8', maxBuffer: 100000000 }, (error, stdout, stderr) => {
        child = undefined;
        if (stopped) return done();
        if (process.stdout.isTTY) process.stdout.write('\x1b[2J\x1b[H');
        process.stdout.write(stdout);
        process.stderr.write(stderr || (error ? `RepoRelief: ${error.message}\n` : ''));
        console.error('\n[%s] Watching for changes. Press Ctrl+C to stop.', new Date().toLocaleTimeString());
        done();
      });
    })
  });
  const stop = () => {
    stopped = true;
    child?.kill();
    close();
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  await finished;
}

// Leave out large files that Git ignores or already stores with Git LFS.
function skipManagedFiles() {
  if (!sizes.size) return;
  const git = (...args) => {
    try {
      return execFileSync('git', ['-c', 'core.fsmonitor=false', ...args, '-z', '--stdin'], {
        cwd: root, encoding: 'utf8', input: [...sizes.keys()].map(path => './' + path + '\0').join(''),
        maxBuffer: 10000000, stdio: ['pipe', 'pipe', 'ignore']
      }).split('\0');
    } catch {
      return []; // Nothing matched, or this is not a Git repository.
    }
  };
  for (const path of git('check-ignore')) sizes.delete(path.slice(2));
  const attributes = git('check-attr', 'filter');
  for (let i = 0; i + 2 < attributes.length; i += 3) {
    if (attributes[i + 2] === 'lfs') sizes.delete(attributes[i].slice(2));
  }
}

function readWorkingTreeChanges() {
  try {
    const inside = execFileSync('git', ['rev-parse', '--is-inside-work-tree'], {
      cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']
    }).trim();
    if (inside !== 'true') return null;
  } catch {
    return null;
  }
  const gitOptions = { cwd: root, encoding: 'utf8', maxBuffer: 2000000, stdio: ['ignore', 'pipe', 'pipe'] };
  const overrides = ['-c', 'core.fsmonitor=false'];
  let keys = '';
  try {
    keys = execFileSync('git', ['config', '--name-only', '--null', '--get-regexp',
      '^filter\\..*\\.(clean|smudge|process|required)$'], gitOptions);
  } catch (error) {
    if (error.status !== 1) throw error;
  }
  // Looking up working tree changes can otherwise invoke a configured clean filter.
  const drivers = new Set(keys.split('\0').filter(Boolean).map(key => key.slice(0, key.lastIndexOf('.'))));
  for (const driver of drivers) {
    for (const setting of ['clean=', 'smudge=', 'process=', 'required=false']) {
      overrides.push('-c', `${driver}.${setting}`);
    }
  }
  const paths = new Set();
  const flags = ['--relative', '--name-only', '-z', '--no-ext-diff', '--no-textconv', '--ignore-submodules=dirty'];
  for (const mode of [[], ['--cached']]) {
    const out = execFileSync('git', [...overrides, 'diff', ...flags, ...mode, '--', '.'], gitOptions);
    for (const entry of out.split('\0')) {
      if (entry) paths.add(entry);
    }
  }
  return paths;
}

function readChanges(base) {
  const changed = [];
  const renames = new Map();
  if (base) {
    const fields = execFileSync('git', [
      'diff', '--relative', '--name-status', '--find-renames', '-z', base + '...HEAD', '--', '.'
    ], { cwd: root, encoding: 'utf8', maxBuffer: 2000000 }).split('\0');
    for (let i = 0; i < fields.length - 1;) {
      const status = fields[i++];
      const path = fields[i++];
      if (status.startsWith('R')) {
        const destination = fields[i++];
        renames.set(path, destination);
        changed.push(destination);
      } else changed.push(path);
    }
  }
  return { changed, renames };
}

function toTable(report) {
  const lines = [...(report.score ? [scoreSummary(report.score)] : []), 'Priority  Finding | Evidence | Action'];
  for (const priority of priorities) {
    for (const item of report.findings.filter(f => f.priority === priority)) {
      lines.push([priority.padEnd(8) + '  ' + item.title, item.evidence.join(', '), item.action]
        .join(' | ').replace(/[\x00-\x1f\x7f]/g, ' '));
    }
  }
  if (!report.findings.length) lines.push('No findings.');
  lines.push(...report.changePlan.checklist, ...report.changePlan.relatedTests, ...report.limitations);
  return lines.join('\n');
}

try {
  root = await realpath(resolve(directory));
  if (values.init) {
    if (!(await lstat(root)).isDirectory()) throw new Error(`${root} is not a directory.`);
    await initConfig();
  } else if (values.watch) {
    if (!(await lstat(root)).isDirectory()) throw new Error(`${root} is not a directory.`);
    if (values.config !== undefined) await loadConfig(resolve(values.config), true);
    await watchAudits();
  } else {
    config = withRuleFilters(await loadConfig(values.config === undefined ? join(root, configName) : resolve(values.config), values.config !== undefined));
    const scope = values['diff-only'] ? readWorkingTreeChanges() : null;
    if (values['diff-only'] && scope === null) {
      console.error('RepoRelief: --diff-only used outside a Git repository; auditing all files.');
    }
    await walk('', scope);
    if (fixLinks) await repairLinks();
    else await report(scope);
  }
} catch (error) { console.error('RepoRelief: %s', error.message); process.exitCode = 1; }

// Place the score below the title of the Markdown plan.
function withScore(markdown, score) {
  return score ? markdown.replace('\n\n', () => `\n\n${scoreSummary(score)}\n\n`) : markdown;
}

async function report(scope) {
  const { changed, renames } = scope === null ? readChanges(values.changed) : { changed: [...scope], renames: new Map() };
  skipManagedFiles();
  const report = analyze(files, changed, availablePaths, renames, config, {
    includeLocations: format === 'sarif' || format === 'html', currentYear: new Date().getFullYear(),
    scoped: scope !== null, sizes
  });
  const score = healthScore(report.findings);
  if (values.score) report.score = score;
  const text = checklist ? toChecklist(report) :
    (format === 'json' ? JSON.stringify(report, null, 2) : format === 'sarif' ? JSON.stringify(toSarif(report), null, 2) :
      format === 'table' ? toTable(report) : format === 'html' ? toHtml(report) : withScore(toMarkdown(report), report.score)) + '\n';
  if (values.output === undefined) process.stdout.write(text);
  else {
    const target = resolve(values.output);
    await mkdir(dirname(target), { recursive: true });
    try {
      await writeFile(target, text, { encoding: 'utf8', flag: 'wx' });
    } catch (error) {
      if (error.code === 'EEXIST') throw new Error(`${target} already exists. Choose a new report path.`);
      throw error;
    }
    console.error('Report written to %s', values.output);
  }
  if (threshold && report.findings.some(f => priorities.indexOf(f.priority) <= priorities.indexOf(threshold))) {
    process.exitCode = 2;
  }
  if (minScore !== undefined && score.value < Number(minScore)) {
    console.error('Health score %d/100 (%s) is below the minimum of %s.', score.value, score.grade, minScore);
    process.exitCode = 2;
  }
}
