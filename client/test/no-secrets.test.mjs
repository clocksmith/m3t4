import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const root = fileURLToPath(new URL('../../', import.meta.url));
// Formats that are always private. Google browser keys (AIza...) are public by design and allowed.
const SECRET = new RegExp([
  String.raw`-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----\s*(?:\\n)?\s*[A-Za-z0-9+/]{40}`,
  String.raw`\bgh[pousr]_[A-Za-z0-9]{36}\b`, String.raw`\bgithub_pat_\w{60}`, String.raw`\bsk-ant-[\w-]{40}`,
  String.raw`\bsk-(?:proj-)?[\w-]{40}`, String.raw`\bAKIA[0-9A-Z]{16}\b`, String.raw`\bxox[abprs]-[\w-]{20}`,
  String.raw`\b[sr]k_live_\w{20}`, String.raw`\bnpm_[A-Za-z0-9]{36}\b`, String.raw`\bhf_[A-Za-z0-9]{34}\b`,
].join('|'));

test('no tracked file holds a private key or service token (AGENTS.md)', () => {
  assert.ok(SECRET.test(`token: ghp_${'a1'.repeat(18)}`));
  assert.ok(!SECRET.test(`apiKey: 'AIza${'a'.repeat(35)}'`));
  const files = execFileSync('git', ['ls-files', '-z', '--', '.', ':(exclude,glob)**/node_modules/**'], { cwd: root, encoding: 'utf8', maxBuffer: 1 << 26 }).split('\0').filter(Boolean);
  const found = files.filter((file) => {
    const stat = lstatSync(root + file, { throwIfNoEntry: false });
    return stat?.isFile() && stat.size < 2_000_000 && SECRET.test(readFileSync(root + file, 'utf8'));
  });
  assert.ok(files.length > 100);
  // Names only: never print the match.
  assert.deepEqual(found, []);
});
