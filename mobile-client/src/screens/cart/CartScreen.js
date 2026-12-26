import { useCallback, useMemo, useState } from 'react';
import { ActivityIndicator, FlatList, Image, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { useFocusEffect } from '@react-navigation/native';
import { SafeAreaView } from 'react-native-safe-area-context';
import MaterialCommunityIcons from '@expo/vector-icons/MaterialCommunityIcons';
import { getInventory, imageUrl, listAllProducts, listPurchaseLimits, useSessionUsername } from '../../api';
import { MAX_UNITS_PER_PRODUCT, useCart } from '../../cart-context';
import { useThemeColors } from '../../theme-context';
import Dialog from '../../Dialog';
import { productTitle } from '../../product-enrichment';
import { showToast } from '../../toast';
import QtyInput from '../../QtyInput';

// The cart holds supplies and current catalog prices until the customer checks out.
export default function CartScreen({ navigation }) {
  const { colors } = useThemeColors();
  const styles = useMemo(() => createStyles(colors), [colors]);
  const isLoggedIn = !!useSessionUsername(null);
  const { items, itemCount, count, hydrated, setQty, removeItem, clear } = useCart();
  const [stockById, setStockById] = useState({});
  const [catalogById, setCatalogById] = useState({});
  // Per-product purchase limit for this customer, from the server. Absent means
  // the product has no limit, which is the normal case.
  const [limitById, setLimitById] = useState({});

  useFocusEffect(useCallback(() => {
    let cancelled = false;
    Promise.all([
      getInventory().catch(() => null),
      listAllProducts().catch(() => []),
      // Never let a limits failure hide the cart: an older backend answers 404.
      listPurchaseLimits().catch(() => null),
    ]).then(([response, products, limitsResponse]) => {
      if (cancelled) return;
      const byId = {};
      for (const row of (limitsResponse && limitsResponse.limits) || []) {
        if (row && row.product_id != null) byId[Number(row.product_id)] = row;
      }
      setLimitById(byId);
      const inventory = response && response.data ? response.data : response;
      const stock = {};
      (inventory && inventory.items || []).forEach((row) => {
        if (row && row.product && row.product.id != null) stock[Number(row.product.id)] = Number(row.total) || 0;
      });
      setStockById(stock);
      const list = Array.isArray(products) ? products : Array.isArray(products?.data) ? products.data : [];
      setCatalogById(Object.fromEntries(list.map((product) => [Number(product.id), product])));
    }).catch(() => {});
    return () => { cancelled = true; };
  }, []));

  const goCheckout = () => {
    navigation.navigate('OrdersTab', { screen: 'OrderInquiry' });
  };

  const goBrowse = () => {
    navigation.navigate('CatalogTab', { screen: 'Products' });
  };

  const [confirmClear, setConfirmClear] = useState(false);

  // Gate on the provider's hydrated flag (not a timer) so a saved cart is
  // never briefly flashed as empty while AsyncStorage is still loading.
  if (!hydrated) {
    return (
      <SafeAreaView style={styles.safeArea} edges={['top']}><View style={styles.center}>
        <ActivityIndicator size="large" color={colors.brandPrimary} />
      </View></SafeAreaView>
    );
  }

  if (!isLoggedIn) {
    return (
      <SafeAreaView style={styles.safeArea} edges={['top']}><View style={styles.lockWrap}>
        <MaterialCommunityIcons name="cart-outline" size={48} color={colors.brandPrimary} style={styles.lockGlyph} />
        <Text style={styles.lockTitle}>Log in to see your cart</Text>
        <Text style={styles.lockBody}>
          Your cart is a member feature — create a free account or log in to
          build your order.
        </Text>
        <TouchableOpacity style={[styles.lockBtn, styles.lockBtnPrimary]} onPress={() => navigation.navigate('Signup')} activeOpacity={0.85}>
          <Text style={styles.lockBtnPrimaryText}>Create Account</Text>
        </TouchableOpacity>
        <TouchableOpacity style={[styles.lockBtn, styles.lockBtnGhost]} onPress={() => navigation.navigate('Login')} activeOpacity={0.85}>
          <Text style={styles.lockBtnGhostText}>Log In</Text>
        </TouchableOpacity>
      </View></SafeAreaView>
    );
  }

  if (items.length === 0) {
    return (
      <SafeAreaView style={styles.safeArea} edges={['top']}><View style={styles.container}>
        <View style={styles.header}>
          <MaterialCommunityIcons name="cart-outline" size={22} color="#fff" />
          <Text style={styles.headerTitle}>Your cart</Text>
        </View>
        <View style={styles.emptyWrap}>
          <MaterialCommunityIcons name="cart-outline" size={48} color={colors.textSecondary} style={styles.emptyGlyph} />
          <Text style={styles.emptyTitle}>Your cart is empty</Text>
          <Text style={styles.emptySub}>
            Browse the catalog and tap + on any supply to build your order.
          </Text>
          <TouchableOpacity style={styles.browseBtn} onPress={goBrowse} activeOpacity={0.8}>
            <Text style={styles.browseBtnText}>Browse products</Text>
          </TouchableOpacity>
        </View>
      </View></SafeAreaView>
    );
  }

  return (
    <SafeAreaView style={styles.safeArea} edges={['top']}><View style={styles.container}>
      <View style={styles.header}>
        <MaterialCommunityIcons name="cart-outline" size={22} color="#fff" />
        <Text style={styles.headerTitle}>Your cart</Text>
        <Text style={styles.headerCount}>{count} unit{count === 1 ? '' : 's'}</Text>
      </View>

      <Text style={styles.qtyHint}>
        Tap a quantity number to type it directly — for example 50 or 100 for bulk orders.
      </Text>
      <FlatList
        data={items}
        keyExtractor={(item, index) => String(item.product?.id ?? item.product?.name ?? index)}
        contentContainerStyle={styles.listContent}
        renderItem={({ item }) => {
          const product = catalogById[Number(item.product.id)] || item.product;
          const price = Number(product.price) || 0;
          // What this customer may still buy of this product, from the server.
          // Stock and the purchase limit are separate ceilings; both apply.
          const limit = limitById[Number(item.product.id)];
          const limitLeft = limit ? Number(limit.remaining) : undefined;
          const overLimit = Number.isFinite(limitLeft) && item.qty > limitLeft;
          // Shared by the + button and the typed quantity box: stock, the
          // purchase limit and the 10,000-unit cap all apply to bulk entries.
          // A larger value is cut to the ceiling with a toast, and the count
          // that is now in the cart is returned (null when it stays as it was).
          const changeQty = (next) => {
            let qty = next;
            if (limit && Number.isFinite(limitLeft) && qty > limitLeft) {
              const periodLabel = limit.period === 'lifetime' ? 'lifetime limit' : `per-${limit.period} purchase limit`;
              showToast(
                `You have already ordered ${limit.used} unit(s) of ${product.name}. You can only purchase ${limitLeft} more unit(s) within the current ${periodLabel} (maximum ${limit.max}).`,
              );
              qty = Math.floor(limitLeft);
            }
            if (qty > MAX_UNITS_PER_PRODUCT) {
              showToast(`Maximum ${MAX_UNITS_PER_PRODUCT.toLocaleString()} units per product.`);
              qty = MAX_UNITS_PER_PRODUCT;
            }
            const available = stockById[Number(item.product.id)];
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
            if (qty !== item.qty) setQty(item.product.id, qty);
            return qty;
          };
          return (
            <View style={styles.row}>
              {product.image ? (
                <Image source={{ uri: imageUrl(product.image) }} style={styles.thumb} resizeMode="cover" />
              ) : (
                <View style={[styles.thumb, styles.thumbPlaceholder]} />
              )}
              <View style={styles.info}>
                <Text style={styles.name} numberOfLines={2}>{productTitle(product)}</Text>
                <Text style={styles.meta} numberOfLines={1}>{product.category}</Text>
                {stockById[Number(item.product.id)] !== undefined && (
                  <Text style={[styles.meta, item.qty > stockById[Number(item.product.id)] && styles.stockWarning]}>
                    {item.qty > stockById[Number(item.product.id)]
                      ? `Only ${stockById[Number(item.product.id)]} available — reduce quantity`
                      : `${stockById[Number(item.product.id)]} available`}
                  </Text>
                )}
                {limit ? (
                  <Text style={[styles.meta, overLimit && styles.stockWarning]}>
                    {overLimit
                      ? `Limit exceeded — only ${limitLeft} more unit(s) allowed (max ${limit.max} ${limit.scope === 'per_order' ? 'per order' : `per ${limit.period === 'lifetime' ? 'customer (lifetime)' : limit.period}`}).`
                      : `Purchase limit: ${limitLeft} of ${limit.max} unit(s) left${limit.scope === 'per_order' ? ' for this order' : ` (${limit.used} already ordered)`}.`}
                  </Text>
                ) : null}
                {item.qty >= MAX_UNITS_PER_PRODUCT && Number.isFinite(MAX_UNITS_PER_PRODUCT) && (
                  <Text style={styles.stockWarning}>
                    Maximum {MAX_UNITS_PER_PRODUCT.toLocaleString()} units per product
                  </Text>
                )}
                <Text style={styles.price}>₱{price.toLocaleString('en-PH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} each</Text>
              </View>
              <View style={styles.rightCol}>
                <View style={styles.stepper}>
                  <TouchableOpacity
                    style={styles.stepBtn}
                    onPress={() => setQty(item.product.id, item.qty - 1)}
                    hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                    accessibilityLabel="Decrease quantity"
                    accessibilityRole="button"
                  >
                    <Text style={styles.stepText}>−</Text>
                  </TouchableOpacity>
                  <QtyInput
                    value={item.qty}
                    onChange={changeQty}
                    label={`Quantity for ${product.name}`}
                    style={styles.qtyInput}
                  />
                  <TouchableOpacity
                    style={[
                      styles.stepBtn,
                      stockById[Number(item.product.id)] !== undefined
                        && item.qty >= stockById[Number(item.product.id)]
                        && styles.stepBtnDisabled,
                      item.qty >= MAX_UNITS_PER_PRODUCT && styles.stepBtnDisabled,
                      limit && item.qty >= limitLeft && styles.stepBtnDisabled,
                    ]}
                    accessibilityHint={
                      item.qty >= MAX_UNITS_PER_PRODUCT
                        ? `Maximum ${MAX_UNITS_PER_PRODUCT.toLocaleString()} units per product`
                        : stockById[Number(item.product.id)] !== undefined
                          && item.qty >= stockById[Number(item.product.id)]
                          ? `Only ${stockById[Number(item.product.id)]} unit(s) are available`
                          : undefined
                    }
                    onPress={() => changeQty(item.qty + 1)}
                    hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                    accessibilityLabel="Increase quantity"
                    accessibilityRole="button"
                  >
                    <Text style={styles.stepText}>+</Text>
                  </TouchableOpacity>
                </View>
                <Text style={styles.lineTotal}>₱{(price * item.qty).toLocaleString('en-PH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</Text>
                <TouchableOpacity onPress={() => removeItem(item.product.id)} hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }} accessibilityLabel={`Remove ${item.product.name} from cart`} accessibilityRole="button">
                  <Text style={styles.remove}>Remove</Text>
                </TouchableOpacity>
              </View>
            </View>
          );
        }}
      />

      <View style={styles.footer}>
        <View style={styles.totalRow}>
          <Text style={styles.totalLabel}>
            {itemCount} item{itemCount === 1 ? '' : 's'} · subtotal
          </Text>
          <Text style={styles.totalValue}>₱{items.reduce((sum, item) => sum + (Number(catalogById[Number(item.product.id)]?.price ?? item.product.price) || 0) * item.qty, 0).toLocaleString('en-PH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</Text>
        </View>
        <TouchableOpacity style={styles.checkoutBtn} onPress={goCheckout} activeOpacity={0.85} accessibilityLabel="Proceed to checkout" accessibilityRole="button">
          <Text style={styles.checkoutText}>Continue to checkout</Text>
        </TouchableOpacity>
        <TouchableOpacity onPress={goBrowse} hitSlop={{ top: 8, bottom: 8 }} accessibilityLabel="Browse more products" accessibilityRole="button">
          <Text style={styles.continue}>+ Add more supplies</Text>
        </TouchableOpacity>
        <TouchableOpacity
          onPress={() => setConfirmClear(true)}
          hitSlop={{ top: 8, bottom: 8 }}
          style={styles.clearWrap}
          accessibilityLabel="Clear all items from cart"
          accessibilityRole="button"
        >
          <Text style={styles.clear}>Clear cart</Text>
        </TouchableOpacity>
      </View>

      {/* Clear-cart confirmation: the whole basket vanishes on one tap, so
          ask first (cross-platform Dialog — Alert.alert is a no-op on web). */}
      <Dialog
        visible={confirmClear}
        title="Clear your cart?"
        body={`This removes all ${count} item${count === 1 ? '' : 's'} from your basket. You can add them again anytime.`}
        confirmLabel="Yes, clear cart"
        confirmDanger
        onConfirm={() => {
          setConfirmClear(false);
          clear();
        }}
        cancelLabel="Keep items"
        onCancel={() => setConfirmClear(false)}
      />
    </View>
    </SafeAreaView>
  );
}

const createStyles = (colors) => StyleSheet.create({
  safeArea: { backgroundColor: colors.brandPrimary, flex: 1 },
  container: { backgroundColor: colors.background, flex: 1 },
  center: { alignItems: 'center', backgroundColor: colors.background, flex: 1, justifyContent: 'center' },
  header: { alignItems: 'center', backgroundColor: colors.brandPrimary, flexDirection: 'row', gap: 10, paddingBottom: 14, paddingHorizontal: 16, paddingTop: 16 },
  headerTitle: { color: '#fff', flex: 1, fontSize: 18, fontWeight: '800' },
  headerCount: { color: '#fff', fontSize: 13, fontWeight: '700' },
  emptyWrap: { alignItems: 'center', flex: 1, justifyContent: 'center', padding: 32 },
  emptyGlyph: { marginBottom: 12 },
  emptyTitle: { color: colors.textPrimary, fontSize: 20, fontWeight: '800' },
  emptySub: { color: colors.textSecondary, fontSize: 14, lineHeight: 20, marginTop: 8, textAlign: 'center' },
  browseBtn: {
    backgroundColor: colors.brandPrimary,
    borderRadius: 12,
    marginTop: 20,
    paddingHorizontal: 32,
    justifyContent: 'center',
    minHeight: 48,
    paddingVertical: 12,
  },
  browseBtnText: { color: '#fff', fontSize: 15, fontWeight: '700' },
  listContent: { padding: 16 },
  row: {
    backgroundColor: colors.surface,
    borderRadius: 12,
    flexDirection: 'row',
    marginBottom: 10,
    padding: 12,
    boxShadow: '0px 1px 3px rgba(0, 0, 0, 0.04)',
  },
  thumb: { backgroundColor: colors.background, borderRadius: 8, height: 64, width: 64 },
  thumbPlaceholder: { backgroundColor: '#e3eeda' },
  info: { flex: 1, marginLeft: 12, marginRight: 8 },
  name: { color: colors.textPrimary, fontSize: 14, fontWeight: '700' },
  meta: { color: colors.textSecondary, fontSize: 12, marginTop: 3 },
  stockWarning: { color: colors.error, fontWeight: '700' },
  price: { color: colors.textSecondary, fontSize: 12, marginTop: 4 },
  rightCol: { alignItems: 'flex-end', justifyContent: 'space-between' },
  stepper: {
    alignItems: 'center',
    backgroundColor: colors.background,
    borderColor: 'rgba(0,0,0,0.1)',
    borderRadius: 8,
    borderWidth: 1,
    flexDirection: 'row',
  },
  stepBtn: { alignItems: 'center', height: 48, justifyContent: 'center', width: 44 },
  stepBtnDisabled: { opacity: 0.35 },
  stepText: { color: colors.brandPrimary, fontSize: 16, fontWeight: '700' },
  qtyHint: { color: colors.textSecondary, fontSize: 12, marginBottom: 4, marginHorizontal: 16, marginTop: 12 },
  qtyInput: { paddingVertical: 0 },
  lineTotal: { color: colors.brandPrimary, fontSize: 14, fontWeight: '800', marginTop: 6 },
  remove: { color: colors.error, fontSize: 12, marginTop: 4 },
  footer: {
    backgroundColor: colors.surface,
    borderTopColor: 'rgba(0,0,0,0.06)',
    borderTopWidth: 1,
    padding: 16,
    paddingBottom: 24,
  },
  totalRow: { alignItems: 'center', flexDirection: 'row', justifyContent: 'space-between', marginBottom: 12 },
  totalLabel: { color: colors.textSecondary, fontSize: 14 },
  totalValue: { color: colors.textPrimary, fontSize: 20, fontWeight: '800' },
  checkoutBtn: { alignItems: 'center', backgroundColor: colors.brandPrimary, borderRadius: 12, justifyContent: 'center', minHeight: 48, paddingHorizontal: 12, paddingVertical: 12 },
  checkoutText: { color: '#fff', fontSize: 16, fontWeight: '800' },
  continue: { color: colors.brandPrimary, fontSize: 13, fontWeight: '600', marginTop: 12, textAlign: 'center' },
  clearWrap: { alignItems: 'center', marginTop: 6 },
  clear: { color: colors.error, fontSize: 12 },
  // Background is required: without it the browser's white page shows
  // through in dark mode and textPrimary (white) becomes unreadable.
  lockWrap: { alignItems: 'center', backgroundColor: colors.background, flex: 1, justifyContent: 'center', padding: 28 },
  lockGlyph: { marginBottom: 12 },
  lockTitle: { color: colors.textPrimary, fontSize: 19, fontWeight: '800', textAlign: 'center' },
  lockBody: {
    color: colors.textSecondary,
    fontSize: 14,
    lineHeight: 20,
    marginBottom: 20,
    marginTop: 8,
    textAlign: 'center',
  },
  lockBtn: { alignItems: 'center', borderRadius: 12, justifyContent: 'center', marginBottom: 10, maxWidth: 320, minHeight: 48, paddingVertical: 12, width: '100%' },
  lockBtnPrimary: { backgroundColor: colors.brandPrimary },
  lockBtnPrimaryText: { color: '#fff', fontSize: 15, fontWeight: '800' },
  lockBtnGhost: { borderColor: colors.brandPrimary, borderWidth: 1.5 },
  lockBtnGhostText: { color: colors.brandPrimary, fontSize: 15, fontWeight: '800' },
});
