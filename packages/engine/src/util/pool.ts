/**
 * Small promise pool: at most `limit` tasks in flight, results by index, so
 * concurrency never changes the output order.
 */
export async function runWithConcurrency<T>(
  tasks: (() => Promise<T>)[],
  limit: number,
): Promise<T[]> {
  const results = new Array<T>(tasks.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, tasks.length) }, async () => {
    while (next < tasks.length) {
      const index = next;
      next += 1;
      results[index] = (await tasks[index]!()) as T;
    }
  });
  await Promise.all(workers);
  return results;
}
