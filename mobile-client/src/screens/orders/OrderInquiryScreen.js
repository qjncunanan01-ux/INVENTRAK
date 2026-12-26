import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Button, Image, Modal, ScrollView, StyleSheet, Text, TextInput, TouchableOpacity, View } from 'react-native';
import { apiGet, getPaymentDetails, createOrderInquiry, getInventory, getMe, imageUrl, listAddresses, listAllProducts, listPurchaseLimits, useSessionUsername } from '../../api';
import { MAX_UNITS_PER_PRODUCT, useCart } from '../../cart-context';
import { useThemeColors } from '../../theme-context';
import Dialog, { MODAL_ANIMATION } from '../../Dialog';
import { ORDER_TERMS, ORDER_TERMS_VERSION } from '../../order-terms';
import { showToast } from '../../toast';
import { productTitle } from '../../product-enrichment';
import QtyInput from '../../QtyInput';

// How the order is received. Courier means the customer books Lalamove directly
// after the store marks the goods ready; the app does not create a courier job.
const FULFILLMENT_METHODS = [
  { id: 'pickup', label: 'Pickup', hint: 'Collect at the store' },
  { id: 'courier', label: 'Courier', hint: 'Book Lalamove when ready' },
];

const COMPANY_DEMO = process.env.EXPO_PUBLIC_SYLVER_POLICY_DEMO === 'true';
// The demo company policy has its own fixed list. A DEPLOYED store builds it
// from what it publishes (GCash number, bank account) plus whether its QR Ph
// gateway works, so the checkout never offers a channel the server would
// refuse — see buildProductionPaymentMethods below.
const DEMO_PAYMENT_METHODS = [
  { id: 'cash', label: 'Cash at pickup', hint: 'Pay when you collect' },
  { id: 'gcash', label: 'GCash', hint: 'Staff verifies receipt' },
  { id: 'bank_transfer', label: 'Bank transfer', hint: 'Staff verifies proof' },
  { id: 'card', label: 'Card (demo only)', hint: 'Simulated · no charge' },
];

function buildProductionPaymentMethods(details) {
  const methods = [];
  if (details && details.gcash && details.gcash.configured) {
    methods.push({ id: 'gcash', label: 'GCash', hint: 'Send the reference after you pay' });
  }
  if (details && details.bank && details.bank.configured) {
    methods.push({ id: 'bank_transfer', label: 'Bank transfer', hint: 'Send the reference after you pay' });
  }
  // Cash at pickup is always possible: it needs no store account details.
  methods.push({ id: 'cod', label: 'COD', hint: 'Cash on delivery' });
  if (details && details.gateway && details.gateway.qrph_available) {
    methods.push({ id: 'qrph', label: 'QR Ph', hint: 'Pay by GCash or a supported wallet/bank' });
  }
  return methods;
}

export default function OrderInquiryScreen({ route, navigation }) {
  const { colors } = useThemeColors();
  const styles = useMemo(() => createStyles(colors), [colors]);
  // The checkout reads from the SHARED cart (Shopee/Lazada pattern): the cart
  // is filled by Add-to-Cart on product cards / PDP, and here the customer
  // adjusts quantities, adds more supplies, or removes lines before placing.
  const preselectId = route.params?.preselectId;
  const bundleIds = route.params?.bundleIds;
  const { items, itemCount, addItem, setQty, removeItem, clear, hydrated } = useCart();

  // Guests can fill the whole form, but must log in / create an account to
  // actually submit — the account is only required at the point of buying.
  const sessionUser = useSessionUsername(null);
  const isLoggedIn = !!sessionUser;
  const [customerName, setCustomerName] = useState('');
  const [customerEmail, setCustomerEmail] = useState('');
  const [customerPhone, setCustomerPhone] = useState('');
  const [deliveryAddress, setDeliveryAddress] = useState('');
  // Pickup is the default: it is the one option that needs no address, so a
  // customer who does not think about it still ends up with a complete order.
  const [fulfillment, setFulfillment] = useState('pickup');
  const [paymentMethod, setPaymentMethod] = useState(COMPANY_DEMO ? 'cash' : 'cod');
  const [creditEligible, setCreditEligible] = useState(false);
  const [termsAccepted, setTermsAccepted] = useState(false);
  const [notes, setNotes] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [message, setMessage] = useState('');
  // Cross-platform feedback (Alert.alert is a no-op on RN-web): validation
  // and order-success confirmations use the shared Dialog instead.
  const [errorMsg, setErrorMsg] = useState('');
  const [showError, setShowError] = useState(false);
  const [showSuccess, setShowSuccess] = useState(false);
  const [successInfo, setSuccessInfo] = useState({ count: 0, method: '' });
  // Cross-platform account gate: an in-app Modal instead of Alert.alert so it
  // renders identically on native AND on the react-native-web preview.
  const [showAuthGate, setShowAuthGate] = useState(false);
  const [loading, setLoading] = useState(true);
  const [catalog, setCatalog] = useState([]);
  const [stockById, setStockById] = useState({});
  const [stockLoaded, setStockLoaded] = useState(false);
  // Per-product purchase limit for this customer, from the server. Absent
  // means the product has no limit, which is the normal case.
  const [limitById, setLimitById] = useState({});
  const [touched, setTouched] = useState({});
  const [submitAttempted, setSubmitAttempted] = useState(false);
  // What the store publishes for manual payments (GCash number, bank account)
  // and whether its QR Ph gateway works. Null until it loads — the list then
  // falls back to cash only, which the server always accepts.
  const [storePaymentDetails, setStorePaymentDetails] = useState(null);
  // The account's saved addresses: offered as chips above the address field so
  // a customer with several branches picks instead of retyping. Empty for
  // guests and for accounts that never saved one.
  const [savedAddresses, setSavedAddresses] = useState([]);

  useEffect(() => {
    if (COMPANY_DEMO) return undefined;
    let active = true;
    getPaymentDetails({})
      .then((data) => { if (active) setStorePaymentDetails(data || null); })
      .catch(() => { if (active) setStorePaymentDetails(null); });
    return () => { active = false; };
  }, []);

  useEffect(() => {
    if (!isLoggedIn) {
      setSavedAddresses([]);
      return undefined;
    }
    let active = true;
    listAddresses({})
      .then((data) => { if (active) setSavedAddresses((data && data.addresses) || []); })
      // A failure here must not block checkout: the customer can still type
      // the address, which is exactly what happens on an empty list.
      .catch(() => { if (active) setSavedAddresses([]); });
    return () => { active = false; };
  }, [isLoggedIn, sessionUser]);

  useEffect(() => {
    if (!COMPANY_DEMO || !isLoggedIn) {
      setCreditEligible(false);
      setPaymentMethod((current) => current === 'credit' ? 'cash' : current);
      return undefined;
    }
    let active = true;
    apiGet('/api/order-inquiries/policy')
      .then((policy) => { if (active) setCreditEligible(policy.credit_eligible === true); })
      .catch(() => { if (active) setCreditEligible(false); });
    return () => { active = false; };
  }, [isLoggedIn, sessionUser]);

  const basePaymentMethods = useMemo(() => (
    COMPANY_DEMO ? DEMO_PAYMENT_METHODS : buildProductionPaymentMethods(storePaymentDetails)
  ), [storePaymentDetails]);

  const paymentMethods = useMemo(() => (
    creditEligible
      ? [...basePaymentMethods, { id: 'credit', label: 'Existing credit terms', hint: 'Staff approval required' }]
      : basePaymentMethods
  ), [basePaymentMethods, creditEligible]);

  const fieldErrors = useMemo(() => {
    const errors = {};
    const name = customerName.trim();
    const email = customerEmail.trim();
    const phone = customerPhone.trim();
    const address = deliveryAddress.trim();
    if (!name) errors.customerName = 'Enter your name.';
    else if (name.length < 2 || name.length > 100) errors.customerName = 'Name must be 2–100 characters.';
    if (!email) errors.customerEmail = 'Enter your email address.';
    else if (email.length > 100 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) errors.customerEmail = 'Enter a valid email address (up to 100 characters).';
    if (phone && !/^\+?[0-9()\-\s]{7,20}$/.test(phone)) errors.customerPhone = 'Enter a valid phone number, or leave it blank.';
    if (fulfillment === 'courier' && !address) errors.deliveryAddress = 'Enter the address for courier delivery.';
    else if (fulfillment === 'courier' && address.length > 500) errors.deliveryAddress = 'Address must be 500 characters or fewer.';
    if (notes.length > 1000) errors.notes = 'Notes must be 1,000 characters or fewer.';
    return errors;
  }, [customerName, customerEmail, customerPhone, deliveryAddress, fulfillment, notes]);

  const showFieldError = (field) => submitAttempted || touched[field];
  const markTouched = (field) => setTouched((previous) => ({ ...previous, [field]: true }));

  // The catalog is fetched ONLY to resolve deep-link ids (a product detail
  // page or the recommendation bundle) into cart entries — not rendered.
  // listAllProducts pages past the 100-row clamp so ids beyond the first
  // page (e.g. a recommendation bundle deep-link) still resolve.
  const fetchCatalog = useCallback(async() => {
    try {
      const [data, inventoryResponse, limitsResponse] = await Promise.all([
        listAllProducts(),
        getInventory().catch(() => null),
        // Never let a limits failure hide the checkout: guests get 401 and an
        // older backend answers 404. The server still enforces them on submit.
        listPurchaseLimits().catch(() => null),
      ]);
      setCatalog(data.data || (Array.isArray(data) ? data : []));
      const limits = {};
      for (const row of (limitsResponse && limitsResponse.limits) || []) {
        if (row && row.product_id != null) limits[Number(row.product_id)] = row;
      }
      setLimitById(limits);
      const inventory = inventoryResponse && inventoryResponse.data ? inventoryResponse.data : inventoryResponse;
      const stock = {};
      (inventory && inventory.items || []).forEach((row) => {
        if (row && row.product && row.product.id != null) stock[Number(row.product.id)] = Number(row.total) || 0;
      });
      setStockById(stock);
    } catch (err) {
      // Catalog is optional here; the cart may already hold everything.
    } finally {
      setStockLoaded(true);
      setLoading(false);
    }
  }, []);

  useEffect(() => { fetchCatalog(); }, [fetchCatalog]);

  // Deep links add to the cart exactly ONCE per link (a refresh or a second
  // visit must not re-add after the customer edited their quantities).
  const prefilledRef = useRef(null);
  // Live set of cart product ids, used to skip products the deep link already
  // added (the product page adds the item before navigating here).
  const cartIdsRef = useRef(new Set());
  useEffect(() => {
    cartIdsRef.current = new Set(items.map((i) => Number(i.product.id)));
  }, [items]);

  useEffect(() => {
    // Adding to the cart is member-only: a guest who lands here via a stale
    // deep-link must NOT get items added to a basket they can't keep.
    if (!isLoggedIn || !hydrated || catalog.length === 0 || !stockLoaded) return;
    const key = bundleIds ? 'bundle:' + bundleIds.join(',') : preselectId ? 'single:' + preselectId : null;
    if (!key || prefilledRef.current === key) return;
    prefilledRef.current = key;
    const addOnce = (p) => {
      // Never double-count: the product page already added the item, and
      // a re-entry to this screen must not re-add an item the customer edited.
      if (!p || cartIdsRef.current.has(Number(p.id))) return;
      const stock = stockById[Number(p.id)];
      if (stock === undefined) {
        showToast('Could not check stock. Refresh before adding this item.');
        return;
      }
      if (stock !== undefined && stock < 1) {
        showToast(`${p.name} is out of stock and was not added`);
        return;
      }
      if (!addItem(p, 1, stock)) {
        showToast('Stock changed or the cart has reached its order limit. Refresh and try again.');
        return;
      }
      cartIdsRef.current.add(Number(p.id));
    };
    if (bundleIds) {
      bundleIds.forEach((id) => addOnce(catalog.find((c) => Number(c.id) === Number(id))));
    } else if (preselectId) {
      addOnce(catalog.find((c) => Number(c.id) === Number(preselectId)));
    }
  }, [preselectId, bundleIds, catalog, isLoggedIn, hydrated, stockById, stockLoaded, addItem]);

  // Logged-in customers get their account details prefilled (name, email and
  // the mobile number from their profile) — no re-typing at checkout. Keyed on
  // the session username so switching accounts re-prefills for the new user.
  const [prefilledFor, setPrefilledFor] = useState(null);
  useEffect(() => {
    if (isLoggedIn && sessionUser && prefilledFor !== sessionUser) {
      setPrefilledFor(sessionUser);
      getMe()
        .then((me) => {
          if (me && me.username) setCustomerName((prev) => prev || me.username);
          if (me && me.email) setCustomerEmail((prev) => prev || me.email);
          if (me && me.phone) setCustomerPhone((prev) => prev || me.phone);
        })
        .catch(() => {});
    }
  }, [isLoggedIn, sessionUser, prefilledFor]);

  const catalogById = useMemo(() => new Map(catalog.map((product) => [Number(product.id), product])), [catalog]);
  const selectedItems = useMemo(
    () => items.map((i) => {
      const product = catalogById.get(Number(i.product.id)) || i.product;
      const price = Number(product.price) || 0;
      const limit = limitById[Number(product.id)];
      return {
        id: product.id,
        name: productTitle(product),
        qty: i.qty,
        price,
        category: product.category || '',
        limit,
        limitLeft: limit ? Number(limit.remaining) : undefined,
        // Line total (what the customer is charged for this line).
        subtotal: Math.round(price * i.qty * 100) / 100,
      };
    }),
    [items, catalogById, limitById],
  );

  const checkoutSubtotal = selectedItems.reduce((sum, item) => sum + item.subtotal, 0);
  const eligibleSubtotal = selectedItems.reduce((sum, item) => (
    /syrup|sauce/i.test(`${item.category} ${item.name}`) ? sum + item.subtotal : sum
  ), 0);
  const bulkDiscount = eligibleSubtotal >= 5000 ? Math.round(eligibleSubtotal * 0.03 * 100) / 100 : 0;
  const estimatedCost = Math.round((checkoutSubtotal - bulkDiscount) * 100) / 100;

  // Shared by the + button and the typed quantity box in the item lines: the
  // same purchase limit, 10,000-unit cap and stock ceiling as the cart. A
  // larger value is cut to the ceiling with a toast, and the count that is now
  // in the cart is returned (null when it stays as it was).
  const changeQty = (productId, next) => {
    let qty = next;
    const limit = limitById[Number(productId)];
    const limitLeft = limit ? Number(limit.remaining) : undefined;
    if (limit && Number.isFinite(limitLeft) && qty > limitLeft) {
      const periodLabel = limit.period === 'lifetime' ? 'lifetime limit' : `per-${limit.period} purchase limit`;
      const product = catalogById.get(Number(productId));
      showToast(
        `You have already ordered ${limit.used} unit(s) of ${product?.name || 'this product'}. You can only purchase ${limitLeft} more unit(s) within the current ${periodLabel} (maximum ${limit.max}).`,
      );
      qty = Math.floor(limitLeft);
    }
    if (qty > MAX_UNITS_PER_PRODUCT) {
      showToast(`Maximum ${MAX_UNITS_PER_PRODUCT.toLocaleString()} units per product.`);
      qty = MAX_UNITS_PER_PRODUCT;
    }
    const available = stockById[Number(productId)];
    if (available === undefined) {
      showToast('Stock is still loading. Refresh before adding more.');
      return null;
    }
    if (qty > available) {
      showToast(available <= 0 ? 'This item is out of stock.' : `Only ${available} unit(s) are available.`);
      qty = Math.floor(available);
    }
    // Never write 0 here: setQty(0) removes the line from the cart.
    if (qty < 1) return null;
    setQty(productId, qty);
    return qty;
  };

  const submit = async() => {
    setSubmitAttempted(true);
    // Checkout gate: buying requires an account (browsing does not).
    if (!isLoggedIn) {
      setShowAuthGate(true);
      return;
    }
    if (selectedItems.length === 0) {
      setErrorMsg('Your cart is empty — add supplies first');
      setShowError(true);
      return;
    }
    const invalidField = ['customerName', 'customerEmail', 'customerPhone', 'deliveryAddress', 'notes']
      .find((field) => fieldErrors[field]);
    if (invalidField) {
      setErrorMsg(fieldErrors[invalidField]);
      setShowError(true);
      return;
    }
    if (!termsAccepted) {
      setTouched((previous) => ({ ...previous, terms: true }));
      setErrorMsg('Please review and accept the ordering terms before placing your order.');
      setShowError(true);
      return;
    }
    const unavailable = selectedItems.find((item) => {
      const available = stockById[Number(item.id)];
      return available !== undefined && item.qty > available;
    });
    if (unavailable) {
      setErrorMsg(`Only ${stockById[Number(unavailable.id)]} unit(s) of ${unavailable.name} are currently available. Update your cart and try again.`);
      setShowError(true);
      return;
    }
    setSubmitting(true);
    try {
      const created = await createOrderInquiry({
        customer_name: customerName,
        customer_email: customerEmail,
        customer_phone: customerPhone.trim() || null,
        // The backend validates catalog prices and availability again before
        // accepting the purchase into the order workflow.
        products: selectedItems.map((item) => ({
          id: item.id,
          name: item.name,
          qty: item.qty,
          price: item.price,
        })),
        estimated_cost: estimatedCost,
        notes,
        // Fulfilment preference (Part 11). Pickup sends no address at all —
        // sending a stale one from a previous courier attempt would record a
        // delivery the customer did not ask for.
        fulfillment_method: fulfillment,
        ...(fulfillment === 'courier' ? { delivery_address: deliveryAddress.trim() } : {}),
        payment_method: paymentMethod,
        terms_accepted: true,
        terms_version: ORDER_TERMS_VERSION,
      });
      setMessage('Order placed successfully!');
      // Snapshot what was ordered BEFORE clearing — the success dialog renders
      // after clear() so a live selectedItems.length would read 0.
      const orderedCount = selectedItems.length;
      const orderedMethod = paymentMethod.toUpperCase();
      // The basket is spent — clear it so the next checkout starts fresh.
      clear();
      setNotes('');
      setDeliveryAddress('');

      // The payment step is where the customer actually pays. QR Ph returns a
      // hosted PayMongo checkout link; GCash and bank transfer show the store's
      // own account details and take the reference number, which staff verify.
      // Every one of them must open, or the customer is left with an order and
      // nowhere to pay it.
      const payment = created && created.payment;
      const useImmediatePaymentStep = payment && !COMPANY_DEMO
        && ['qrph', 'gcash', 'bank_transfer'].includes(payment.payment_method);
      if (useImmediatePaymentStep) {
        navigation.navigate('Payment', {
          inquiryId: created.id,
          payment: {
            payment_method: payment.payment_method || paymentMethod,
            payment_reference: payment.payment_reference,
            payment_url: payment.payment_url,
            payment_qr: payment.payment_qr,
            payment_provider: payment.payment_provider,
            amount_due: payment.amount_due || created.estimated_cost || estimatedCost,
          },
        });
        return;
      }

      // Success confirmation (cross-platform dialog — renders on web too).
      setSuccessInfo({ count: orderedCount, method: orderedMethod });
      setShowSuccess(true);
    } catch (err) {
      setMessage('Could not place the order.');
      const stockError = err.body
        && Number.isFinite(Number(err.body.available))
        && Number.isFinite(Number(err.body.requested))
        ? (() => {
          const product = selectedItems.find((item) => Number(item.id) === Number(err.body.product_id));
          return `Only ${Number(err.body.available).toLocaleString()} unit(s) of ${product?.name || 'this product'} are available; `
            + `your cart requests ${Number(err.body.requested).toLocaleString()}. Update the quantity and try again.`;
        })()
        : null;
      const limitError = err.body?.details?.some((detail) => /quantity.*10000|10000.*quantity/i.test(String(detail)))
        ? 'The limit is 10,000 units per product in one order. Reduce the quantity and try again.'
        : null;
      setErrorMsg(stockError || limitError || err.message || 'Could not place your order. Please try again.');
      setShowError(true);
    } finally {
      setSubmitting(false);
    }
  };

  if (loading) {
    return (
      <View style={styles.center}>
        <ActivityIndicator size="large" color={colors.brandPrimary} />
      </View>
    );
  }

  return (
    <ScrollView style={styles.container} contentContainerStyle={{ paddingBottom: 32 }}>
      <Text style={styles.title}>Checkout</Text>
      {!isLoggedIn ? (
        <View style={styles.guestBanner}>
          <Text style={styles.guestBannerText}>
            You'll need a free account to submit — log in or create one when
            you're ready to place your order.
          </Text>
        </View>
      ) : null}

      <Text style={styles.sectionTitle}>1 · Contact details</Text>
      <TextInput
        style={[styles.input, showFieldError('customerName') && fieldErrors.customerName && styles.inputInvalid]}
        placeholder="Customer name"
        value={customerName}
        onChangeText={setCustomerName}
        onBlur={() => markTouched('customerName')}
        maxLength={100}
        accessibilityLabel="Customer name"
      />
      {showFieldError('customerName') && fieldErrors.customerName ? <Text style={styles.fieldError}>{fieldErrors.customerName}</Text> : null}
      <TextInput
        style={[styles.input, showFieldError('customerEmail') && fieldErrors.customerEmail && styles.inputInvalid]}
        placeholder="Email"
        value={customerEmail}
        onChangeText={setCustomerEmail}
        onBlur={() => markTouched('customerEmail')}
        keyboardType="email-address"
        autoCapitalize="none"
        maxLength={100}
        accessibilityLabel="Email address"
      />
      {showFieldError('customerEmail') && fieldErrors.customerEmail ? <Text style={styles.fieldError}>{fieldErrors.customerEmail}</Text> : null}
      <TextInput
        style={[styles.input, showFieldError('customerPhone') && fieldErrors.customerPhone && styles.inputInvalid]}
        placeholder="Phone (for SMS updates, optional)"
        value={customerPhone}
        onChangeText={(value) => setCustomerPhone(value.replace(/[^0-9+]/g, '').slice(0, 20))}
        onBlur={() => markTouched('customerPhone')}
        keyboardType="phone-pad"
        maxLength={20}
        accessibilityLabel="Phone number, optional"
      />
      {showFieldError('customerPhone') && fieldErrors.customerPhone ? <Text style={styles.fieldError}>{fieldErrors.customerPhone}</Text> : null}

      <Text style={styles.sectionTitle}>2 · How would you like to receive it?</Text>
      <View style={styles.paymentRow}>
        {FULFILLMENT_METHODS.map((m) => {
          const active = fulfillment === m.id;
          return (
            <TouchableOpacity
              key={m.id}
              style={[styles.paymentChip, active && styles.paymentChipActive]}
              onPress={() => {
                setFulfillment(m.id);
                if (m.id === 'courier') {
                  // Courier needs a transfer method, but only one the store can
                  // actually take: pick the first offered chip instead of
                  // assuming QR Ph exists (it needs a gateway).
                  const transfer = paymentMethods.find((p) => ['gcash', 'bank_transfer', 'qrph'].includes(p.id));
                  if (transfer && ['cash', 'cod', 'credit', 'card'].includes(paymentMethod)) setPaymentMethod(transfer.id);
                  // Start from the saved default so a returning customer does not
                  // retype an address the account already holds.
                  const preferred = savedAddresses.find((a) => a.is_default) || savedAddresses[0];
                  if (preferred && !deliveryAddress.trim()) setDeliveryAddress(preferred.address);
                }
              }}
              activeOpacity={0.7}
              accessibilityRole="radio"
              accessibilityState={{ selected: active }}
              accessibilityLabel={`${m.label} — ${m.hint}`}
            >
              <Text style={[styles.paymentChipLabel, active && styles.paymentChipLabelActive]}>{m.label}</Text>
              <Text style={[styles.paymentChipHint, active && styles.paymentChipHintActive]}>{m.hint}</Text>
            </TouchableOpacity>
          );
        })}
      </View>

      {fulfillment === 'pickup' ? (
        <View style={styles.fulfillmentNote}>
          <Text style={styles.fulfillmentNoteTitle}>Pickup at the Sylver store</Text>
          <Text style={styles.fulfillmentNoteBody}>
            {COMPANY_DEMO
              ? 'Sylver Restaurant & Café Supplier OPC · 23-B Mohawk Street, Concepcion Uno, Marikina City · Monday–Saturday, 8:00 AM–5:00 PM. Bring your order reference.'
              : 'We will show your pickup instructions and order reference in My Orders.'}
          </Text>
        </View>
      ) : (
        <>
          <Text style={styles.sectionTitle}>2b · Delivery address</Text>
          {savedAddresses.length > 0 ? (
            <View style={styles.paymentRow}>
              {savedAddresses.map((saved) => {
                const active = deliveryAddress.trim() === saved.address;
                return (
                  <TouchableOpacity
                    key={saved.id}
                    style={[styles.paymentChip, active && styles.paymentChipActive]}
                    onPress={() => setDeliveryAddress(saved.address)}
                    activeOpacity={0.7}
                    accessibilityRole="radio"
                    accessibilityState={{ selected: active }}
                    accessibilityLabel={`Deliver to ${saved.label}: ${saved.address}`}
                  >
                    <Text style={[styles.paymentChipLabel, active && styles.paymentChipLabelActive]}>
                      {saved.label}{saved.is_default ? ' · default' : ''}
                    </Text>
                    <Text style={[styles.paymentChipHint, active && styles.paymentChipHintActive]}>{saved.address}</Text>
                  </TouchableOpacity>
                );
              })}
              <TouchableOpacity
                style={[styles.paymentChip, !deliveryAddress.trim() && styles.paymentChipActive]}
                onPress={() => setDeliveryAddress('')}
                activeOpacity={0.7}
                accessibilityRole="radio"
                accessibilityState={{ selected: !deliveryAddress.trim() }}
                accessibilityLabel="Enter a new delivery address"
              >
                <Text style={[styles.paymentChipLabel, !deliveryAddress.trim() && styles.paymentChipLabelActive]}>New address</Text>
                <Text style={[styles.paymentChipHint, !deliveryAddress.trim() && styles.paymentChipHintActive]}>
                  Type a different one
                </Text>
              </TouchableOpacity>
            </View>
          ) : null}
          <TextInput
            style={[styles.input, styles.addressInput, showFieldError('deliveryAddress') && fieldErrors.deliveryAddress && styles.inputInvalid]}
            placeholder="House no., street, barangay, city, province"
            value={deliveryAddress}
            onChangeText={setDeliveryAddress}
            onBlur={() => markTouched('deliveryAddress')}
            multiline
            maxLength={500}
            accessibilityLabel="Courier delivery address"
          />
          {showFieldError('deliveryAddress') && fieldErrors.deliveryAddress ? <Text style={styles.fieldError}>{fieldErrors.deliveryAddress}</Text> : null}
          <View style={styles.fulfillmentNote}>
            <Text style={styles.fulfillmentNoteTitle}>Courier delivery</Text>
            <Text style={styles.fulfillmentNoteBody}>
              Pay the Sylver goods total and wait for payment verification before courier collection. After the store
              marks your goods ready, book and pay Lalamove directly; Lalamove confirms its fee and timing separately.
            </Text>
          </View>
        </>
      )}

      <Text style={styles.sectionTitle}>3 · Payment method</Text>
      <View style={styles.paymentRow}>
        {paymentMethods.filter((method) => fulfillment !== 'courier' || !['cash', 'cod', 'credit', 'card'].includes(method.id)).map((m) => {
          const active = paymentMethod === m.id;
          const paymentLabel = m.id === 'cod' ? 'Cash at pickup' : m.label;
          const paymentHint = m.id === 'cod' ? 'Pay when you collect' : m.hint;
          return (
            <TouchableOpacity
              key={m.id}
              style={[styles.paymentChip, active && styles.paymentChipActive]}
              onPress={() => setPaymentMethod(m.id)}
              activeOpacity={0.7}
            >
              <Text style={[styles.paymentChipLabel, active && styles.paymentChipLabelActive]}>{paymentLabel}</Text>
              <Text style={[styles.paymentChipHint, active && styles.paymentChipHintActive]}>{paymentHint}</Text>
            </TouchableOpacity>
          );
        })}
      </View>
      {!COMPANY_DEMO && paymentMethod === 'qrph' ? (
        <View style={styles.fulfillmentNote}>
          <Text style={styles.fulfillmentNoteBody}>
            PayMongo opens a single-use QR Ph checkout for your Sylver order. The server confirms catalog prices and any
            eligible bulk discount; the store records payment after provider confirmation. Lalamove fees are separate.
          </Text>
        </View>
      ) : null}

      <Text style={styles.sectionTitle}>4 · Items ({itemCount})</Text>
      {selectedItems.length > 0 ? (
        <Text style={styles.qtyHint}>
          Tap a quantity number to type it directly — for example 50 or 100 for bulk orders.
        </Text>
      ) : null}
      {selectedItems.length === 0 ? (
        <View style={styles.emptyCart}>
          <Text style={styles.emptyCartTitle}>Your cart is empty</Text>
          <Text style={styles.emptyCartSub}>
            Browse the catalog and tap + on the supplies you need, then come
            back here to check out.
          </Text>
          <TouchableOpacity
            style={styles.browseBtn}
            onPress={() => navigation.navigate('CatalogTab', { screen: 'Products' })}
            activeOpacity={0.8}
          >
            <Text style={styles.browseBtnText}>Browse products</Text>
          </TouchableOpacity>
        </View>
      ) : (
        selectedItems.map((item, idx) => (
          <View key={item.id ?? item.name ?? idx} style={styles.cartRow}>
            {(() => {
              const p = items.find((i) => Number(i.product.id) === Number(item.id));
              return p && p.product.image ? (
                <Image source={{ uri: imageUrl(p.product.image) }} style={styles.cartThumb} resizeMode="cover" />
              ) : (
                <View style={[styles.cartThumb, styles.cartThumbPlaceholder]} />
              );
            })()}
            <View style={styles.cartInfo}>
              <Text style={styles.cartName} numberOfLines={2}>{item.name}</Text>
              <Text style={styles.cartPrice}>P{item.price} each</Text>
              <Text style={styles.cartAvailability}>
                {stockById[Number(item.id)] === undefined
                  ? 'Availability will be confirmed when submitted.'
                  : item.qty > stockById[Number(item.id)]
                    ? `Only ${stockById[Number(item.id)]} available — reduce quantity`
                    : `${stockById[Number(item.id)]} available`}
              </Text>
              {item.limit ? (
                <Text style={[
                  styles.cartAvailability,
                  Number.isFinite(item.limitLeft) && item.qty > item.limitLeft && styles.stockWarning,
                ]}>
                  {Number.isFinite(item.limitLeft) && item.qty > item.limitLeft
                    ? `Limit exceeded — only ${item.limitLeft} more unit(s) allowed (max ${item.limit.max} ${item.limit.scope === 'per_order' ? 'per order' : `per ${item.limit.period === 'lifetime' ? 'customer (lifetime)' : item.limit.period}`}).`
                    : `Purchase limit: ${item.limitLeft} of ${item.limit.max} unit(s) left${item.limit.scope === 'per_order' ? ' for this order' : ` (${item.limit.used} already ordered)`}.`}
                </Text>
              ) : null}
              <View style={styles.stepper}>
                <TouchableOpacity
                  style={styles.stepBtn}
                  onPress={() => setQty(item.id, item.qty - 1)}
                  hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                >
                  <Text style={styles.stepText}>−</Text>
                </TouchableOpacity>
                <QtyInput
                  value={item.qty}
                  onChange={(next) => changeQty(item.id, next)}
                  label={`Quantity for ${item.name}`}
                  style={styles.qtyInput}
                />
                <TouchableOpacity
                  style={styles.stepBtn}
                  accessibilityHint={item.qty >= MAX_UNITS_PER_PRODUCT
                    ? `Maximum ${MAX_UNITS_PER_PRODUCT.toLocaleString()} units per product`
                    : stockById[Number(item.id)] !== undefined && item.qty >= stockById[Number(item.id)]
                      ? `Only ${stockById[Number(item.id)]} unit(s) are available`
                      : undefined}
                  onPress={() => changeQty(item.id, item.qty + 1)}
                  hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                >
                  <Text style={styles.stepText}>+</Text>
                </TouchableOpacity>
              </View>
              {Number.isFinite(MAX_UNITS_PER_PRODUCT) && item.qty >= MAX_UNITS_PER_PRODUCT ? (
                <Text style={styles.cartAvailability}>
                  Maximum {MAX_UNITS_PER_PRODUCT.toLocaleString()} units per product
                </Text>
              ) : null}
            </View>
            <View style={styles.cartRight}>
              <Text style={styles.lineTotal}>P{(item.price * item.qty).toFixed(2)}</Text>
              <TouchableOpacity onPress={() => removeItem(item.id)} hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}>
                <Text style={styles.removeText}>Remove</Text>
              </TouchableOpacity>
            </View>
          </View>
        ))
      )}

      {selectedItems.length > 0 ? (
        <TouchableOpacity
          style={styles.addMoreBtn}
          onPress={() => navigation.navigate('CatalogTab', { screen: 'Products' })}
          activeOpacity={0.8}
        >
          <Text style={styles.addMoreText}>+ Add more supplies</Text>
        </TouchableOpacity>
      ) : null}

      <Text style={styles.estimate}>Estimated total: P{estimatedCost.toFixed(2)}</Text>
      {bulkDiscount > 0 ? (
        <Text style={styles.termsText}>
          Bulk discount: −P{bulkDiscount.toFixed(2)} on syrup and sauce items
        </Text>
      ) : null}
      {COMPANY_DEMO ? (
        <Text style={styles.termsText}>
          Final delivery fee and schedule are confirmed by staff before payment.
        </Text>
      ) : null}
      <TextInput
        style={[styles.input, showFieldError('notes') && fieldErrors.notes && styles.inputInvalid]}
        placeholder="Notes (optional)"
        value={notes}
        onChangeText={setNotes}
        onBlur={() => markTouched('notes')}
        multiline
        numberOfLines={3}
        maxLength={1000}
        accessibilityLabel="Order notes, optional"
      />
      {showFieldError('notes') && fieldErrors.notes ? <Text style={styles.fieldError}>{fieldErrors.notes}</Text> : null}
      <View style={styles.termsCard}>
        <Text style={styles.termsTitle}>{COMPANY_DEMO ? 'Demo ordering rules' : 'Ordering information'}</Text>
        {ORDER_TERMS.map((term, index) => (
          <Text key={`term-${index}`} style={styles.termsText}>• {term}</Text>
        ))}
        <TouchableOpacity
          style={styles.termsCheckRow}
          onPress={() => {
            markTouched('terms');
            setTermsAccepted((accepted) => !accepted);
          }}
          accessibilityRole="checkbox"
          accessibilityState={{ checked: termsAccepted }}
        >
          <Text style={styles.termsCheck}>{termsAccepted ? '[x]' : '[ ]'}</Text>
          <Text style={styles.termsCheckText}>I have read and agree to these terms.</Text>
        </TouchableOpacity>
        {showFieldError('terms') && !termsAccepted ? <Text style={styles.fieldError}>Accept the terms to place your order.</Text> : null}
      </View>
      <Button
        title={submitting ? 'Placing order...' : 'Place Order'}
        onPress={submit}
        disabled={submitting || selectedItems.length === 0}
        color={colors.brandPrimary}
      />
      {message ? <Text style={styles.message}>{message}</Text> : null}

      {/* Validation / submit error dialog */}
      <Dialog
        visible={showError}
        title="Almost there"
        body={errorMsg}
        confirmLabel="Got it"
        onConfirm={() => setShowError(false)}
        onCancel={() => setShowError(false)}
      />

      {/* Order placed confirmation for payment methods without a hosted checkout. */}
      <Dialog
        visible={showSuccess}
        title="Order Placed"
        body={COMPANY_DEMO
          ? `Your order (${successInfo.count} item${successInfo.count === 1 ? '' : 's'}, ${successInfo.method}) has been submitted. The store will review it shortly.`
          : `Your order (${successInfo.count} item${successInfo.count === 1 ? '' : 's'}, ${successInfo.method}) is placed. Track preparation and delivery in My Orders.`}
        confirmLabel="View My Orders"
        onConfirm={() => {
          setShowSuccess(false);
          navigation.navigate('InquiryHistory');
        }}
        cancelLabel="Done"
        onCancel={() => setShowSuccess(false)}
      />

      {/* Account gate modal (Shopee/Lazada pattern: account only at the point
          of buying, browsing stays free). */}
      <Modal
        visible={showAuthGate}
        transparent
        // Native animates reliably; RN-web's CSS animation can stall in
        // embedded webviews and leave a click-through ghost — so skip it
        // there (MODAL_ANIMATION is the shared web-safe rule).
        animationType={MODAL_ANIMATION}
        onRequestClose={() => setShowAuthGate(false)}
      >
        <View style={styles.modalBackdrop}>
          <View style={styles.modalCard}>
            <Text style={styles.modalTitle}>Account Required</Text>
            <Text style={styles.modalBody}>
              Create a free account or log in to place your order.
            </Text>
            <TouchableOpacity
              style={[styles.modalBtn, styles.modalBtnPrimary]}
              onPress={() => {
                setShowAuthGate(false);
                navigation.navigate('Signup');
              }}
              activeOpacity={0.85}
            >
              <Text style={styles.modalBtnPrimaryText}>Create Account</Text>
            </TouchableOpacity>
            <TouchableOpacity
              style={[styles.modalBtn, styles.modalBtnSecondary]}
              onPress={() => {
                setShowAuthGate(false);
                navigation.navigate('Login');
              }}
              activeOpacity={0.85}
            >
              <Text style={styles.modalBtnSecondaryText}>Log In</Text>
            </TouchableOpacity>
            <TouchableOpacity
              onPress={() => setShowAuthGate(false)}
              hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
            >
              <Text style={styles.modalCancel}>Maybe later</Text>
            </TouchableOpacity>
          </View>
        </View>
      </Modal>
    </ScrollView>
  );
}

const createStyles = (colors) => StyleSheet.create({
  termsCard: {
    backgroundColor: colors.surface,
    borderColor: colors.border,
    borderRadius: 12,
    borderWidth: 1,
    marginBottom: 16,
    marginTop: 8,
    padding: 14,
  },
  termsTitle: { color: colors.textPrimary, fontSize: 15, fontWeight: '800', marginBottom: 8 },
  termsText: { color: colors.textSecondary, fontSize: 12, lineHeight: 18, marginBottom: 6 },
  termsCheckRow: { alignItems: 'center', flexDirection: 'row', marginTop: 10 },
  termsCheck: { color: colors.brandPrimary, fontSize: 22, marginRight: 8 },
  termsCheckText: { color: colors.textPrimary, flex: 1, fontSize: 13, fontWeight: '700' },
  addMoreBtn: { alignItems: 'center', paddingVertical: 10 },
  addMoreText: { color: colors.brandPrimary, fontSize: 14, fontWeight: '700' },
  addressInput: { minHeight: 68, textAlignVertical: 'top' },
  browseBtn: {
    backgroundColor: colors.brandPrimary,
    borderRadius: 10,
    marginTop: 14,
    paddingHorizontal: 24,
    paddingVertical: 12,
  },
  browseBtnText: { color: '#fff', fontSize: 14, fontWeight: '700' },
  cartInfo: { flex: 1, marginRight: 8 },
  cartName: { color: colors.textPrimary, fontSize: 14, fontWeight: '600' },
  cartPrice: { color: colors.textSecondary, fontSize: 12, marginTop: 2 },
  cartAvailability: { color: colors.textSecondary, fontSize: 11, marginTop: 3 },
  stockWarning: { color: colors.error, fontWeight: '700' },
  cartRight: { alignItems: 'flex-end' },
  cartRow: { alignItems: 'center', backgroundColor: colors.surface, borderRadius: 12, flexDirection: 'row', marginBottom: 10, padding: 12 },
  cartThumb: { backgroundColor: colors.background, borderRadius: 8, height: 52, marginRight: 12, width: 52 },
  cartThumbPlaceholder: { backgroundColor: '#e3eeda' },
  center: { alignItems: 'center', backgroundColor: colors.background, flex: 1, justifyContent: 'center' },
  container: { backgroundColor: colors.background, flex: 1, padding: 20 },
  emptyCart: { alignItems: 'center', backgroundColor: colors.surface, borderRadius: 12, padding: 20 },
  emptyCartSub: { color: colors.textSecondary, fontSize: 13, lineHeight: 19, marginTop: 6, textAlign: 'center' },
  emptyCartTitle: { color: colors.textPrimary, fontSize: 16, fontWeight: '700' },
  estimate: { color: colors.textPrimary, fontSize: 18, fontWeight: '600', marginBottom: 12 },
  guestBanner: {
    backgroundColor: '#fff4e0',
    borderColor: '#f0c36d',
    borderRadius: 10,
    borderWidth: 1,
    marginBottom: 12,
    padding: 12,
  },
  guestBannerText: { color: '#7a5c00', fontSize: 13, lineHeight: 19 },
  input: {
    backgroundColor: colors.surface,
    borderRadius: 10,
    color: colors.textPrimary,
    fontSize: 15,
    marginBottom: 12,
    padding: 12,
  },
  inputInvalid: { borderColor: colors.error, borderWidth: 1 },
  fieldError: { color: colors.error, fontSize: 12, lineHeight: 16, marginBottom: 10, marginTop: -8 },
  lineTotal: { color: colors.brandPrimary, fontSize: 14, fontWeight: '800' },
  message: { color: colors.success, marginTop: 16, textAlign: 'center' },
  modalBackdrop: {
    alignItems: 'center',
    backgroundColor: 'rgba(0,0,0,0.45)',
    flex: 1,
    justifyContent: 'center',
    padding: 28,
  },
  modalBody: {
    color: colors.textSecondary,
    fontSize: 14,
    lineHeight: 20,
    marginBottom: 18,
    marginTop: 8,
    textAlign: 'center',
  },
  modalBtn: { alignItems: 'center', borderRadius: 12, marginBottom: 10, paddingVertical: 14, width: '100%' },
  modalBtnPrimary: { backgroundColor: colors.brandPrimary },
  modalBtnPrimaryText: { color: '#fff', fontSize: 15, fontWeight: '800' },
  modalBtnSecondary: { backgroundColor: '#fff', borderColor: colors.brandPrimary, borderWidth: 1.5 },
  modalBtnSecondaryText: { color: colors.brandPrimary, fontSize: 15, fontWeight: '800' },
  modalCancel: { color: colors.textSecondary, fontSize: 13, marginTop: 2 },
  modalCard: {
    alignItems: 'center',
    backgroundColor: colors.surface,
    borderRadius: 16,
    maxWidth: 380,
    padding: 24,
    width: '100%',
  },
  modalGlyph: { fontSize: 34, marginBottom: 8 },
  modalTitle: { color: colors.textPrimary, fontSize: 19, fontWeight: '800' },
  paymentChip: {
    alignItems: 'center',
    backgroundColor: colors.surface,
    borderColor: 'rgba(0,0,0,0.08)',
    borderRadius: 12,
    borderWidth: 1.5,
    flex: 1,
    paddingVertical: 12,
  },
  paymentChipActive: { backgroundColor: '#e9f7ee', borderColor: colors.brandPrimary },
  paymentChipHint: { color: colors.textSecondary, fontSize: 10, marginTop: 2 },
  paymentChipHintActive: { color: colors.brandPrimary },
  paymentChipLabel: { color: colors.textPrimary, fontSize: 15, fontWeight: '700' },
  paymentChipLabelActive: { color: colors.brandPrimary },
  paymentRow: { flexDirection: 'row', gap: 10, marginBottom: 14 },
  // What the chosen fulfilment method means for the customer, in one short
  // paragraph — the panel's "pickup / courier not stated".
  fulfillmentNote: {
    backgroundColor: colors.background,
    borderColor: 'rgba(0,0,0,0.06)',
    borderRadius: 12,
    borderWidth: 1,
    marginBottom: 14,
    padding: 12,
  },
  fulfillmentNoteTitle: { color: colors.textPrimary, fontSize: 13, fontWeight: '700', marginBottom: 4 },
  fulfillmentNoteBody: { color: colors.textSecondary, fontSize: 12, lineHeight: 17 },
  qtyHint: { color: colors.textSecondary, fontSize: 12, marginBottom: 8, marginTop: -4 },
  qtyInput: { paddingVertical: 0 },
  removeText: { color: colors.error, fontSize: 12, marginTop: 6 },
  sectionTitle: { color: colors.textSecondary, fontSize: 16, fontWeight: '600', marginVertical: 12 },
  stepBtn: { paddingHorizontal: 10, paddingVertical: 4 },
  stepBtnDisabled: { opacity: 0.35 },
  stepText: { color: colors.brandPrimary, fontSize: 15, fontWeight: '700' },
  stepper: { alignItems: 'center', alignSelf: 'flex-start', backgroundColor: colors.background, borderColor: 'rgba(0,0,0,0.1)', borderRadius: 8, borderWidth: 1, flexDirection: 'row', marginTop: 8 },
  title: { color: colors.textPrimary, fontSize: 24, fontWeight: '700', marginBottom: 16 },
});
