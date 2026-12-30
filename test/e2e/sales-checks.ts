import assert from 'node:assert/strict';
import { callGrula, environmentId } from './grula.ts';

export interface Case {
  id: string;
  customer: string;
  product: string;
  step: string;
  status: string;
  belowAmount: number;
  aboveAmount: number;
  correctedAmount: number;
}

interface UncheckedLine {
  document: string;
  product: string;
  reason: string;
  missingDriver: string | null;
}

const timeoutMilliseconds = 60_000;

export async function readUncheckedLines(): Promise<UncheckedLine[]> {
  const { items } = await callGrula<{ items: UncheckedLine[] }>('GET', `/api/v1/sales-checks/unchecked-lines?environmentId=${environmentId}&pageIndex=1&itemsPerPage=100`);
  return items;
}

/** Waits until Grula has checked everything it was sent. */
export async function readCases(): Promise<Case[]> {
  for (const end = Date.now() + timeoutMilliseconds; ; ) {
    const { steps } = await callGrula<{ steps: { pendingCount: number }[] }>('GET', `/api/v1/sales-checks/overview?environmentId=${environmentId}`);
    if (steps.every(({ pendingCount }) => pendingCount === 0)) break;
    assert.ok(Date.now() < end, 'Grula did not check the lines in time');
    await new Promise((resolve) => setTimeout(resolve, 500));
  }

  const { items } = await callGrula<{ items: Case[] }>('GET', `/api/v1/sales-checks/cases?environmentId=${environmentId}&pageIndex=1&itemsPerPage=100`);
  return items;
}
