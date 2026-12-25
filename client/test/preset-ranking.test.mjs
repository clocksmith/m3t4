import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

// tools/rank-presets.mjs writes both files; data/README.md says the second is a copy.
test('the browser copy of the preset ranking matches the original', () => {
  const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
  assert.equal(read('../data/preset-ranking.v1.json'), read('../../data/preset-ranking.v1.json'));
});
