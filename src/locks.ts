/**
 * In-process keyed mutex. Every state transition on one template or sandbox runs under its own key so that a slow
 * virtax call (a fork, a hibernate, a delete) never interleaves with another change to the same thing. Different
 * keys run concurrently. A waiter always runs after the holder it waited for has released the key.
 */
export class KeyedMutex {
  readonly #tails = new Map<string, Promise<void>>();

  async with<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.#tails.get(key) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => gate);
    this.#tails.set(key, tail);

    await previous;
    try {
      return await fn();
    } finally {
      release();
      // If nobody queued behind us, drop the entry so the map does not grow without bound.
      if (this.#tails.get(key) === tail) this.#tails.delete(key);
    }
  }

  /** Number of keys with an active holder or waiter. Useful in tests and diagnostics. */
  get size(): number {
    return this.#tails.size;
  }
}
