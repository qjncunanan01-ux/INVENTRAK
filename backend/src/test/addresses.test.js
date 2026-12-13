// Saved delivery addresses: several per account, one default, owned by the
// signed-in account only.
//
// The problem this fixes: a customer with a café and a kiosk retyped the
// address at every courier checkout and could keep only one. The list lives on
// the account row, so both backends must agree on every rule — first saved
// address is the default, deleting the default promotes another, and an
// address id from another account is invisible.
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert');
const {
  MAX_ADDRESSES,
  parseAddresses,
  addAddress,
  updateAddress,
  removeAddress,
} = require('../account/addresses');
const { sqlite, npmfree, bootBoth, teardown, call } = require('./harness');

before(async() => {
  await bootBoth();
});

after(() => {
  teardown();
});

const sample = (n, extra = {}) => ({
  label: `Branch ${n}`,
  recipient: `Recipient ${n}`,
  phone: '09171234567',
  address: `${n} Mabini Street, Barangay San Roque, Marikina City`,
  ...extra,
});

describe('saved address rules (pure)', () => {
  test('the stored form is read back as a list, and junk becomes an empty list', () => {
    assert.deepStrictEqual(parseAddresses(null), []);
    assert.deepStrictEqual(parseAddresses('not json'), []);
    assert.deepStrictEqual(parseAddresses('{"a":1}'), []);
    const list = parseAddresses(JSON.stringify([{ id: 1, label: 'Main', recipient: 'A', address: 'Somewhere' }]));
    assert.strictEqual(list.length, 1);
    assert.strictEqual(list[0].label, 'Main');
    assert.strictEqual(list[0].is_default, true, 'a list with no flag still has one default');
  });

  test('the first saved address is the default; later ones are not', () => {
    const first = addAddress([], sample(1));
    assert.ok(first.ok);
    assert.strictEqual(first.address.is_default, true);
    const second = addAddress(first.list, sample(2));
    assert.ok(second.ok);
    assert.strictEqual(second.address.is_default, false);
    assert.strictEqual(second.list.filter(a => a.is_default).length, 1);
  });

  test('saving with is_default moves the flag instead of adding a second one', () => {
    const one = addAddress([], sample(1));
    const two = addAddress(one.list, sample(2, { is_default: true }));
    assert.strictEqual(two.address.is_default, true);
    assert.strictEqual(two.list.filter(a => a.is_default).length, 1);
    assert.strictEqual(two.list.find(a => a.id === one.address.id).is_default, false);
  });

  test('required fields and the length limits are enforced', () => {
    assert.strictEqual(addAddress([], { label: '', recipient: 'A', address: 'X' }).ok, false);
    assert.strictEqual(addAddress([], { label: 'L', recipient: '', address: 'X' }).ok, false);
    const tooLong = addAddress([], sample(1, { address: 'x'.repeat(301) }));
    assert.strictEqual(tooLong.ok, false);
    assert.match(tooLong.details.address, /300/);
    const badPhone = addAddress([], sample(1, { phone: 'call me' }));
    assert.strictEqual(badPhone.ok, false);
    const noPhone = addAddress([], sample(1, { phone: '' }));
    assert.strictEqual(noPhone.ok, true, 'the phone is optional');
  });

  test('an account can save at most ten addresses', () => {
    let list = [];
    for (let i = 1; i <= MAX_ADDRESSES; i += 1) {
      const added = addAddress(list, sample(i));
      assert.ok(added.ok, `address ${i} should save`);
      list = added.list;
    }
    const eleventh = addAddress(list, sample(11));
    assert.strictEqual(eleventh.ok, false);
    assert.match(eleventh.error, /10/);
  });

  test('an edit keeps the fields it was not given', () => {
    const one = addAddress([], sample(1));
    const edited = updateAddress(one.list, one.address.id, { label: 'Main branch' });
    assert.ok(edited.ok);
    assert.strictEqual(edited.address.label, 'Main branch');
    assert.strictEqual(edited.address.address, sample(1).address);
  });

  test('deleting the default promotes the oldest remaining address', () => {
    const one = addAddress([], sample(1));
    const two = addAddress(one.list, sample(2));
    const removed = removeAddress(two.list, one.address.id);
    assert.ok(removed.ok);
    assert.strictEqual(removed.list.length, 1);
    assert.strictEqual(removed.list[0].is_default, true);
    assert.strictEqual(removeAddress([], 99).ok, false);
  });

  test('an edit can move the default, and only the edited row keeps the flag', () => {
    const one = addAddress([], sample(1));
    const two = addAddress(one.list, sample(2));
    const moved = updateAddress(two.list, two.address.id, { is_default: true });
    assert.ok(moved.ok);
    assert.strictEqual(moved.list.find(a => a.id === two.address.id).is_default, true);
    assert.strictEqual(moved.list.filter(a => a.is_default).length, 1);
  });
});

describe('saved addresses over HTTP (both backends)', () => {
  for (const side of [sqlite, npmfree]) {
    const label = side === sqlite ? 'sqlite' : 'npmfree';

    test(`${label}: an anonymous caller gets nothing`, async() => {
      const res = await call(side.url, '/api/addresses');
      assert.strictEqual(res.status, 401);
    });

    test(`${label}: add two, move the default, edit one, delete one`, async() => {
      const token = side.token.customer;

      const empty = await call(side.url, '/api/addresses', { token });
      assert.strictEqual(empty.status, 200);
      assert.deepStrictEqual(empty.json.addresses, []);

      const first = await call(side.url, '/api/addresses', { method: 'POST', token, body: sample(1) });
      assert.strictEqual(first.status, 201, first.text);
      assert.strictEqual(first.json.address.is_default, true);
      assert.strictEqual(first.json.addresses.length, 1);

      const second = await call(side.url, '/api/addresses', { method: 'POST', token, body: sample(2) });
      assert.strictEqual(second.status, 201, second.text);
      assert.strictEqual(second.json.address.is_default, false);

      const promoted = await call(side.url, `/api/addresses/${second.json.address.id}`, {
        method: 'PUT', token, body: { is_default: true },
      });
      assert.strictEqual(promoted.status, 200, promoted.text);
      assert.strictEqual(promoted.json.address.is_default, true);
      assert.strictEqual(promoted.json.addresses.filter(a => a.is_default).length, 1);

      const edited = await call(side.url, `/api/addresses/${second.json.address.id}`, {
        method: 'PUT', token, body: { label: 'Kiosk' },
      });
      assert.strictEqual(edited.status, 200, edited.text);
      assert.strictEqual(edited.json.address.label, 'Kiosk');
      assert.strictEqual(edited.json.address.address, sample(2).address);

      const deleted = await call(side.url, `/api/addresses/${second.json.address.id}`, { method: 'DELETE', token });
      assert.strictEqual(deleted.status, 200, deleted.text);
      assert.strictEqual(deleted.json.addresses.length, 1);
      assert.strictEqual(deleted.json.addresses[0].is_default, true, 'the survivor becomes the default');
    });

    test(`${label}: another account's address id is not found`, async() => {
      const mine = await call(side.url, '/api/addresses', { method: 'POST', token: side.token.customer, body: sample(3) });
      assert.strictEqual(mine.status, 201, mine.text);

      const other = await call(side.url, `/api/addresses/${mine.json.address.id}`, {
        method: 'PUT', token: side.token.admin, body: { label: 'Hijacked' },
      });
      assert.strictEqual(other.status, 404, 'the admin account has no address with that id');

      const otherDelete = await call(side.url, `/api/addresses/${mine.json.address.id}`, {
        method: 'DELETE', token: side.token.admin,
      });
      assert.strictEqual(otherDelete.status, 404);

      // The customer's own list is untouched.
      const list = await call(side.url, '/api/addresses', { token: side.token.customer });
      assert.ok(list.json.addresses.some(a => a.id === mine.json.address.id));
    });

    test(`${label}: an invalid address is refused with per-field details`, async() => {
      const res = await call(side.url, '/api/addresses', {
        method: 'POST', token: side.token.customer, body: { label: '', recipient: 'A', address: '' },
      });
      assert.strictEqual(res.status, 400);
      assert.ok(res.json.details && res.json.details.label);
    });
  }
});
