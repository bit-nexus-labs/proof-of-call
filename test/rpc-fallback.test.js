import { test } from 'node:test';
import assert from 'node:assert/strict';
import { withReadFallback } from '../src/solana.js';

test('a failed read goes to the fallback node', async () => {
  const calls = [];
  const primary = async (m) => { calls.push(['main', m]); throw new Error('broker: node error'); };
  const fallback = async (m) => { calls.push(['public', m]); return { value: [1] }; };
  const rpc = withReadFallback(primary, fallback, () => {});
  assert.deepEqual(await rpc('getMultipleAccounts', [[]]), { value: [1] });
  assert.deepEqual(calls, [['main', 'getMultipleAccounts'], ['public', 'getMultipleAccounts']]);
});

test('a working main node is used alone', async () => {
  let used = 0;
  const rpc = withReadFallback(async () => 'ok', async () => { used++; }, () => {});
  assert.equal(await rpc('getAccountInfo', []), 'ok');
  assert.equal(used, 0);
});
