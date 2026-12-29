/** After an error it starts nothing new and waits for what already runs, so that nothing changes an ERP after the caller gave up. */
export async function mapConcurrently<T, R>(items: T[], limit: number, map: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  let hasFailed = false;

  const work = async (): Promise<void> => {
    while (next < items.length && !hasFailed) {
      const index = next++;

      try {
        results[index] = await map(items[index] as T);
      } catch (error) {
        hasFailed = true;
        throw error;
      }
    }
  };

  const workers = await Promise.allSettled(Array.from({ length: Math.min(limit, items.length) }, work));
  const failed = workers.find((worker) => worker.status === 'rejected');
  if (failed) throw failed.reason;
  return results;
}

export function chunk<T>(items: T[], size: number): T[][] {
  return Array.from({ length: Math.ceil(items.length / size) }, (_, index) => items.slice(index * size, (index + 1) * size));
}
