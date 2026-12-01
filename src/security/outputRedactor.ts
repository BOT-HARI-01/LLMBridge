import { redactSecrets } from './sensitivePathDetector';

export const DEFAULT_MAX_OUTPUT = 5 * 1024 * 1024; // 5 MiB

/** Result of bounding tool output */
export interface BoundedOutput {
  text: string;
  truncated: boolean;
}

/**
 * Redact secrets and cap output size.
 * Capping is done on UTF-8 byte length to match the file-size settings semantics.
 */
export function boundAndRedact(text: string, maxBytes = DEFAULT_MAX_OUTPUT): BoundedOutput {
  const redacted = redactSecrets(text);
  const byteLength = Buffer.byteLength(redacted, 'utf8');
  if (byteLength <= maxBytes) {
    return { text: redacted, truncated: false };
  }
  // Truncate on a byte boundary without splitting multi-byte characters
  const buf = Buffer.from(redacted, 'utf8');
  const sliced = buf.subarray(0, maxBytes).toString('utf8');
  return {
    text: `${sliced}\n... [TRUNCATED at ${maxBytes} bytes]`,
    truncated: true,
  };
}

/** Strip sensitive query params from a URL for safe audit logging */
export function sanitizeUrlForLog(url: string | undefined): string {
  if (!url) return '';
  return url.split('?')[0];
}