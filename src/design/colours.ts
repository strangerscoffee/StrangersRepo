// Made from source.mjs, do not edit. Change scripts/design/source.mjs, then run npm run design.
// The shared light colours for emails and PDFs, with see-through ones worked out on white.

export const emailColours = {
  page: "#edf1f6", // behind everything
  surface: "#ffffff", // solid boxes, windows and rows
  sunk: "#eff0f2", // tracks, insets and fields that can’t be changed, over any other fill
  line: "#e2e4e7", // dividers and the edges of boxes
  text: "#0b1220", // words
  quiet: "#4d5767", // hints, labels and placeholders, never faded further
  accent: "#0062cc", // main buttons, ticks and selected outlines
  onAccent: "#ffffff", // words on accent, or on ok, warn or bad used as a solid fill
  accentText: "#0059ba", // links and quiet button labels
  accentSoft: "#e6effa", // quiet buttons and information
  ok: "#166a36", // done, in range, paid
  okSoft: "#dcf5e3", // behind ok
  warn: "#835000", // due, part done, needs a look
  warnSoft: "#ffecce", // behind warn
  bad: "#b32117", // overdue, out of range, removing
  badSoft: "#ffe4e2", // behind bad
} as const;

export const pdfColours = {
  surface: "#ffffff", // solid boxes, windows and rows
  sunk: "#eff0f2", // tracks, insets and fields that can’t be changed, over any other fill
  line: "#e2e4e7", // dividers and the edges of boxes
  text: "#0b1220", // words
  quiet: "#4d5767", // hints, labels and placeholders, never faded further
  accent: "#0062cc", // main buttons, ticks and selected outlines
  onAccent: "#ffffff", // words on accent, or on ok, warn or bad used as a solid fill
  accentText: "#0059ba", // links and quiet button labels
  accentSoft: "#e6effa", // quiet buttons and information
  ok: "#166a36", // done, in range, paid
  okSoft: "#dcf5e3", // behind ok
  warn: "#835000", // due, part done, needs a look
  warnSoft: "#ffecce", // behind warn
  bad: "#b32117", // overdue, out of range, removing
  badSoft: "#ffe4e2", // behind bad
} as const;
