/**
 * `work`'s answer, or undefined if it fails or has not come within `ms`.
 *
 * The abandoned request is not cancelled: it runs on and fills its cache, so
 * the next reader gets the live answer.
 */
export async function within<T>(
  work: Promise<T>,
  ms: number,
): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), ms);
  });
  try {
    // A source that throws is a source that did not answer: same branch.
    return await Promise.race([work.catch(() => undefined), deadline]);
  } finally {
    clearTimeout(timer);
  }
}
