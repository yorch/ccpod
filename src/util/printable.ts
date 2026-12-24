/**
 * Text that a repo, a downloaded profile or Docker wrote, for the terminal:
 * without escape sequences and other control characters, which could hide or
 * rewrite what ccpod prints. Line breaks and tabs stay.
 */
export function printable(text: string): string {
  return text
    .replaceAll('\r\n', '\n')
    .replace(/(?![\n\t])[\p{Cc}\p{Bidi_Control}]/gu, '?');
}

/** The same for a place where a line break would look like ccpod's own line. */
export function printableLine(text: string): string {
  return printable(text).replace(/[\n\t]/g, '?');
}
