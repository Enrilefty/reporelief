import test from 'node:test';
import assert from 'node:assert/strict';
import { analyze } from '../src/analyze.js';

test('detects leaked personal absolute local paths in docs outside fenced code blocks', () => {
  const report = analyze({
    'README.md': [
      '# Project',
      '## Setup',
      'Run from /Users/alice/projects/demo/run.sh',
      '```bash',
      'cd /Users/bob/secret-ignored-fence',
      '```',
      'Placeholder example: /Users/username/project and /home/user/app. Generic home: /home/user.'
    ].join('\n'),
    'docs/windows.txt': 'Config at C:\\Users\\charlie\\AppData\\config.json',
    'src/index.js': 'const p = "/Users/dev-in-code/file.js";'
  }, [], ['README.md', 'docs/windows.txt', 'src/index.js'], new Map(), undefined, { includeLocations: true });

  const leaks = report.findings.filter(f => f.id.startsWith('docs.local-paths:'));
  assert.equal(leaks.length, 2);
  assert.deepEqual(leaks[0].evidence, ['README.md:3: /Users/alice/projects/demo/run.sh']);
  assert.deepEqual(leaks[0].locations, [{ path: 'README.md', line: 3 }]);
  assert.deepEqual(leaks[1].evidence, ['docs/windows.txt:1: C:\\Users\\charlie\\AppData\\config.json']);
});
