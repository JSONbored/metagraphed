/** Resolves after `ms` on the real clock: a lane's wait before it asks again. */
export function pause(ms: number): Promise<void> {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}
