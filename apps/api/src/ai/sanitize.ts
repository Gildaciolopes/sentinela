/** Longest site, device or equipment name that goes into a prompt. */
export const NAME_MAX = 80;

/**
 * A user-controlled string made safe to place between double quotes in a prompt: control
 * characters and newlines become spaces (a name cannot start a new line or section), double quotes
 * become single quotes (it cannot close its own quotation), runs of spaces collapse, and the
 * result is capped at `max` characters.
 */
export function promptText(value: string, max: number = NAME_MAX): string {
  return (
    value
      // eslint-disable-next-line no-control-regex
      .replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ') // line and paragraph separators fall to \s below
      .replace(/["\u201c\u201d]/g, "'")
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, max)
      .trim()
  );
}
