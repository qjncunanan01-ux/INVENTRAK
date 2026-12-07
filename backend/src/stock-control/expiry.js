'use strict';

// Best-before handling shared by both backends.
//
// A date read off a label can be today or later, never earlier. An earlier
// date is a typo (usually the year), and filing it creates a lot that FEFO
// consumes first plus a best-before alert for stock that "expired" before it
// was received — wrong stock, wrong money. Today is allowed: stock received in
// the morning can legitimately expire that evening.
//
// The parse rule is strict ISO YYYY-MM-DD with a real calendar date, so
// 2027-02-31 is refused (V8 parses it as Mar 3, hence the round-trip check).
// ISO date strings sort lexicographically, so the past comparison needs no
// Date arithmetic and avoids timezone traps.

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

function todayIso(now = new Date()) {
  return now.toISOString().slice(0, 10);
}

function isPastExpiry(value, now = new Date()) {
  if (value === undefined || value === null || value === '') return false;
  return String(value).slice(0, 10) < todayIso(now);
}

// Parse one best-before field. Blank means "no date" and yields { value: null };
// anything invalid yields { error } with a caller-ready message. Callers that
// already validated the format (the physical-count routes) can use
// isPastExpiry directly instead.
function parseExpiryDate(input, now = new Date()) {
  if (input === undefined || input === null || String(input).trim() === '') return { value: null };
  // A full ISO timestamp is accepted and reduced to its date part.
  const date = String(input).trim().slice(0, 10);
  const asDate = new Date(`${date}T00:00:00Z`);
  if (!ISO_DATE.test(date) || Number.isNaN(asDate.getTime()) || asDate.toISOString().slice(0, 10) !== date) {
    return { error: 'expiry_date must be a valid date (YYYY-MM-DD)' };
  }
  if (isPastExpiry(date, now)) return { error: 'expiry_date cannot be in the past' };
  return { value: date };
}

module.exports = { parseExpiryDate, isPastExpiry };
