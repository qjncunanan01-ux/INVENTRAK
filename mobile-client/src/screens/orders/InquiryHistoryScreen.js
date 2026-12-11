import { useCallback, useMemo, useState } from 'react';
import {
  AppState,
  ActivityIndicator,
  FlatList,
  Image,
  Linking,
  Modal,
  Platform,
  RefreshControl,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import { useFocusEffect } from '@react-navigation/native';
import * as ImagePicker from 'expo-image-picker';
import * as ImageManipulator from 'expo-image-manipulator';
import { apiPost, cancelOrderInquiry, getInquiryCosting, listBackOrders, listOrderInquiries, submitDeliveryBooking, useSessionUsername } from '../../api';
import EmptyState from '../../EmptyState';
import { useThemeColors } from '../../theme-context';

const COMPANY_DEMO = process.env.EXPO_PUBLIC_SYLVER_POLICY_DEMO === 'true';

const STATUS_TABS = [
  { key: 'all', label: 'All' },
  { key: 'pending', label: COMPANY_DEMO ? 'Review' : 'Placed' },
  { key: 'approved', label: COMPANY_DEMO ? 'Confirmed' : 'To prepare' },
  { key: 'preparing', label: 'Preparing' },
  { key: 'fulfilled', label: 'Ready / courier booking' },
  { key: 'delivered', label: 'Delivered' },
  { key: 'rejected', label: 'Rejected' },
  { key: 'cancelled', label: 'Cancelled' },
];

// Mirrors the server rule (catalog-orders/inquiry-lifecycle): only an unpaid
// pending or approved order can be cancelled in production. The button is hidden elsewhere, and
// the server refuses it anyway — this is affordance, not the guard.
const CANCELLABLE = COMPANY_DEMO ? ['pending', 'approved', 'preparing'] : ['pending', 'approved'];

// The reason list. The server validates against the same ids
// (catalog-orders/inquiry-lifecycle.js) and stores the visible label, so the
// console shows exactly what the customer read here.
const CANCELLATION_REASONS = [
  { id: 'ordered_by_mistake', label: 'Ordered by mistake' },
  { id: 'wrong_product', label: 'I selected the wrong product or variant' },
  { id: 'wrong_quantity', label: 'I entered the wrong quantity' },
  { id: 'change_order', label: 'I want to change my order' },
  { id: 'better_price', label: 'I found a better price elsewhere' },
  { id: 'no_longer_needed', label: 'I no longer need the product' },
  { id: 'change_address', label: 'I want to change my delivery address' },
  { id: 'change_payment', label: 'I want to change my payment method' },
  { id: 'duplicate_order', label: 'I accidentally placed a duplicate order' },
  { id: 'delivery_too_long', label: 'The estimated delivery time is too long' },
  { id: 'other', label: 'Other (requires an explanation)' },
];

const FULFILLMENT_LABELS = { pickup: 'Pickup at store', courier: 'Courier delivery' };
const LALAMOVE_PICKUP_ADDRESS = '23-B Mohawk Street, Concepcion Uno, Marikina City';
const LALAMOVE_APP_STORE_URL = Platform.OS === 'ios'
  ? 'https://apps.apple.com/ph/app/lalamove-fast-affordable/id735701965'
  : 'https://play.google.com/store/apps/details?id=hk.easyvan.app.client';

function lalamoveBookingUrl(dropoff) {
  return `https://web.lalamove.com/?location=PH&pickup=${encodeURIComponent(LALAMOVE_PICKUP_ADDRESS)}&dropoff=${encodeURIComponent(dropoff || '')}`;
}

function isLalamoveShareUrl(value) {
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'https:' && !parsed.username && !parsed.password &&
      (parsed.hostname.toLowerCase() === 'lalamove.com' || parsed.hostname.toLowerCase().endsWith('.lalamove.com'));
  } catch {
    return false;
  }
}

function amountDueForOrder(order) {
  const total = Number(order.estimated_cost || 0) + Number(order.delivery_fee || 0);
  return Math.max(0, total - Number(order.amount_paid || 0));
}

export default function InquiryHistoryScreen({ navigation }) {
  const { colors } = useThemeColors();
  const styles = useMemo(() => createStyles(colors), [colors]);
  // Order history is tied to a customer account: guests get a sign-in prompt
  // instead of an empty list.
  const isLoggedIn = !!useSessionUsername(null);
  const [inquiries, setInquiries] = useState([]);
  // Back-order status by inquiry id. One list request covers every order on
  // screen, and the server already scopes it to this customer's own orders —
  // so "is my order on back order, and why" is an answer the card can show
  // without a per-order request or any client-side filtering of other people's
  // data. A failure here must not hide the orders themselves.
  const [backOrders, setBackOrders] = useState({});
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [tab, setTab] = useState('all');
  const [search, setSearch] = useState('');
  // Cancellation flow: reason -> confirmation -> submit, through a Modal
  // (Alert.alert is a no-op on RN-web), then reloads the list.
  const [cancelTarget, setCancelTarget] = useState(null);
  const [cancelBusy, setCancelBusy] = useState(false);
  const [cancelNote, setCancelNote] = useState('');
  const [cancelReason, setCancelReason] = useState('');
  const [cancelDetails, setCancelDetails] = useState('');
  // 'reason' -> 'confirm': the customer sees what will be sent before it is.
  const [cancelStep, setCancelStep] = useState('reason');
  const [changeTarget, setChangeTarget] = useState(null);
  const [changeMessage, setChangeMessage] = useState('');
  const [returnTarget, setReturnTarget] = useState(null);
  const [returnReason, setReturnReason] = useState('damaged');
  const [returnMessage, setReturnMessage] = useState('');
  const [returnProofData, setReturnProofData] = useState('');
  const [requestBusy, setRequestBusy] = useState(false);
  const [requestError, setRequestError] = useState('');
  const [deliveryBookingInputs, setDeliveryBookingInputs] = useState({});
  const [deliveryBookingErrors, setDeliveryBookingErrors] = useState({});
  const [deliveryBookingBusyId, setDeliveryBookingBusyId] = useState(null);
  // Café economics for this customer's own orders. The snapshot is frozen at
  // submission and the endpoint is owner-scoped, so these are the numbers for
  // THIS order and nobody else's. Loaded on demand: most customers do not need
  // margin maths, and an extra request per order would slow the list.
  const [economics, setEconomics] = useState({});
  const [economicsBusyId, setEconomicsBusyId] = useState(null);
  const [economicsError, setEconomicsError] = useState('');

  const fetchData = useCallback(async() => {
    try {
      const data = await listOrderInquiries();
      setInquiries(data.data || (Array.isArray(data) ? data : []));
    } catch (err) {
      // Silently fail
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
    // Separate on purpose: back orders are extra context on top of the order
    // list, so their endpoint failing (or being older than this app) must not
    // blank the history.
    try {
      const rows = await listBackOrders();
      const byInquiry = {};
      for (const row of Array.isArray(rows) ? rows : []) {
        byInquiry[row.inquiry_id] = row;
      }
      setBackOrders(byInquiry);
    } catch {
      setBackOrders({});
    }
  }, []);

  // Cancelling goes through the lifecycle endpoint, never through a status PUT
  // (a customer has no business writing arbitrary statuses). Defined AFTER
  // fetchData because it reloads the list afterwards.
  const doCancel = useCallback(async() => {
    if (!cancelTarget || !cancelReason) return;
    setCancelBusy(true);
    try {
      await cancelOrderInquiry({ id: cancelTarget.id }, {
        cancellation_reason: cancelReason,
        ...(cancelDetails.trim() ? { cancellation_note: cancelDetails.trim() } : {}),
      });
      setCancelTarget(null);
      setCancelNote('');
      setCancelReason('');
      setCancelDetails('');
      setCancelStep('reason');
      await fetchData();
    } catch (err) {
      // Shown in the dialog body so the customer sees WHY it was refused (e.g.
      // the order was already fulfilled) instead of the dialog closing.
      setCancelNote(err && err.message ? err.message : 'Could not cancel this order.');
    } finally {
      setCancelBusy(false);
    }
  }, [cancelTarget, cancelReason, cancelDetails, fetchData]);

  const sendChangeRequest = async() => {
    if (!changeTarget || !changeMessage.trim()) return setRequestError('Describe what you need changed.');
    setRequestBusy(true);
    try {
      await apiPost(`/api/order-inquiries/${changeTarget.id}/change-request`, { message: changeMessage.trim() });
      setChangeTarget(null);
      setChangeMessage('');
      setRequestError('');
      await fetchData();
    } catch (err) {
      setRequestError(err.message || 'Could not send the change request.');
    } finally {
      setRequestBusy(false);
    }
  };

  const openLalamoveBooking = async(item) => {
    try {
      await Linking.openURL(lalamoveBookingUrl(item.delivery_address));
    } catch {
      setDeliveryBookingErrors((previous) => ({ ...previous, [item.id]: 'Could not open Lalamove. Copy the delivery address and open Lalamove manually.' }));
    }
  };

  const openLalamoveAppStore = async(item) => {
    try {
      await Linking.openURL(LALAMOVE_APP_STORE_URL);
    } catch {
      setDeliveryBookingErrors((previous) => ({ ...previous, [item.id]: 'Could not open the app store. Search for “Lalamove - Fast & Affordable” in your device’s app store.' }));
    }
  };

  const openSavedLalamoveLink = async(item) => {
    try {
      if (!isLalamoveShareUrl(item.delivery_booking_url)) throw new Error('This is not a valid Lalamove share link.');
      await Linking.openURL(item.delivery_booking_url);
    } catch (err) {
      setDeliveryBookingErrors((previous) => ({ ...previous, [item.id]: err.message || 'Could not open the Lalamove booking link.' }));
    }
  };

  const saveDeliveryBooking = async(item) => {
    const input = deliveryBookingInputs[item.id] || {};
    const reference = String(input.reference ?? item.delivery_booking_reference ?? '').trim();
    const url = String(input.url ?? item.delivery_booking_url ?? '').trim();
    if (!reference) {
      setDeliveryBookingErrors((previous) => ({ ...previous, [item.id]: 'Enter the Lalamove booking reference.' }));
      return;
    }
    if (url && !isLalamoveShareUrl(url)) {
      setDeliveryBookingErrors((previous) => ({ ...previous, [item.id]: 'Use the HTTPS Lalamove share link, or leave this field blank.' }));
      return;
    }
    setDeliveryBookingBusyId(item.id);
    setDeliveryBookingErrors((previous) => ({ ...previous, [item.id]: '' }));
    try {
      await submitDeliveryBooking(
        { id: item.id },
        { booking_reference: reference, ...(url ? { booking_url: url } : {}) },
      );
      await fetchData();
    } catch (err) {
      setDeliveryBookingErrors((previous) => ({ ...previous, [item.id]: err.message || 'Could not save the Lalamove booking details.' }));
    } finally {
      setDeliveryBookingBusyId(null);
    }
  };

  const loadEconomics = async(item) => {
    if (economics[item.id]) {
      setEconomics((previous) => {
        const next = { ...previous };
        delete next[item.id];
        return next;
      });
      return;
    }
    setEconomicsBusyId(item.id);
    setEconomicsError('');
    try {
      const data = await getInquiryCosting({ id: item.id });
      setEconomics((previous) => ({ ...previous, [item.id]: data }));
    } catch (err) {
      setEconomicsError(err.message || 'Could not load the costing for this order.');
    } finally {
      setEconomicsBusyId(null);
    }
  };

  const chooseReturnPhoto = async() => {
    try {
      const result = await ImagePicker.launchImageLibraryAsync({ mediaTypes: ['images'], allowsEditing: true, quality: 0.8 });
      if (result.canceled || !result.assets?.[0]?.uri) return;
      const compressed = await ImageManipulator.manipulateAsync(
        result.assets[0].uri,
        [{ resize: { width: 1200 } }],
        {
          compress: 0.62,
          format: ImageManipulator.SaveFormat.JPEG,
          base64: true,
        },
      );
      if (!compressed.base64 || compressed.base64.length > 870000) throw new Error('Choose a smaller photo (maximum 650 KB after compression).');
      setReturnProofData(`data:image/jpeg;base64,${compressed.base64}`);
      setRequestError('');
    } catch (err) {
      setRequestError(err.message || 'Could not read that photo.');
    }
  };

  const sendReturnRequest = async() => {
    if (!returnTarget || !returnProofData) return setRequestError('Attach a photo of the issue.');
    setRequestBusy(true);
    try {
      await apiPost(`/api/order-inquiries/${returnTarget.id}/return-requests`, { reason: returnReason, message: returnMessage.trim(), proof_data: returnProofData });
      setReturnTarget(null);
      setReturnMessage('');
      setReturnProofData('');
      setRequestError('');
      await fetchData();
    } catch (err) {
      setRequestError(err.message || 'Could not send the return request.');
    } finally {
      setRequestBusy(false);
    }
  };

  // Fetch while logged in — and REFETCH every time the tab gains focus, so a
  // freshly placed order (e.g. "View my orders" right after checkout) shows up
  // immediately instead of a stale list until pull-to-refresh. Also covers the
  // guest gate login path (the screen stays mounted across login).
  useFocusEffect(
    useCallback(() => {
      if (!isLoggedIn) return undefined;
      let inFlight = false;
      const refresh = async() => {
        if (inFlight || AppState.currentState !== 'active') return;
        inFlight = true;
        try {
          await fetchData();
        } finally {
          inFlight = false;
        }
      };
      refresh();
      const timer = setInterval(refresh, 10000);
      const appStateSubscription = AppState.addEventListener('change', (state) => {
        if (state === 'active') refresh();
      });
      return () => {
        clearInterval(timer);
        appStateSubscription.remove();
      };
    }, [isLoggedIn, fetchData]),
  );

  const onRefresh = useCallback(() => {
    setRefreshing(true);
    fetchData();
  }, [fetchData]);

  const getStatusColor = (status) => {
    switch (status) {
    case 'approved':
    case 'preparing': return colors.info;
    case 'fulfilled': return colors.success;
    case 'delivered': return colors.success;
    case 'rejected': return colors.error;
    case 'cancelled': return colors.textSecondary;
    default: return colors.warning;
    }
  };

  const getStatusLabel = (item) => {
    const labels = COMPANY_DEMO
      ? { pending: 'Review', approved: 'Confirmed', preparing: 'Preparing', fulfilled: item.fulfillment_method === 'courier' ? (item.delivery_booking_reference ? 'Lalamove booked' : 'Ready for courier pickup') : 'Ready for pickup' }
      : {
        pending: item.payment_method === 'qrph' && item.payment_status !== 'paid' ? 'Awaiting payment' : 'Order placed',
        approved: 'To prepare',
        preparing: 'Preparing',
        fulfilled: item.fulfillment_method === 'courier' ? (item.delivery_booking_reference ? 'Lalamove booked' : 'Ready for courier pickup') : 'Ready for pickup',
        delivered: 'Delivered', rejected: 'Rejected', cancelled: 'Cancelled',
      };
    return labels[item.status] || item.status;
  };

  const counts = useMemo(() => {
    const c = {
      all: inquiries.length,
      pending: 0,
      approved: 0,
      preparing: 0,
      fulfilled: 0,
      delivered: 0,
      rejected: 0,
      cancelled: 0,
    };
    inquiries.forEach((i) => { if (c[i.status] !== undefined) c[i.status] += 1; });
    return c;
  }, [inquiries]);

  // Rendered product lines for a card (also used by the search filter).
  // Handles the structured line items the app now sends ({ name, qty, price,
  // original_price }) AND legacy string entries ('Widget x2'), so older orders
  // still render correctly.
  const renderProducts = (raw) => {
    let parsed = null;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return raw;
    }
    if (!Array.isArray(parsed)) return parsed ? JSON.stringify(parsed) : '';
    return parsed
      .map((line) => {
        if (typeof line === 'string') return line;
        if (!line || typeof line !== 'object') return '';
        const qty = line.qty > 1 ? ` x${line.qty}` : '';
        const base = `${line.name || 'Item'}${qty}`;
        // Show the price the customer was charged, with a discount marker when
        // the line carried a deal (original price present + higher).
        const price = Number(line.unit_price ?? line.price);
        const original = Number(line.original_price);
        if (price > 0 && original > price) {
          return `${base} (P${price} deal, was P${original})`;
        }
        if (price > 0) return `${base} (P${price})`;
        return base;
      })
      .filter(Boolean)
      .join(', ');
  };

  // Live search (reviewer-style): filter by customer name, email, product,
  // payment method, or status — combined with the status tabs below.
  const shown = (tab === 'all' ? inquiries : inquiries.filter((i) => i.status === tab)).filter((i) => {
    const q = search.trim().toLowerCase();
    if (!q) return true;
    const productsText = renderProducts(i.products).toLowerCase();
    return (i.customer_name || '').toLowerCase().includes(q) ||
      (i.customer_email || '').toLowerCase().includes(q) ||
      (i.status || '').toLowerCase().includes(q) ||
      (i.payment_method || '').toLowerCase().includes(q) ||
      productsText.includes(q);
  });

  // Back-order block: WHY the order fell short and when it is promised, which
  // is the part a customer actually needs. Only shown when a back order exists
  // — most orders are fulfilled outright, and "no back order" is not news.
  // The status is reported as-is (open / fulfilled / cancelled): an order that
  // has since been fulfilled should not keep claiming it is on back order.
  const renderBackOrder = (backOrder) => {
    if (!backOrder) return null;
    const status = String(backOrder.status || 'open').toLowerCase();
    const open = status === 'open';
    return (
      <View style={[styles.backOrder, open ? styles.backOrderOpen : styles.backOrderDone]}>
        <Text style={[styles.backOrderLabel, open ? styles.backOrderLabelOpen : styles.backOrderLabelDone]}>
          {open ? 'Back order open' : status === 'cancelled' ? 'Back order cancelled' : 'Back order fulfilled'}
        </Text>
        {backOrder.reason ? (
          <Text style={styles.backOrderText}>{backOrder.reason}</Text>
        ) : null}
        {open && backOrder.requested_by_date ? (
          <Text style={styles.backOrderText}>Requested by: {backOrder.requested_by_date}</Text>
        ) : null}
        {backOrder.note ? <Text style={styles.backOrderNote}>{backOrder.note}</Text> : null}
      </View>
    );
  };

  // Status timeline (Shopee-style): Placed -> Approved -> Fulfilled -> Delivered.
  const renderTimeline = (item) => {
    let events = [];
    try {
      const parsed = JSON.parse(item.status_history || '[]');
      if (Array.isArray(parsed)) events = parsed;
    } catch {
      // Fall back to the current status when stored history is malformed.
    }
    if (events.length === 0) {
      events = [{ status: item.status, at: item.created_at }];
    }
    const labels = COMPANY_DEMO
      ? { pending: 'Review', approved: 'Confirmed', preparing: 'Preparing', fulfilled: item.fulfillment_method === 'courier' ? 'Ready for courier pickup' : 'Ready for pickup', delivered: 'Delivered', rejected: 'Rejected', cancelled: 'Cancelled' }
      : { pending: 'Placed', approved: 'To prepare', preparing: 'Preparing', fulfilled: item.fulfillment_method === 'courier' ? 'Ready for courier pickup' : 'Ready for pickup', delivered: 'Delivered', rejected: 'Rejected', cancelled: 'Cancelled' };
    return (
      <View style={styles.timeline}>
        {events.map((e, idx) => (
          <View key={idx} style={styles.timelineStep}>
            <View style={[styles.timelineDot, e.status === item.status && styles.timelineDotActive]} />
            <View style={styles.timelineBody}>
              <Text style={styles.timelineLabel}>{labels[e.status] || e.status}</Text>
              <Text style={styles.timelineDate}>
                {e.at ? new Date(e.at).toLocaleString() : ''}
              </Text>
            </View>
          </View>
        ))}
      </View>
    );
  };

  const parsedRequest = (raw) => {
    try { return typeof raw === 'string' ? JSON.parse(raw) : raw; } catch { return null; }
  };
  const returnWindowOpen = (item) => {
    const history = parsedRequest(item.status_history);
    const event = Array.isArray(history) ? [...history].reverse().find((row) => row.status === 'delivered') : null;
    const deliveredAt = Date.parse(event?.at || '');
    return Number.isFinite(deliveredAt) && deliveredAt <= Date.now() && Date.now() - deliveredAt <= 24 * 60 * 60 * 1000;
  };

  // Guest state: browsing is free, but order history needs an account. This
  // must render BEFORE the loading spinner — while a guest we skip the fetch
  // entirely, so loading never resolves.
  if (!isLoggedIn) {
    return (
      <View style={styles.center}>
        <Text style={styles.guestTitle}>Log in to see your orders</Text>
        <Text style={styles.guestSub}>
          Your order history will appear here once you have an account.
        </Text>
        <TouchableOpacity style={styles.guestBtnPrimary} onPress={() => navigation.navigate('Signup')}>
          <Text style={styles.guestBtnPrimaryText}>Create Account</Text>
        </TouchableOpacity>
        <TouchableOpacity style={styles.guestBtnSecondary} onPress={() => navigation.navigate('Login')}>
          <Text style={styles.guestBtnSecondaryText}>Log In</Text>
        </TouchableOpacity>
      </View>
    );
  }

  if (loading) {
    return (
      <View style={styles.center}>
        <ActivityIndicator size="large" color={colors.brandPrimary} />
      </View>
    );
  }

  return (
    <View style={styles.container}>
      {/* Live search bar */}
      <View style={styles.searchWrap}>
        <TextInput
          style={styles.searchInput}
          placeholder="Search orders, products, status..."
          value={search}
          onChangeText={setSearch}
          autoCapitalize="none"
        />
      </View>

      {/* Status tabs with counts, Shopee To Pay/To Ship/To Receive style */}
      <View style={styles.tabs}>
        <FlatList
          horizontal
          data={STATUS_TABS}
          keyExtractor={(t) => t.key}
          showsHorizontalScrollIndicator={false}
          renderItem={({ item }) => {
            const active = tab === item.key;
            return (
              <TouchableOpacity
                style={[styles.tab, active && styles.tabActive]}
                onPress={() => setTab(item.key)}
              >
                <Text style={[styles.tabText, active && styles.tabTextActive]}>
                  {item.label}
                </Text>
                <View style={[styles.countBadge, active && styles.countBadgeActive]}>
                  <Text style={[styles.countText, active && styles.countTextActive]}>
                    {counts[item.key] || 0}
                  </Text>
                </View>
              </TouchableOpacity>
            );
          }}
        />
      </View>

      <FlatList
        data={shown}
        keyExtractor={(item, index) => item?.id ?? item?.name ?? index}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} colors={[colors.brandPrimary]} />}
        contentContainerStyle={styles.listContent}
        renderItem={({ item }) => (
          <View style={styles.card}>
            <View style={styles.cardHeader}>
              <Text style={styles.itemTitle}>Order #{item.id}</Text>
              <View style={[styles.statusBadge, { backgroundColor: getStatusColor(item.status) }]}>
                <Text style={styles.statusText}>{getStatusLabel(item)}</Text>
              </View>
            </View>
            {item.customer_name ? <Text style={styles.detail}>Customer: {item.customer_name}</Text> : null}

            <Text style={styles.detail}>Email: {item.customer_email}</Text>
            <Text style={styles.detail}>
              Cost: P{Number(item.estimated_cost).toFixed(2)} ·{' '}
              Payment: {(item.payment_method || 'cod').toUpperCase()}
              {item.bulk_discount_amount ? ` · −P${Number(item.bulk_discount_amount).toFixed(2)} bulk discount` : ''}
              {COMPANY_DEMO && item.fulfillment_method === 'courier' && Number(item.delivery_fee || 0) > 0 ? ` · P${Number(item.delivery_fee).toFixed(2)} delivery` : ''}
              {item.payment_status === 'paid' ? ' · PAID' : ''}
              {item.payment_status === 'partial' ? ` · Partial: P${Number(item.amount_paid || 0).toFixed(2)} paid` : ''}
              {item.payment_status === 'pending_verification' ? ' · ⌛ Payment submitted for review' : ''}
              {item.payment_status === 'credit_pending' ? ' · ⌛ Existing credit terms awaiting staff approval' : ''}
              {item.payment_status === 'credit_approved' ? ` · Existing credit terms approved · P${Math.max(0, Number(item.estimated_cost || 0) + Number(item.delivery_fee || 0) - Number(item.amount_paid || 0)).toFixed(2)} on account` : ''}
              {!COMPANY_DEMO && item.payment_method === 'qrph' && item.payment_status !== 'paid' ? ' · ⏳ QR Ph payment due' : ''}
              {['unpaid', 'partial', 'failed'].includes(item.payment_status) && ['gcash', 'bank_transfer'].includes(item.payment_method) ? ' · ⏳ Payment due' : ''}
              {item.payment_customer_reference ? ` · GCash ref ${item.payment_customer_reference}` : ''}
            </Text>
            {COMPANY_DEMO && item.delivery_schedule ? (
              <Text style={styles.detail}>
                Delivery schedule: {item.delivery_schedule}
              </Text>
            ) : null}
            {COMPANY_DEMO && item.payment_status === 'credit_pending' ? (
              <Text style={styles.detail}>
                Sylver will check that your account has an existing credit arrangement
                before approving this order.
              </Text>
            ) : null}
            {/* Fulfilment preference + where it goes (Part 11). */}
            <Text style={styles.detail}>
              {item.fulfillment_method === 'courier' ? 'Courier' : 'Pickup'}{' · '}
              {FULFILLMENT_LABELS[item.fulfillment_method] || FULFILLMENT_LABELS.pickup}
            </Text>
            {item.delivery_address ? (
              <Text style={styles.detail} numberOfLines={2}>
                {item.delivery_address}
              </Text>
            ) : null}
            {item.fulfillment_method === 'courier' ? (
              <Text style={styles.detail}>
                After the store marks your order ready, book and pay Lalamove directly. Its courier fee
                is separate from your Sylver order payment.
              </Text>
            ) : null}
            {item.fulfillment_method === 'courier' && item.status === 'fulfilled' ? (
              <View style={styles.deliveryBookingBox}>
                <Text style={styles.deliveryBookingTitle}>Book your courier</Text>
                <Text style={styles.detail}>
                  Your order is ready at the store. Book and pay Lalamove directly; check the pickup
                  and drop-off before confirming. The web link below keeps both addresses filled in.
                </Text>
                <TouchableOpacity style={styles.requestBtn} onPress={() => openLalamoveBooking(item)} accessibilityRole="button">
                  <Text style={styles.requestBtnText}>Open Lalamove Web with addresses</Text>
                </TouchableOpacity>
                {Platform.OS === 'android' || Platform.OS === 'ios' ? (
                  <TouchableOpacity style={styles.requestBtn} onPress={() => openLalamoveAppStore(item)} accessibilityRole="button">
                    <Text style={styles.requestBtnText}>Open / install the Lalamove app</Text>
                  </TouchableOpacity>
                ) : null}
                {item.delivery_booking_reference ? (
                  <Text style={styles.detail}>Booking reference saved: {item.delivery_booking_reference}{item.delivery_booked_at ? ` · ${new Date(item.delivery_booked_at).toLocaleString()}` : ''}</Text>
                ) : null}
                <TextInput
                  style={styles.deliveryBookingInput}
                  value={deliveryBookingInputs[item.id]?.reference ?? item.delivery_booking_reference ?? ''}
                  onChangeText={(value) =>
                    setDeliveryBookingInputs((previous) => ({
                      ...previous,
                      [item.id]: { ...previous[item.id], reference: value },
                    }))
                  }
                  placeholder="Lalamove booking reference"
                  placeholderTextColor={colors.textSecondary}
                  maxLength={120}
                  autoCapitalize="characters"
                  accessibilityLabel="Lalamove booking reference"
                />
                <TextInput
                  style={styles.deliveryBookingInput}
                  value={deliveryBookingInputs[item.id]?.url ?? item.delivery_booking_url ?? ''}
                  onChangeText={(value) =>
                    setDeliveryBookingInputs((previous) => ({
                      ...previous,
                      [item.id]: { ...previous[item.id], url: value },
                    }))
                  }
                  placeholder="Lalamove share link (optional)"
                  placeholderTextColor={colors.textSecondary}
                  keyboardType="url"
                  autoCapitalize="none"
                  maxLength={2000}
                  accessibilityLabel="Lalamove share link, optional"
                />
                <TouchableOpacity style={styles.paymentBtn} disabled={deliveryBookingBusyId === item.id} onPress={() => saveDeliveryBooking(item)} accessibilityRole="button">
                  <Text style={styles.paymentBtnText}>{deliveryBookingBusyId === item.id ? 'Saving…' : item.delivery_booking_reference ? 'Update booking details' : 'Save booking details'}</Text>
                </TouchableOpacity>
                {item.delivery_booking_url && isLalamoveShareUrl(item.delivery_booking_url) ? (
                  <TouchableOpacity style={styles.requestBtn} onPress={() => openSavedLalamoveLink(item)} accessibilityRole="button">
                    <Text style={styles.requestBtnText}>Open Lalamove booking link</Text>
                  </TouchableOpacity>
                ) : null}
                {deliveryBookingErrors[item.id] ? (
                  <Text style={styles.deliveryBookingError}>{deliveryBookingErrors[item.id]}</Text>
                ) : null}
                <Text style={styles.detail}>
                  Lalamove status and delivery confirmation are handled separately; Sylver will update
                  this order when delivery is confirmed.
                </Text>
              </View>
            ) : null}
            {/* Why it was rejected / cancelled — never a bare status chip. */}
            {item.status === 'rejected' && item.rejection_reason ? (
              <View style={styles.reasonBox}>
                <Text style={styles.reasonLabel}>Rejected</Text>
                <Text style={styles.reasonText}>{item.rejection_reason}</Text>
              </View>
            ) : null}
            {item.status === 'cancelled' ? (
              <View style={styles.reasonBox}>
                <Text style={styles.reasonLabel}>Cancelled by you</Text>
                <Text style={styles.reasonText}>
                  {item.cancelled_at ? new Date(item.cancelled_at).toLocaleString() : '—'}
                  {item.cancellation_reason ? ` · ${item.cancellation_reason}` : ''}
                </Text>
              </View>
            ) : null}
            <Text style={styles.detail} numberOfLines={2}>
              Products: {renderProducts(item.products)}
            </Text>
            {renderBackOrder(backOrders[item.id])}
            {/* Customer costing: cost per serving, suggested selling price and
                possible profit for this order's frozen snapshot. Hidden until
                asked for — it is planning information, not checkout data. */}
            <TouchableOpacity
              style={styles.requestBtn}
              onPress={() => loadEconomics(item)}
              disabled={economicsBusyId === item.id}
              accessibilityRole="button"
            >
              <Text style={styles.requestBtnText}>
                {economicsBusyId === item.id
                  ? 'Loading costing…'
                  : economics[item.id]
                    ? 'Hide café economics'
                    : 'Show café economics'}
              </Text>
            </TouchableOpacity>
            {economics[item.id] ? (
              <View style={styles.reasonBox}>
                <Text style={styles.reasonLabel}>Café economics</Text>
                {economics[item.id].total_cost === null || economics[item.id].total_cost === undefined ? (
                  <Text style={styles.reasonText}>
                    The store has not recorded a cost for these items, so cost per serving and profit cannot be shown.
                  </Text>
                ) : (
                  <>
                    <Text style={styles.reasonText}>
                      Servings / units: {economics[item.id].target_quantity ?? '—'}
                    </Text>
                    <Text style={styles.reasonText}>
                      Cost per serving: P{Number(economics[item.id].cost_per_cup || 0).toFixed(2)}
                    </Text>
                    <Text style={styles.reasonText}>
                      Suggested selling price: P{Number(economics[item.id].suggested_selling_price || 0).toFixed(2)}
                    </Text>
                    <Text style={styles.reasonText}>
                      Possible profit: P{Number(economics[item.id].estimated_profit || 0).toFixed(2)}
                    </Text>
                    <Text style={styles.detail}>
                      Margin target: {economics[item.id].margin_percent ?? '—'}% · Cost basis: {economics[item.id].cost_basis}
                    </Text>
                  </>
                )}
              </View>
            ) : null}
            {economicsError ? <Text style={styles.deliveryBookingError}>{economicsError}</Text> : null}
            {renderTimeline(item)}
            {!COMPANY_DEMO && item.payment_method === 'qrph' && item.payment_status !== 'paid' && item.payment_url ? (
              <TouchableOpacity
                style={styles.paymentBtn}
                onPress={() => navigation.navigate('Payment', {
                  inquiryId: item.id,
                  payment: {
                    payment_method: item.payment_method,
                    payment_reference: item.payment_reference,
                    payment_url: item.payment_url,
                    payment_qr: item.payment_qr,
                    payment_provider: item.payment_provider,
                    amount_due: amountDueForOrder(item),
                  },
                })}
              >
                <Text style={styles.paymentBtnText}>
                  Continue QR Ph payment · P{amountDueForOrder(item).toFixed(2)}
                </Text>
              </TouchableOpacity>
            ) : null}
            {COMPANY_DEMO && (
              (['approved', 'preparing'].includes(item.status) && ['gcash', 'bank_transfer'].includes(item.payment_method)) ||
              (['approved', 'preparing'].includes(item.status) && item.payment_method === 'card' && item.payment_provider === 'demo_card')
            ) && item.payment_status !== 'paid' ? (
                <TouchableOpacity
                  style={styles.paymentBtn}
                  onPress={() => navigation.navigate('Payment', {
                    inquiryId: item.id,
                    payment: {
                      payment_method: item.payment_method,
                      payment_reference: item.payment_reference,
                      payment_provider: item.payment_provider,
                      amount_due: amountDueForOrder(item),
                    },
                  })}
                >
                  <Text style={styles.paymentBtnText}>
                    {item.payment_method === 'card' ? 'Complete demo card transaction' : 'Submit payment receipt'}
                    {' · P'}{amountDueForOrder(item).toFixed(2)}
                  </Text>
                </TouchableOpacity>
              ) : null}
            {COMPANY_DEMO && item.payment_method === 'cash' && item.fulfillment_method === 'pickup' && item.status === 'fulfilled' && item.payment_status !== 'paid' ? (
              <Text style={styles.detail}>Cash is due when you collect your order at the store.</Text>
            ) : null}
            {COMPANY_DEMO && ['pending', 'approved', 'preparing'].includes(item.status) ? (
              parsedRequest(item.change_request)?.status === 'pending' ? (
                <Text style={styles.detail}>Change request: waiting for Sylver to review.</Text>
              ) : (
                <TouchableOpacity style={styles.requestBtn} onPress={() => { setRequestError(''); setChangeTarget(item); }}>
                  <Text style={styles.requestBtnText}>Request an order change</Text>
                </TouchableOpacity>
              )
            ) : null}
            {COMPANY_DEMO && item.status === 'delivered' ? (
              parsedRequest(item.return_requests)?.some((request) => request.status === 'pending') ? (
                <Text style={styles.detail}>Return request: waiting for Sylver to review.</Text>
              ) : returnWindowOpen(item) ? (
                <TouchableOpacity style={styles.requestBtn} onPress={() => { setRequestError(''); setReturnReason('damaged'); setReturnTarget(item); }}>
                  <Text style={styles.requestBtnText}>Report an order issue · 24 hours</Text>
                </TouchableOpacity>
              ) : null
            ) : null}
            <View style={styles.cardFooter}>
              <Text style={styles.date}>{new Date(item.created_at).toLocaleString()}</Text>
              {(CANCELLABLE.includes(item.status) && (COMPANY_DEMO || item.payment_status !== 'paid')) || (COMPANY_DEMO && item.status === 'fulfilled' && item.fulfillment_method === 'pickup') ? (
                <TouchableOpacity
                  onPress={() => { setCancelNote(''); setCancelReason(''); setCancelDetails(''); setCancelStep('reason'); setCancelTarget(item); }}
                  style={styles.cancelBtn}
                  accessibilityRole="button"
                  accessibilityLabel={`Cancel order ${item.id}`}
                  hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                >
                  <Text style={styles.cancelBtnText}>Cancel order</Text>
                </TouchableOpacity>
              ) : null}
            </View>
          </View>
        )}
        ListEmptyComponent={
          <EmptyState
            title={tab === 'all' ? 'No orders yet' : `No ${tab} orders`}
            sub={
              tab === 'all'
                ? 'Your orders and their payment and delivery progress will appear here.'
                : `You have no ${tab} orders right now — try another status or place an order.`
            }
          />
        }
      />

      <TouchableOpacity
        style={styles.newInquiry}
        onPress={() => navigation.navigate('CatalogTab', { screen: 'Products' })}
      >
        <Text style={styles.newInquiryText}>+ Shop products</Text>
      </TouchableOpacity>

      {/* Cancellation: reason (required) -> confirmation -> submit. A Modal, not
          Alert.alert, because the reason list must be selectable and Alert is a
          no-op on RN-web. */}
      <Modal
        visible={Boolean(cancelTarget)}
        transparent
        animationType="fade"
        onRequestClose={() => { if (!cancelBusy) { setCancelTarget(null); setCancelNote(''); setCancelStep('reason'); } }}
      >
        <View style={styles.formBackdrop}>
          <View style={styles.formCard}>
            {cancelStep === 'reason' ? (
              <>
                <Text style={styles.formTitle}>Why are you cancelling?</Text>
                <Text style={styles.formHint}>
                  Order #{cancelTarget ? cancelTarget.id : ''}. Choose a reason — the store
                  uses it to improve, so it is required.
                </Text>
                <View style={styles.reasonChoices}>
                  {CANCELLATION_REASONS.map((reason) => (
                    <TouchableOpacity
                      key={reason.id}
                      style={[styles.reasonChoice, cancelReason === reason.id && styles.reasonChoiceActive]}
                      onPress={() => { setCancelReason(reason.id); setCancelNote(''); }}
                      accessibilityRole="radio"
                      accessibilityState={{ selected: cancelReason === reason.id }}
                    >
                      <Text style={[styles.reasonChoiceText, cancelReason === reason.id && styles.reasonChoiceTextActive]}>
                        {reason.label}
                      </Text>
                    </TouchableOpacity>
                  ))}
                </View>
                <TextInput
                  style={styles.formInput}
                  multiline
                  value={cancelDetails}
                  onChangeText={setCancelDetails}
                  placeholder={cancelReason === 'other' ? 'Explain the reason (required)' : 'Anything else we should know? (optional)'}
                  maxLength={500}
                />
                {cancelNote ? <Text style={styles.formError}>{cancelNote}</Text> : null}
                <TouchableOpacity
                  style={[styles.paymentBtn, (!cancelReason || (cancelReason === 'other' && !cancelDetails.trim())) && styles.disabledBtn]}
                  disabled={!cancelReason || (cancelReason === 'other' && !cancelDetails.trim())}
                  onPress={() => setCancelStep('confirm')}
                >
                  <Text style={styles.paymentBtnText}>Continue</Text>
                </TouchableOpacity>
                <TouchableOpacity onPress={() => { setCancelTarget(null); setCancelNote(''); }}>
                  <Text style={styles.modalCancel}>Keep my order</Text>
                </TouchableOpacity>
              </>
            ) : (
              <>
                <Text style={styles.formTitle}>Cancel order #{cancelTarget ? cancelTarget.id : ''}?</Text>
                <Text style={styles.formHint}>
                  Reason: {(CANCELLATION_REASONS.find((reason) => reason.id === cancelReason) || {}).label}
                  {cancelDetails.trim() ? `\nDetails: ${cancelDetails.trim()}` : ''}
                </Text>
                <Text style={styles.formHint}>
                  This cancels the order and tells the store. It cannot be undone — you
                  would need to place a new order. If you already paid, the store marks
                  it for refund review.
                </Text>
                {cancelNote ? <Text style={styles.formError}>{cancelNote}</Text> : null}
                <TouchableOpacity
                  style={[styles.paymentBtn, cancelBusy && styles.disabledBtn]}
                  disabled={cancelBusy}
                  onPress={() => { if (!cancelBusy) doCancel(); }}
                  accessibilityRole="button"
                  accessibilityLabel="Confirm cancellation"
                >
                  <Text style={styles.paymentBtnText}>{cancelBusy ? 'Cancelling…' : 'Yes, cancel this order'}</Text>
                </TouchableOpacity>
                <TouchableOpacity disabled={cancelBusy} onPress={() => setCancelStep('reason')}>
                  <Text style={styles.modalCancel}>Back</Text>
                </TouchableOpacity>
              </>
            )}
          </View>
        </View>
      </Modal>

      <Modal visible={Boolean(changeTarget)} transparent animationType="fade" onRequestClose={() => setChangeTarget(null)}>
        <View style={styles.formBackdrop}>
          <View style={styles.formCard}>
            <Text style={styles.formTitle}>Request a change</Text>
            <Text style={styles.formHint}>
              Sylver must review and accept the request. Sending it does not change
              the order automatically.
            </Text>
            <TextInput style={styles.formInput} multiline value={changeMessage} onChangeText={setChangeMessage} placeholder="Describe the change you need" maxLength={1000} />
            {requestError ? <Text style={styles.formError}>{requestError}</Text> : null}
            <TouchableOpacity style={styles.paymentBtn} disabled={requestBusy} onPress={sendChangeRequest}>
              <Text style={styles.paymentBtnText}>{requestBusy ? 'Sending…' : 'Send change request'}</Text>
            </TouchableOpacity>
            <TouchableOpacity onPress={() => { setChangeTarget(null); setRequestError(''); }}><Text style={styles.modalCancel}>Cancel</Text></TouchableOpacity>
          </View>
        </View>
      </Modal>

      <Modal visible={Boolean(returnTarget)} transparent animationType="fade" onRequestClose={() => setReturnTarget(null)}>
        <View style={styles.formBackdrop}>
          <View style={styles.formCard}>
            <Text style={styles.formTitle}>Report a delivered order issue</Text>
            <Text style={styles.formHint}>
              Send within 24 hours of delivery. Staff review the report and any
              refund; this demo does not transfer money.
            </Text>
            <View style={styles.reasonChoices}>
              {['incorrect', 'damaged', 'defective', 'discrepancy'].map((reason) => (
                <TouchableOpacity
                  key={reason}
                  style={[
                    styles.reasonChoice,
                    returnReason === reason && styles.reasonChoiceActive,
                  ]}
                  onPress={() => setReturnReason(reason)}
                >
                  <Text
                    style={[
                      styles.reasonChoiceText,
                      returnReason === reason && styles.reasonChoiceTextActive,
                    ]}
                  >
                    {reason}
                  </Text>
                </TouchableOpacity>
              ))}
            </View>
            <TextInput style={styles.formInput} multiline value={returnMessage} onChangeText={setReturnMessage} placeholder="Describe the issue (optional)" maxLength={1000} />
            <TouchableOpacity style={styles.requestBtn} onPress={chooseReturnPhoto}>
              <Text style={styles.requestBtnText}>{returnProofData ? 'Photo attached' : 'Attach issue photo'}</Text>
            </TouchableOpacity>
            {returnProofData ? <Image source={{ uri: returnProofData }} style={styles.proofPreview} resizeMode="contain" /> : null}
            {requestError ? <Text style={styles.formError}>{requestError}</Text> : null}
            <TouchableOpacity
              style={styles.paymentBtn}
              disabled={requestBusy || !returnProofData}
              onPress={sendReturnRequest}
            >
              <Text style={styles.paymentBtnText}>{requestBusy ? 'Sending…' : 'Send return request'}</Text>
            </TouchableOpacity>
            <TouchableOpacity onPress={() => { setReturnTarget(null); setRequestError(''); }}><Text style={styles.modalCancel}>Cancel</Text></TouchableOpacity>
          </View>
        </View>
      </Modal>
    </View>
  );
}

const createStyles = (colors) => StyleSheet.create({
  card: { backgroundColor: colors.surface, borderRadius: 12, marginBottom: 12, padding: 14 },
  deliveryBookingBox: {
    backgroundColor: colors.background,
    borderColor: colors.border,
    borderRadius: 10,
    borderWidth: 1,
    marginTop: 8,
    padding: 12,
  },
  deliveryBookingTitle: { color: colors.textPrimary, fontSize: 14, fontWeight: '800', marginBottom: 5 },
  deliveryBookingInput: {
    backgroundColor: colors.surface,
    borderColor: colors.border,
    borderRadius: 8,
    borderWidth: 1,
    color: colors.textPrimary,
    fontSize: 14,
    marginTop: 8,
    paddingHorizontal: 11,
    paddingVertical: 10,
  },
  deliveryBookingError: { color: colors.error, fontSize: 12, marginTop: 6 },
  cardFooter: { alignItems: 'center', flexDirection: 'row', justifyContent: 'space-between', marginTop: 6 },
  cancelBtn: { borderColor: colors.error, borderRadius: 8, borderWidth: 1, paddingHorizontal: 10, paddingVertical: 5 },
  cancelBtnText: { color: colors.error, fontSize: 12, fontWeight: '700' },
  paymentBtn: { alignItems: 'center', backgroundColor: colors.brandPrimary, borderRadius: 8, marginTop: 10, paddingHorizontal: 12, paddingVertical: 10 },
  paymentBtnText: { color: '#fff', fontSize: 13, fontWeight: '700' },
  disabledBtn: { opacity: 0.45 },
  requestBtn: { alignSelf: 'flex-start', borderColor: colors.brandPrimary, borderRadius: 8, borderWidth: 1, marginTop: 8, paddingHorizontal: 10, paddingVertical: 7 },
  requestBtnText: { color: colors.brandPrimary, fontSize: 12, fontWeight: '700' },
  formBackdrop: { alignItems: 'center', backgroundColor: 'rgba(0,0,0,0.48)', flex: 1, justifyContent: 'center', padding: 22 },
  formCard: { backgroundColor: colors.surface, borderRadius: 16, maxWidth: 460, padding: 18, width: '100%' },
  formTitle: { color: colors.textPrimary, fontSize: 18, fontWeight: '800', marginBottom: 6 },
  formHint: { color: colors.textSecondary, fontSize: 13, lineHeight: 18, marginBottom: 12 },
  formInput: { backgroundColor: colors.background, borderColor: colors.border, borderRadius: 10, borderWidth: 1, color: colors.textPrimary, minHeight: 80, padding: 12, textAlignVertical: 'top' },
  formError: { color: colors.error, fontSize: 12, marginTop: 7 },
  modalCancel: { color: colors.textSecondary, fontSize: 13, padding: 8, textAlign: 'center' },
  reasonChoices: { flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginBottom: 10 },
  reasonChoice: {
    borderColor: colors.border,
    borderRadius: 15,
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  reasonChoiceActive: { backgroundColor: colors.brandPrimary, borderColor: colors.brandPrimary },
  reasonChoiceText: { color: colors.textSecondary, fontSize: 12 },
  reasonChoiceTextActive: { color: '#fff', fontWeight: '700' },
  proofPreview: { height: 100, marginTop: 8, width: '100%' },
  reasonBox: {
    backgroundColor: colors.background,
    borderColor: 'rgba(0,0,0,0.06)',
    borderRadius: 10,
    borderWidth: 1,
    marginTop: 8,
    padding: 10,
  },
  reasonLabel: { color: colors.textPrimary, fontSize: 11, fontWeight: '800', letterSpacing: 0.6, marginBottom: 2, textTransform: 'uppercase' },
  reasonText: { color: colors.textSecondary, fontSize: 12, lineHeight: 17 },
  backOrder: { borderRadius: 10, borderWidth: 1.5, marginTop: 10, padding: 10 },
  backOrderDone: { backgroundColor: 'rgba(46,125,50,0.08)', borderColor: colors.success },
  backOrderLabel: { fontSize: 11, fontWeight: '900', letterSpacing: 0.4, textTransform: 'uppercase' },
  backOrderLabelDone: { color: colors.success },
  backOrderLabelOpen: { color: colors.warning },
  backOrderNote: { color: colors.textSecondary, fontSize: 11, marginTop: 4 },
  backOrderOpen: { backgroundColor: 'rgba(184,134,11,0.10)', borderColor: colors.warning },
  backOrderText: { color: colors.textPrimary, fontSize: 13, lineHeight: 18, marginTop: 3 },
  cardHeader: { alignItems: 'center', flexDirection: 'row', justifyContent: 'space-between', marginBottom: 8 },
  center: { alignItems: 'center', backgroundColor: colors.background, flex: 1, justifyContent: 'center' },
  container: { backgroundColor: colors.background, flex: 1 },
  countBadge: { backgroundColor: 'rgba(0,0,0,0.08)', borderRadius: 9, marginLeft: 6, paddingHorizontal: 6, paddingVertical: 1 },
  countBadgeActive: { backgroundColor: 'rgba(255,255,255,0.25)' },
  countText: { color: colors.textSecondary, fontSize: 11, fontWeight: '700' },
  countTextActive: { color: '#fff' },
  date: { color: colors.textSecondary, fontSize: 12, marginTop: 6 },
  detail: { color: colors.textSecondary, fontSize: 13, marginBottom: 3 },
  guestBtnPrimary: {
    backgroundColor: colors.brandPrimary,
    borderRadius: 12,
    marginBottom: 10,
    paddingHorizontal: 48,
    paddingVertical: 14,
  },
  guestBtnPrimaryText: { color: '#fff', fontSize: 15, fontWeight: '700' },
  guestBtnSecondary: {
    borderColor: colors.brandPrimary,
    borderRadius: 12,
    borderWidth: 1.5,
    paddingHorizontal: 48,
    paddingVertical: 14,
  },
  guestBtnSecondaryText: { color: colors.brandPrimary, fontSize: 15, fontWeight: '700' },
  guestGlyph: { color: colors.brandPrimary, fontSize: 40, fontWeight: '700', marginBottom: 12 },
  guestSub: { color: colors.textSecondary, fontSize: 13, lineHeight: 19, marginBottom: 24, marginTop: 6, paddingHorizontal: 32, textAlign: 'center' },
  guestTitle: { color: colors.textPrimary, fontSize: 18, fontWeight: '700', textAlign: 'center' },
  itemTitle: { color: colors.textPrimary, flex: 1, fontSize: 16, fontWeight: '700' },
  listContent: { padding: 16 },
  newInquiry: { alignItems: 'center', backgroundColor: colors.brandPrimary, borderRadius: 12, marginBottom: 20, marginHorizontal: 16, paddingVertical: 14 },
  newInquiryText: { color: '#fff', fontSize: 15, fontWeight: '700' },
  searchInput: {
    backgroundColor: colors.background,
    borderRadius: 10,
    color: colors.textPrimary,
    fontSize: 15,
    paddingHorizontal: 14,
    paddingVertical: 10,
  },
  searchWrap: { backgroundColor: colors.surface, paddingHorizontal: 16, paddingTop: 12 },
  statusBadge: { borderRadius: 6, paddingHorizontal: 8, paddingVertical: 3 },
  statusText: { color: '#fff', fontSize: 11, fontWeight: '600', textTransform: 'uppercase' },
  tab: { alignItems: 'center', backgroundColor: colors.background, borderRadius: 18, flexDirection: 'row', marginHorizontal: 4, paddingHorizontal: 14, paddingVertical: 8 },
  tabActive: { backgroundColor: colors.brandPrimary },
  tabText: { color: colors.textSecondary, fontSize: 13, fontWeight: '600' },
  tabTextActive: { color: '#fff' },
  tabs: { backgroundColor: colors.surface, borderBottomColor: 'rgba(0,0,0,0.06)', borderBottomWidth: 1, paddingVertical: 10 },
  timeline: { borderTopColor: 'rgba(0,0,0,0.05)', borderTopWidth: 1, marginTop: 10, paddingTop: 8 },
  timelineBody: { flex: 1 },
  timelineDate: { color: colors.textSecondary, fontSize: 11 },
  timelineDot: { backgroundColor: 'rgba(0,0,0,0.12)', borderRadius: 5, height: 10, marginRight: 8, marginTop: 4, width: 10 },
  timelineDotActive: { backgroundColor: colors.brandPrimary },
  timelineLabel: { color: colors.textPrimary, fontSize: 13, fontWeight: '600', textTransform: 'capitalize' },
  timelineStep: { alignItems: 'flex-start', flexDirection: 'row', marginBottom: 6 },
});
