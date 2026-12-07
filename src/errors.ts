/** A failure a tool should show to the caller as a tool error, not a protocol crash. */
export class BackendError extends Error {
  readonly unavailable: boolean;

  constructor(message: string, options?: { unavailable?: boolean; cause?: unknown }) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause });
    this.name = "BackendError";
    this.unavailable = options?.unavailable ?? false;
  }
}

export function requireConfirm(confirm: boolean | undefined, action: string): void {
  if (confirm !== true) {
    throw new BackendError(`${action} was not performed. Call again with confirm set to true to run it.`);
  }
}

export function assertSafeId(value: string, label: string): string {
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 200 || /[\\/\0]/.test(trimmed) || trimmed.includes("..")) {
    throw new BackendError(`${label} is missing or not a single path segment.`);
  }
  return trimmed;
}
