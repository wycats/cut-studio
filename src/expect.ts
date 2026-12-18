/**
 * Require a present value before continuing an operation.
 *
 * Rejects only null and undefined; false, zero and empty strings are present.
 * Use domain validation for other requirements and for failures with typed errors.
 */
export function expect<T>(value: T | null | undefined, message: string): asserts value is T {
  if (value === null || value === undefined) {
    throw new Error(message);
  }
}
