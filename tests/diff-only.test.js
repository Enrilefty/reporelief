import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const cli = resolve('bin/reporelief.js');

function git(cwd, ...args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  });
}

test('--diff-only scopes checks to modified and staged files in Git', () => {
  const dir = mkdtempSync(join(tmpdir(), 'reporelief-diff-only-'));
  try {
    git(dir, 'init');
    mkdirSync(join(dir, 'docs'), { recursive: true });
    writeFileSync(join(dir, 'README.md'), '# Demo\n\n## Setup\nRun it.\n\n## Testing\nTest it.\n\n## Usage\nUse it.\n');
    writeFileSync(join(dir, 'docs/untouched.md'), 'Broken [link](missing-untouched.md)\n');
    writeFileSync(join(dir, 'docs/staged.md'), 'Clean doc.\n');
    writeFileSync(join(dir, 'docs/unstaged.md'), 'Clean doc.\n');
    git(dir, 'add', '.');
    git(dir, 'commit', '-m', 'init');

    const clean = spawnSync(process.execPath, [cli, dir, '--diff-only', '--json', '--fail-on', 'low'], { encoding: 'utf8' });
    assert.equal(clean.status, 0, clean.stderr);
    assert.deepEqual(JSON.parse(clean.stdout).findings, []);

    // Modify one staged file and one unstaged file with broken links
    writeFileSync(join(dir, 'docs/staged.md'), 'Broken [staged](missing-staged.md)\n');
    git(dir, 'add', 'docs/staged.md');
    writeFileSync(join(dir, 'docs/unstaged.md'), 'Broken [unstaged](missing-unstaged.md)\n');

    const res = spawnSync(process.execPath, [cli, dir, '--diff-only', '--json'], { encoding: 'utf8' });
    assert.equal(res.status, 0, res.stderr);
    const report = JSON.parse(res.stdout);
    const linkFindings = report.findings.filter(f => f.id.startsWith('docs.link:'));
    assert.equal(linkFindings.length, 2, 'expected docs.link findings only for modified/staged docs');
    const evidenceText = linkFindings.flatMap(f => f.evidence).join('\n');
    assert.match(evidenceText, /docs\/staged\.md/);
    assert.match(evidenceText, /docs\/unstaged\.md/);
    assert.doesNotMatch(evidenceText, /docs\/untouched\.md/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('--diff-only falls back gracefully outside a Git repository', () => {
  const dir = mkdtempSync(join(tmpdir(), 'reporelief-nogit-'));
  try {
    writeFileSync(join(dir, 'README.md'), '# Demo\n');
    const res = spawnSync(process.execPath, [cli, dir, '--diff-only', '--json'], { encoding: 'utf8' });
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stderr, /Git repository/i);
    const report = JSON.parse(res.stdout);
    assert.ok(Array.isArray(report.findings));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
