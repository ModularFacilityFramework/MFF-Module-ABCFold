// Homo-oligomer on the Run tab: how many copies of the first protein every
// engine is given. The same rule is checked again by the server
// (backend/services/copies.js).
export const MAX_COPIES = 50;
export const COPIES_MESSAGE = `Copies must be a whole number from 1 to ${MAX_COPIES}.`;

// The number typed in the box, or null when it is not a whole number from 1 to
// 50 (0, 51, 2.5, "two", empty).
export function copiesNumber(text) {
  const typed = String(text === undefined || text === null ? '' : text).trim();
  if (!/^\d{1,4}$/.test(typed)) return null;
  const n = Number(typed);
  return n >= 1 && n <= MAX_COPIES ? n : null;
}
