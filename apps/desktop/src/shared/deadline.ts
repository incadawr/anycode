/**
 * Settles with `work`, or rejects with `onTimeout()` after `ms`.
 *
 * This does NOT cancel `work`: it keeps running and may still take effect after
 * the deadline. A late rejection is absorbed, so it never surfaces as an
 * unhandled rejection.
 */
export function withDeadline<T>(work: Promise<T>, ms: number, onTimeout: () => Error): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(onTimeout()), ms);
    work.then(
      value => { clearTimeout(timer); resolve(value); },
      error => { clearTimeout(timer); reject(error); },
    );
  });
}
