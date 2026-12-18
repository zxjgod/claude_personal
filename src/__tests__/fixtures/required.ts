/** Preserve falsy values such as the first index or an empty frame.
 * A missing fixture fails at the point of use with a useful stack trace. */
export function required<T>(value: T): NonNullable<T> {
  if (value == null) throw new Error("Expected a value from the test fixture.");
  return value;
}
