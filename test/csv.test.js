import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../bin/reporelief.js', import.meta.url));
const header = 'severity,rule_id,file,line,message\r\n';

test('CSV respects rule filters, locations, exit thresholds and file output', async t => {
  const root = await mkdtemp(join(tmpdir(), 'reporelief-csv-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const run = (...args) => spawnSync(process.execPath,
    [cli, root, '--only', 'debt', '--format', 'csv', ...args], { encoding: 'utf8' });
  const empty = run();
  assert.equal(empty.status, 0, empty.stderr);
  assert.equal(empty.stdout, header);

  await writeFile(join(root, 'a,b.js'), '// TODO\n\n// FIXME\n');
  const report = run('--fail-on', 'low');
  assert.equal(report.status, 2, report.stderr);
  assert.equal(report.stdout, header +
    'low,debt,"a,b.js",1,Triage maintenance markers\r\n' +
    'low,debt,"a,b.js",3,Triage maintenance markers\r\n');
  const target = join(root, 'out.csv');
  const saved = run('--output', target);
  assert.equal(saved.status, 0, saved.stderr);
  assert.equal(saved.stdout, '');
  assert.equal(await readFile(target, 'utf8'), report.stdout);
  assert.equal(run('--json').status, 1);
  assert.equal(run('--score').status, 1);
});

test('CSV escapes special characters and leaves unavailable locations empty', async () => {
  const { toCsv } = await import('../src/csv.js');
  const findings = [
    { priority: 'medium', id: 'size:lib/a', title: 'Review "one", then\ntwo',
      locations: [{ path: 'lib/a\rb.js' }] },
    { priority: 'low', id: 'debt:ambiguous', title: 'A "quote"', locations: [null] },
    { priority: 'high', id: 'ci.missing', title: 'Add CI' }
  ];
  assert.equal(toCsv({ findings }), header +
    'medium,size,"lib/a\rb.js",,"Review ""one"", then\ntwo"\r\n' +
    'low,debt,,,"A ""quote"""\r\n' +
    'high,ci.missing,,,Add CI\r\n');
});

test('CSV preserves formula-like filenames as spreadsheet text', async () => {
  const { toCsv } = await import('../src/csv.js');
  const findings = [{ priority: 'low', id: 'debt', title: 'Review', locations: [{ path: '=notes.js', line: 2 }] }];
  assert.equal(toCsv({ findings }), header + "low,debt,'=notes.js,2,Review\r\n");
});
