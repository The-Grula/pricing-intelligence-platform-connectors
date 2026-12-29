import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { mapConcurrently } from '../src/concurrency.ts';

test('results keep the order of the items', async () => {
  assert.deepEqual(await mapConcurrently([3, 1, 2], 2, async (item) => (await sleep(item), item * 10)), [30, 10, 20]);
});

test('after an error nothing new starts, and what runs is waited for', async () => {
  const events: string[] = [];
  const work = mapConcurrently(['a', 'b', 'c', 'd'], 2, async (item) => {
    events.push(`${item} starts`);
    if (item === 'a') throw new Error('refused');
    await sleep(10);
    events.push(`${item} ends`);
  });
  await assert.rejects(work, /refused/);
  await sleep(30);
  assert.deepEqual(events, ['a starts', 'b starts', 'b ends']);
});
