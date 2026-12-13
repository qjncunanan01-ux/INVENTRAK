import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, ScrollView, StyleSheet, Text, TextInput, TouchableOpacity, View } from 'react-native';
import MaterialCommunityIcons from '@expo/vector-icons/MaterialCommunityIcons';
import { createAddress, deleteAddress, listAddresses, updateAddress } from '../../api';
import { useThemeColors } from '../../theme-context';
import Dialog from '../../Dialog';

// Where the customer's delivery addresses live. A café with two branches keeps
// both and picks one at checkout instead of retyping either. One address is
// always the default; saving the first one makes it the default automatically.
//
// Everything here is text entry, so the screen works without a camera — the
// demo devices cannot use one (see AGENTS.md, Mobile UI).

const EMPTY_FORM = { label: '', recipient: '', phone: '', address: '' };
// Mirrors the limits in backend/src/account/addresses.js. Here they only cap the
// text fields, so the server stays the one that decides.
const LIMITS = { label: 40, recipient: 80, phone: 20, address: 300 };

export default function AddressesScreen() {
  const { colors } = useThemeColors();
  const styles = useMemo(() => createStyles(colors), [colors]);

  const [addresses, setAddresses] = useState([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  // null = the form is closed, 0 = adding a new address, otherwise the id of
  // the address being edited.
  const [editingId, setEditingId] = useState(null);
  const [form, setForm] = useState(EMPTY_FORM);
  const [pendingDelete, setPendingDelete] = useState(null);
  // A ref, not state: two taps in the same tick both read the old state and
  // would fire the delete twice, which then surfaces "Address not found"
  // after the address is already gone.
  const deletingRef = useRef(false);

  const load = useCallback(async() => {
    setError('');
    try {
      const data = await listAddresses({});
      setAddresses(data.addresses || []);
    } catch (err) {
      setError(err.message || 'Could not load your addresses.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const startAdd = () => {
    setEditingId(0);
    setForm(EMPTY_FORM);
    setError('');
  };

  const startEdit = (address) => {
    setEditingId(address.id);
    setForm({
      label: address.label || '',
      recipient: address.recipient || '',
      phone: address.phone || '',
      address: address.address || '',
    });
    setError('');
  };

  const change = (key, value) => setForm((previous) => ({ ...previous, [key]: value }));

  // Only "required" is checked here: each field already stops at its limit
  // through maxLength, and the server checks the phone shape.
  const missing = (key) => (form[key].trim() ? '' : 'This field is required.');

  const save = async() => {
    setError('');
    for (const key of ['label', 'recipient', 'address']) {
      const problem = missing(key);
      if (problem) {
        setError(problem);
        return;
      }
    }
    setSaving(true);
    try {
      const body = {
        label: form.label.trim(),
        recipient: form.recipient.trim(),
        phone: form.phone.trim(),
        address: form.address.trim(),
      };
      const result = editingId === 0
        ? await createAddress(body)
        : await updateAddress({ id: editingId }, body);
      setAddresses(result.addresses || []);
      setEditingId(null);
      setForm(EMPTY_FORM);
    } catch (err) {
      setError(err.message || 'Could not save this address.');
    } finally {
      setSaving(false);
    }
  };

  const makeDefault = async(address) => {
    setError('');
    try {
      const result = await updateAddress({ id: address.id }, { is_default: true });
      setAddresses(result.addresses || []);
    } catch (err) {
      setError(err.message || 'Could not change the default address.');
    }
  };

  const confirmDelete = async() => {
    const target = pendingDelete;
    setPendingDelete(null);
    if (!target || deletingRef.current) return;
    deletingRef.current = true;
    setError('');
    try {
      const result = await deleteAddress({ id: target.id });
      setAddresses(result.addresses || []);
      if (editingId === target.id) setEditingId(null);
    } catch (err) {
      setError(err.message || 'Could not delete this address.');
    } finally {
      deletingRef.current = false;
    }
  };

  return (
    <View style={styles.screen}>
      <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
        <Text style={styles.intro}>
          Save each branch or delivery point once. Checkout shows them so you can pick instead of
          typing the address again.
        </Text>

        {error ? <Text style={styles.error}>{error}</Text> : null}

        {loading ? <ActivityIndicator color={colors.brandPrimary} style={styles.spinner} /> : null}

        {!loading && addresses.length === 0 ? (
          <View style={styles.emptyCard}>
            <MaterialCommunityIcons name="map-marker-outline" size={26} color={colors.textSecondary} />
            <Text style={styles.emptyTitle}>No saved address yet</Text>
            <Text style={styles.emptyBody}>Add one now, or add it while you check out.</Text>
          </View>
        ) : null}

        {addresses.map((address) => (
          <View key={address.id} style={styles.card}>
            <View style={styles.cardHeader}>
              <Text style={styles.cardLabel}>{address.label}</Text>
              {address.is_default ? (
                <View style={styles.badge}>
                  <Text style={styles.badgeText}>Default</Text>
                </View>
              ) : null}
            </View>
            <Text style={styles.cardRecipient}>
              {address.recipient}{address.phone ? ` · ${address.phone}` : ''}
            </Text>
            <Text style={styles.cardAddress}>{address.address}</Text>
            <View style={styles.actions}>
              <TouchableOpacity
                onPress={() => startEdit(address)}
                accessibilityRole="button"
                accessibilityLabel={`Edit ${address.label}`}
              >
                <Text style={styles.action}>Edit</Text>
              </TouchableOpacity>
              {!address.is_default ? (
                <TouchableOpacity
                  onPress={() => makeDefault(address)}
                  accessibilityRole="button"
                  accessibilityLabel={`Make ${address.label} the default`}
                >
                  <Text style={styles.action}>Make default</Text>
                </TouchableOpacity>
              ) : null}
              <TouchableOpacity
                onPress={() => setPendingDelete(address)}
                accessibilityRole="button"
                accessibilityLabel={`Delete ${address.label}`}
              >
                <Text style={[styles.action, styles.actionDanger]}>Delete</Text>
              </TouchableOpacity>
            </View>
          </View>
        ))}

        {editingId !== null ? (
          <View style={styles.form}>
            <Text style={styles.formTitle}>{editingId === 0 ? 'New address' : 'Edit address'}</Text>
            <Text style={styles.fieldLabel}>Label</Text>
            <TextInput
              style={styles.input}
              value={form.label}
              onChangeText={(v) => change('label', v)}
              placeholder="Main branch, Kiosk…"
              placeholderTextColor={colors.textSecondary}
              maxLength={LIMITS.label}
              accessibilityLabel="Address label"
            />
            <Text style={styles.fieldLabel}>Recipient name</Text>
            <TextInput
              style={styles.input}
              value={form.recipient}
              onChangeText={(v) => change('recipient', v)}
              placeholder="Who receives the delivery"
              placeholderTextColor={colors.textSecondary}
              maxLength={LIMITS.recipient}
              accessibilityLabel="Recipient name"
            />
            <Text style={styles.fieldLabel}>Phone (optional)</Text>
            <TextInput
              style={styles.input}
              value={form.phone}
              onChangeText={(v) => change('phone', v)}
              placeholder="09171234567"
              placeholderTextColor={colors.textSecondary}
              keyboardType="phone-pad"
              maxLength={LIMITS.phone}
              accessibilityLabel="Recipient phone number"
            />
            <Text style={styles.fieldLabel}>Full address</Text>
            <TextInput
              style={[styles.input, styles.addressInput]}
              value={form.address}
              onChangeText={(v) => change('address', v)}
              placeholder="House no., street, barangay, city, province"
              placeholderTextColor={colors.textSecondary}
              multiline
              maxLength={LIMITS.address}
              accessibilityLabel="Full delivery address"
            />
            <View style={styles.formActions}>
              <TouchableOpacity
                style={[styles.primaryBtn, styles.formBtn]}
                onPress={save}
                disabled={saving}
                accessibilityRole="button"
                accessibilityLabel="Save address"
              >
                <Text style={styles.primaryBtnText}>{saving ? 'Saving…' : 'Save address'}</Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={styles.secondaryBtn}
                onPress={() => { setEditingId(null); setError(''); }}
                accessibilityRole="button"
                accessibilityLabel="Cancel address form"
              >
                <Text style={styles.secondaryBtnText}>Cancel</Text>
              </TouchableOpacity>
            </View>
          </View>
        ) : (
          <TouchableOpacity
            style={styles.addBtn}
            onPress={startAdd}
            accessibilityRole="button"
            accessibilityLabel="Add a delivery address"
          >
            <MaterialCommunityIcons name="plus" size={18} color="#fff" />
            <Text style={styles.addBtnText}>Add address</Text>
          </TouchableOpacity>
        )}
      </ScrollView>

      <Dialog
        visible={!!pendingDelete}
        glyph="🗑️"
        title="Delete this address?"
        body={pendingDelete ? `${pendingDelete.label} — ${pendingDelete.address}` : ''}
        confirmLabel="Delete"
        confirmDanger
        onConfirm={confirmDelete}
        cancelLabel="Keep it"
        onCancel={() => setPendingDelete(null)}
      />
    </View>
  );
}

const createStyles = (colors) => StyleSheet.create({
  action: { color: colors.brandPrimary, fontSize: 13, fontWeight: '700', paddingVertical: 4, paddingRight: 16 },
  actionDanger: { color: colors.error },
  actions: { flexDirection: 'row', marginTop: 10 },
  addBtn: {
    alignItems: 'center',
    backgroundColor: colors.brandPrimary,
    borderRadius: 12,
    flexDirection: 'row',
    justifyContent: 'center',
    marginTop: 8,
    minHeight: 48,
    paddingVertical: 12,
  },
  addBtnText: { color: '#fff', fontSize: 15, fontWeight: '800', marginLeft: 6 },
  addressInput: { minHeight: 84, textAlignVertical: 'top' },
  badge: { backgroundColor: '#e8f5e9', borderRadius: 10, paddingHorizontal: 8, paddingVertical: 3 },
  badgeText: { color: '#2e7d32', fontSize: 11, fontWeight: '800' },
  card: {
    backgroundColor: colors.surface,
    borderColor: 'rgba(0,0,0,0.06)',
    borderRadius: 12,
    borderWidth: 1,
    marginBottom: 10,
    padding: 14,
  },
  cardAddress: { color: colors.textSecondary, fontSize: 13, lineHeight: 19, marginTop: 4 },
  cardHeader: { alignItems: 'center', flexDirection: 'row', justifyContent: 'space-between' },
  cardLabel: { color: colors.textPrimary, fontSize: 15, fontWeight: '800' },
  cardRecipient: { color: colors.textPrimary, fontSize: 13, marginTop: 4 },
  content: { padding: 16, paddingBottom: 40 },
  emptyBody: { color: colors.textSecondary, fontSize: 13, lineHeight: 19, marginTop: 6, textAlign: 'center' },
  emptyCard: {
    alignItems: 'center',
    backgroundColor: colors.surface,
    borderColor: 'rgba(0,0,0,0.06)',
    borderRadius: 12,
    borderWidth: 1,
    marginBottom: 12,
    padding: 22,
  },
  emptyTitle: { color: colors.textPrimary, fontSize: 16, fontWeight: '700', marginTop: 8, textAlign: 'center' },
  error: { color: colors.error, fontSize: 13, marginBottom: 10 },
  fieldLabel: { color: colors.textSecondary, fontSize: 12, fontWeight: '700', marginBottom: 4, marginTop: 10 },
  form: {
    backgroundColor: colors.surface,
    borderColor: 'rgba(0,0,0,0.06)',
    borderRadius: 12,
    borderWidth: 1,
    marginTop: 6,
    padding: 14,
  },
  formActions: { flexDirection: 'row', marginTop: 16 },
  formBtn: { flex: 1, marginRight: 10 },
  formTitle: { color: colors.textPrimary, fontSize: 16, fontWeight: '800' },
  input: {
    backgroundColor: colors.background,
    borderColor: 'rgba(0,0,0,0.12)',
    borderRadius: 10,
    borderWidth: 1,
    color: colors.textPrimary,
    fontSize: 14,
    minHeight: 44,
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  intro: { color: colors.textSecondary, fontSize: 13, lineHeight: 19, marginBottom: 14 },
  primaryBtn: { alignItems: 'center', backgroundColor: colors.brandPrimary, borderRadius: 12, justifyContent: 'center', minHeight: 48, paddingVertical: 12 },
  primaryBtnText: { color: '#fff', fontSize: 15, fontWeight: '800' },
  screen: { backgroundColor: colors.background, flex: 1 },
  secondaryBtn: { alignItems: 'center', borderColor: colors.brandPrimary, borderRadius: 12, borderWidth: 1.5, justifyContent: 'center', minHeight: 48, paddingHorizontal: 18, paddingVertical: 12 },
  secondaryBtnText: { color: colors.brandPrimary, fontSize: 15, fontWeight: '700' },
  spinner: { marginVertical: 24 },
});
