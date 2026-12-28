import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawnSync } from 'node:child_process';
import { parseConfig, rules } from '../src/config.js';
import { analyze } from '../src/analyze.js';

const cli = fileURLToPath(new URL('../bin/reporelief.js', import.meta.url));
const run = (...args) => execFileSync(process.execPath, [cli, ...args], { encoding: 'utf8' });

test('--list-rules --format json prints exactly the registered rules', () => {
  assert.deepEqual(JSON.parse(run('--list-rules', '--format', 'json')), rules);
  assert.deepEqual(JSON.parse(run('--list-rules', '--json')), rules);
  assert.equal(new Set(rules.map(rule => rule.id)).size, rules.length);
  for (const rule of rules) {
    assert.ok(['high', 'medium', 'low'].includes(rule.severity), rule.id);
    assert.ok(rule.description && !rule.description.includes('\n'), rule.id);
  }
});

test('--list-rules prints one table row per registered rule', () => {
  const lines = run('--list-rules').trimEnd().split('\n');
  assert.match(lines[0], /^Rule\s+Severity\s+Description$/);
  assert.equal(lines.length, rules.length + 1);
  rules.forEach((rule, index) => {
    const row = lines[index + 1];
    assert.ok(row.startsWith(rule.id), row);
    assert.ok(row.includes(rule.severity), row);
    assert.ok(row.endsWith(rule.description), row);
  });
});

test('every registered rule is accepted in severity config and listed in the schema', async () => {
  const severity = Object.fromEntries(rules.map(rule => [rule.id, 'off']));
  assert.deepEqual(parseConfig(JSON.stringify({ severity })).severity, severity);
  const schema = JSON.parse(await readFile(new URL('../reporelief.schema.json', import.meta.url), 'utf8'));
  assert.deepEqual(
    Object.keys(schema.properties.severity.properties).sort(),
    rules.map(rule => rule.id).sort()
  );
});

test('findings use the registered default severity', () => {
  const report = analyze({
    'package.json': '{}',
    'src/big.js': '// TODO: split\n' + 'const x = 1;\n'.repeat(401)
  });
  const defaults = new Map(rules.map(rule => [rule.id, rule.severity]));
  const families = new Set(report.findings.map(finding => finding.id.split(':', 1)[0]));
  for (const id of ['docs.readme', 'ci.missing', 'ci.npm-test', 'ci.npm-lint', 'ci.npm-build',
    'license.missing', 'community.contributing', 'community.security',
    'community.code-of-conduct', 'tests.mapping', 'size', 'debt']) {
    assert.ok(families.has(id), id);
  }
  for (const finding of report.findings) {
    assert.equal(finding.priority, defaults.get(finding.id.split(':', 1)[0]), finding.id);
  }
});

test('--list-rules rejects scan options and a directory', () => {
  for (const args of [
    ['--list-rules', '--format', 'markdown'],
    ['--list-rules', '--score'],
    ['--list-rules', '--config', 'x.json'],
    ['--list-rules', '.'],
    ['--list-rules', '--init'],
    ['--list-rules', '--watch']
  ]) {
    const result = spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8' });
    assert.equal(result.status, 1, args.join(' '));
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /--list-rules/);
  }
});
