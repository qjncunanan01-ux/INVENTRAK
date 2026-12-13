// Saved delivery addresses — one list per ACCOUNT.
//
// A customer with a café and a kiosk needs both addresses on file, and must not
// retype either one at every checkout. The list lives on the account row
// (`users.addresses`) because it is always read and written whole: nothing ever
// queries "which accounts deliver to Marikina", so a separate table would add
// two schemas, two drivers and a join for no query.
//
// The order still stores the address TEXT at submit. Editing a saved address
// later therefore never rewrites an order that has already been placed.
//
// Both backends call these functions, so the rules cannot drift: the Express
// backend (SQLite) and the npm-free backend (JSON/Supabase/Firestore).

const MAX_ADDRESSES = 10;
const LIMITS = { label: 40, recipient: 80, phone: 20, address: 300 };
const PHONE_PATTERN = /^\+?[0-9()\-\s]{7,20}$/;

const text = (value) => (typeof value === 'string' ? value.trim() : '');

// Accepts the stored form (JSON string from SQLite) or a live array (the
// npm-free datasets keep plain objects). Anything unreadable becomes an empty
// list rather than a crash: a corrupted column must not lock the account out of
// checkout.
function parseAddresses(raw) {
  let value = raw;
  if (typeof raw === 'string') {
    try {
      value = JSON.parse(raw);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(value)) return [];
  const list = value
    .filter((row) => row && typeof row === 'object')
    .map((row) => ({
      id: Number(row.id) || 0,
      label: text(row.label),
      recipient: text(row.recipient),
      phone: text(row.phone),
      address: text(row.address),
      is_default: row.is_default === true,
    }))
    .filter((row) => row.id > 0 && row.address);
  return withOneDefault(list);
}

function serializeAddresses(list) {
  return JSON.stringify(Array.isArray(list) ? list : []);
}

// Exactly one default while the list is not empty: the flagged row wins, else
// the first one. Called after every mutation and after every read, so a row
// deleted by an older build cannot leave the list with zero or two defaults.
function withOneDefault(list) {
  const rows = Array.isArray(list) ? list : [];
  if (rows.length === 0) return rows;
  const flagged = rows.find((row) => row.is_default);
  const keeper = flagged || rows[0];
  return rows.map((row) => ({ ...row, is_default: row === keeper }));
}

// Validates one address. `partial` is true for an edit, where a missing key
// means "keep what is stored" rather than "blank it".
function validateAddress(input, { partial = false } = {}) {
  const body = input && typeof input === 'object' ? input : {};
  const details = {};
  const value = {};

  const check = (key, required) => {
    if (!Object.prototype.hasOwnProperty.call(body, key)) {
      if (!partial && required) details[key] = 'This field is required.';
      return;
    }
    value[key] = text(body[key]);
    if (!value[key] && required) details[key] = 'This field is required.';
    else if (value[key].length > LIMITS[key]) details[key] = `Use ${LIMITS[key]} characters or fewer.`;
  };

  check('label', true);
  check('recipient', true);
  check('phone', false);
  check('address', true);

  if (!details.phone && value.phone && !PHONE_PATTERN.test(value.phone)) {
    details.phone = 'Enter a valid phone number, or leave it blank.';
  }

  if (Object.keys(details).length > 0) {
    return { ok: false, error: 'Check the address details.', details };
  }
  if (body.is_default !== undefined) value.is_default = body.is_default === true;
  return { ok: true, value };
}

function nextId(list) {
  return list.reduce((max, row) => Math.max(max, Number(row.id) || 0), 0) + 1;
}

function findAddress(list, id) {
  const wanted = Number(id);
  return list.find((row) => Number(row.id) === wanted) || null;
}

function addAddress(list, input) {
  const rows = parseAddresses(list);
  if (rows.length >= MAX_ADDRESSES) {
    return { ok: false, error: `You can save up to ${MAX_ADDRESSES} addresses. Delete one first.` };
  }
  const checked = validateAddress(input);
  if (!checked.ok) return checked;

  const address = {
    id: nextId(rows),
    label: checked.value.label,
    recipient: checked.value.recipient,
    phone: checked.value.phone || '',
    address: checked.value.address,
    // The first address is the default, so a customer never has to remember to
    // pick one before their first courier order.
    is_default: rows.length === 0 || checked.value.is_default === true,
  };
  // The new row wins the flag, so the old default must give it up first —
  // withOneDefault keeps the FIRST flagged row, which would be the old one.
  const kept = address.is_default ? rows.map((row) => ({ ...row, is_default: false })) : rows;
  return { ok: true, list: withOneDefault([...kept, address]), address };
}

function updateAddress(list, id, input) {
  const rows = parseAddresses(list);
  const existing = findAddress(rows, id);
  if (!existing) return { ok: false, status: 404, error: 'Address not found.' };

  const checked = validateAddress(input, { partial: true });
  if (!checked.ok) return checked;

  const updated = { ...existing, ...checked.value, id: existing.id };
  if (checked.value.is_default === false) {
    // The default cannot be cleared: some address has to hold the flag. To move
    // it, send `is_default: true` for the address that should win.
    updated.is_default = existing.is_default;
  }
  const list_ = rows.map((row) => {
    if (row.id === existing.id) return updated;
    // Promoting this address clears the flag on the others, or it would never
    // take effect (withOneDefault keeps the first flagged row).
    return updated.is_default ? { ...row, is_default: false } : row;
  });
  return { ok: true, list: withOneDefault(list_), address: updated };
}

function removeAddress(list, id) {
  const rows = parseAddresses(list);
  const existing = findAddress(rows, id);
  if (!existing) return { ok: false, status: 404, error: 'Address not found.' };
  return { ok: true, list: withOneDefault(rows.filter((row) => row.id !== existing.id)) };
}

module.exports = {
  MAX_ADDRESSES,
  parseAddresses,
  serializeAddresses,
  addAddress,
  updateAddress,
  removeAddress,
};
