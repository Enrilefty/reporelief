import { test } from 'node:test';
import assert from 'node:assert/strict';
import { analyze } from '../src/analyze.js';
import { analyze as browserAnalyze } from '../docs/analyze.js';
import { localizeReport } from '../docs/i18n.js';

const id = 'files.json-duplicate-key';
const findings = (files, config = {}) => analyze({ ...files, '.reporeliefrc.json': JSON.stringify(config) })
  .findings.filter(f => f.id.startsWith(id));
const evidence = text => findings({ 'a.json': text }).flatMap(f => f.evidence);

test('reports the path, line and name of a duplicate key', () => {
  for (const [text, ...expected] of [
    ['{\n  "a": 1,\n  "b": 2,\n  "a": 3\n}', 'a.json:4: "a" (first at line 2)'],
    // Every repeat is listed, also on one line.
    ['{ "a": 1, "a": 2, "a": 3 }', 'a.json:1: "a" (first at line 1)', 'a.json:1: "a" (first at line 1)'],
    ['{\r\n"a": 1,\r\n"a": 2\r\n}', 'a.json:3: "a" (first at line 2)'],
    // Nested objects, objects in lists, and an outer key repeated after a nested object.
    ['{\n"x": {\n"a": 1,\n"a": 2\n}\n}', 'a.json:4: "a" (first at line 3)'],
    ['[\n{ "a": 1 },\n{ "b": [],\n"b": {} }\n]', 'a.json:4: "b" (first at line 3)'],
    ['{\n"a": { "b": 1 },\n"a": { "b": 2 }\n}', 'a.json:3: "a" (first at line 2)'],
    // An escape can spell the same key in another way.
    ['{\n"a": 1,\n"\\u0061": 2\n}', 'a.json:3: "a" (first at line 2)'],
    ['{ "__proto__": 1, "__proto__": 2 }', 'a.json:1: "__proto__" (first at line 1)'],
    ['\uFEFF{ "": 1, "": 2 }', 'a.json:1: "" (first at line 1)']
  ]) assert.deepEqual(evidence(text), expected, text);
});

test('reads the comments and trailing commas of a tsconfig.json', () => {
  assert.deepEqual(evidence('{\n// "a": 0,\n"a": 1, /* "a": 0,\n*/\n"b": "// \\" {",\n"a" /* note */ : 2,\n}'),
    ['a.json:6: "a" (first at line 3)']);
  assert.deepEqual(evidence('{\n  // "strict": false,\n  "strict": true, /* "strict": 1 */\n}'), []);
});

test('accepts clean JSON and equal names in different places', () => {
  for (const text of [
    '{}', '[]', '"a"', '', '{ "a": 1, "A": 2 }',
    '{ "a": { "a": { "a": 1 } } }',
    '[{ "a": 1 }, { "a": 2 }]',
    '{ "a": "b", "b": "a", "c": ["a", "a"] }',
  ]) assert.deepEqual(evidence(text), [], text);
});

test('limits the npm comment exception to package manifest roots', () => {
  const text = '{ "//": 1, "//": 2 }';
  assert.equal(evidence(text).length, 1);
  assert.deepEqual(findings({ 'packages/app/package.json': text }), []);
  assert.equal(findings({ 'package.json': '{"settings":' + text + '}' }).length, 1);
});

test('does not guess about broken JSON or other formats', () => {
  for (const text of ['{ "a": 1, "a": 2', '{ "a": 1, "a": 2 ]', '{ "a": 1, "a": 2 }}', '{ "a": 1, "a": "open }', '{ "a": 1, "a": 2 } /* open']) {
    assert.deepEqual(evidence(text), [], text);
  }
  assert.deepEqual(findings({ 'a.js': '({ "a": 1, "a": 2 })', 'a.json5': '{ "a": 1, "a": 2 }' }), []);
});

test('handles deep nesting without running out of stack', () => {
  const depth = 100000;
  assert.deepEqual(evidence('{"a":'.repeat(depth) + '1' + '}'.repeat(depth)), []);
});

test('findings can be configured, located, translated and reproduced in the browser', () => {
  const files = { 'config/a.json': '{\n"a": 1,\n"a": 2,\n"a": 3\n}\n' };
  const report = analyze(files, [], undefined, undefined, undefined, { includeLocations: true });
  const [finding, ...others] = report.findings.filter(f => f.id.startsWith(id));
  assert.deepEqual(others, []);
  assert.equal(finding.id, `${id}:config/a.json`);
  assert.equal(finding.priority, 'medium');
  assert.deepEqual(finding.locations, [{ path: 'config/a.json', line: 3 }, { path: 'config/a.json', line: 4 }]);
  assert.deepEqual(browserAnalyze(files), analyze(files));

  const translated = localizeReport(report, 'pt-BR').findings.find(f => f.id === finding.id);
  assert.deepEqual(translated.evidence,
    ['config/a.json:3: "a" (primeira ocorrência na linha 2)', 'config/a.json:4: "a" (primeira ocorrência na linha 2)']);
  for (const part of ['title', 'action']) assert.notEqual(translated[part], finding[part]);

  assert.equal(findings(files, { severity: { [id]: 'high' } })[0].priority, 'high');
  assert.deepEqual(findings(files, { severity: { [id]: 'off' } }), []);
  assert.deepEqual(findings(files, { ignore: ['config'] }), []);
});
