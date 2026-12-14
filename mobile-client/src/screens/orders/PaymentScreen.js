import { useEffect, useMemo, useState } from 'react';import {
  Image,
  Linking,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import * as ImagePicker from 'expo-image-picker';
import * as ImageManipulator from 'expo-image-manipulator';
import { listOrderInquiries, updateInquiryPayment, getPaymentDetails } from '../../api';
import { useThemeColors } from '../../theme-context';
import Dialog from '../../Dialog';

// GCash receipt references are reviewed by an admin. Card is a labelled demo
// transaction only; no card data is collected and no charge is made.
export default function PaymentScreen({ route, navigation }) {
  const { colors } = useThemeColors();
  const styles = useMemo(() => createStyles(colors), [colors]);
  const { inquiryId, payment } = route.params || {};
  const liveGateway = payment && payment.payment_provider === 'paymongo';
  const qrphGateway = liveGateway && payment.payment_method === 'qrph';
  // GCash and bank transfer are manual in BOTH modes: the store publishes its
  // own account details, the customer transfers and submits the reference, and
  // staff verify it. Only the extra demo fields (amount / date / receipt image)
  // are demo-only; the reference path is the real production path.
  const manualReceipt = Boolean(payment) && ['gcash', 'bank_transfer'].includes(payment.payment_method);
  const sylverDemo = process.env.EXPO_PUBLIC_SYLVER_POLICY_DEMO === 'true';
  const [busy, setBusy] = useState(false);
  const [paymentResult, setPaymentResult] = useState(null);
  const [customerReference, setCustomerReference] = useState('');
  const [paymentAmount, setPaymentAmount] = useState(String(payment?.amount_due || ''));
  const [paymentDate, setPaymentDate] = useState(new Date().toISOString().slice(0, 10));
  const [proofData, setProofData] = useState('');
  const [referenceTouched, setReferenceTouched] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');
  const [showError, setShowError] = useState(false);
  const [qrStatusMessage, setQrStatusMessage] = useState('');
  const [storeDetails, setStoreDetails] = useState(null);
  const [storeDetailsError, setStoreDetailsError] = useState('');

  useEffect(() => {
    if (!manualReceipt) return undefined;
    let active = true;
    getPaymentDetails({})
      .then((data) => { if (active) setStoreDetails(data || null); })
      .catch(() => { if (active) setStoreDetailsError('Could not load the store payment details. Ask the store where to send your payment.'); });
    return () => { active = false; };
  }, [manualReceipt]);

  const goToOrders = () => navigation.navigate('InquiryHistory');

  if (!payment) {
    return (
      <View style={styles.center}>
        <Text style={styles.title}>No payment step</Text>
        <Text style={styles.subtitle}>This order does not require an online payment.</Text>
      </View>
    );
  }

  const openLink = () => {
    if (payment.payment_url) {
      Linking.openURL(payment.payment_url).catch(() => {
        setErrorMsg('Could not open the payment link. Check your connection and try again.');
        setShowError(true);
      });
    }
  };

  const submitPayment = async() => {
    const isManualSylverPayment = sylverDemo && manualReceipt;
    if (manualReceipt && !/^[A-Za-z0-9\- ]{5,100}$/.test(customerReference.trim())) {
      setReferenceTouched(true);
      return;
    }
    if (
      isManualSylverPayment
      && (
        !Number.isFinite(Number(paymentAmount))
        || Number(paymentAmount) <= 0
        || !/^\d{4}-\d{2}-\d{2}$/.test(paymentDate)
        || !proofData
      )
    ) {
      setErrorMsg('Enter the amount and payment date, then attach a receipt image.');
      setShowError(true);
      return;
    }
    setBusy(true);
    try {
      const response = await updateInquiryPayment(
        { id: inquiryId },
        payment.payment_method === 'card'
          ? { demo_card_confirmed: true }
          : isManualSylverPayment
            ? {
              customer_reference: customerReference.trim(),
              amount: Number(paymentAmount),
              payment_date: paymentDate,
              proof_data: proofData,
            }
            : { customer_reference: customerReference.trim() },
      );
      setPaymentResult(response.payment_status);
    } catch (err) {
      setErrorMsg(err.message || 'Could not confirm payment. Please try again.');
      setShowError(true);
    } finally {
      setBusy(false);
    }
  };

  const checkQrPaymentStatus = async() => {
    setBusy(true);
    try {
      const response = await listOrderInquiries();
      const rows = Array.isArray(response) ? response : (response && Array.isArray(response.data) ? response.data : []);
      const order = rows.find((row) => Number(row.id) === Number(inquiryId));
      if (!order) throw new Error('Could not find this order in your account.');
      if (order.payment_status === 'paid') {
        setPaymentResult('paid');
        return;
      }
      setQrStatusMessage('No payment confirmation yet. Keep this order screen open or check again after paying. The order changes to paid only after PayMongo confirms it.');
    } catch (err) {
      setErrorMsg(err.message || 'Could not check payment status. Try again in a moment.');
      setShowError(true);
    } finally {
      setBusy(false);
    }
  };

  const chooseReceipt = async() => {
    try {
      const result = await ImagePicker.launchImageLibraryAsync({
        mediaTypes: ['images'],
        allowsEditing: true,
        quality: 0.8,
      });
      if (result.canceled || !result.assets?.[0]?.uri) return;
      const compressed = await ImageManipulator.manipulateAsync(
        result.assets[0].uri,
        [{ resize: { width: 1200 } }],
        { compress: 0.62, format: ImageManipulator.SaveFormat.JPEG, base64: true },
      );
      if (!compressed.base64 || compressed.base64.length > 870000) {
        setErrorMsg('Choose a smaller receipt image (maximum 650 KB after compression).');
        setShowError(true);
        return;
      }
      setProofData(`data:image/jpeg;base64,${compressed.base64}`);
    } catch {
      setErrorMsg('Could not read that receipt image. Try another image.');
      setShowError(true);
    }
  };

  if (paymentResult) {
    return (
      <View style={styles.center}>
        <Text style={styles.bigGlyph}>{paymentResult === 'paid' ? 'Paid' : 'Pending'}</Text>
        <Text style={styles.title}>{qrphGateway ? 'QR Ph payment confirmed' : paymentResult === 'paid' ? 'Demo transaction complete' : 'Payment sent for review'}</Text>
        <Text style={styles.subtitle}>
          {qrphGateway
            ? 'PayMongo confirmed your QR Ph payment. Your order status is now updated.'
            : paymentResult === 'paid'
              ? 'This was a simulated card transaction. No card was charged. The store will review your order.'
              : 'The store will check the payment reference you submitted. The order stays unpaid until the store confirms it.'}
        </Text>
        {/* Clear next step instead of a dead-end confirmation: the paid state
            must lead somewhere (Alert.alert would be invisible on web). */}
        <TouchableOpacity
          style={[styles.btn, styles.btnPrimary, { minWidth: 220, marginTop: 20 }]}
          onPress={goToOrders}
          activeOpacity={0.85}
        >
          <Text style={styles.btnPrimaryText}>View my orders</Text>
        </TouchableOpacity>
      </View>
    );
  }

  return (
    <View style={styles.container}>
      <Text style={styles.title}>{qrphGateway ? 'Pay with QR Ph' : payment.payment_method === 'card' ? 'Demo card transaction' : payment.payment_method === 'bank_transfer' ? 'Pay by bank transfer' : payment.payment_method === 'gcash' ? 'Pay via GCash' : 'Order payment'}</Text>
      <Text style={styles.subtitle}>
        {qrphGateway
          ? 'Continue to PayMongo’s secure checkout to show a single-use QR Ph for this order. Use GCash or another participating bank or e-wallet, following the checkout instructions. PayMongo confirms payment automatically.'
          : payment.payment_method === 'card'
            ? 'This demo creates a transaction record only. Do not enter card details; no real card is charged.'
            : liveGateway
              ? 'Pay using the secure checkout link or QR, then enter the receipt reference from your GCash confirmation. The store verifies it.'
              : 'Transfer the amount to the store account shown below, then enter the reference number from your app or deposit slip. Staff check it before your order moves on.'}
      </Text>

      {payment.payment_method === 'card' ? (
        <View style={styles.demoCard}>
          <Text style={styles.demoCardTitle}>No card details required</Text>
          <Text style={styles.demoCardBody}>The button below completes a clearly labelled demo transaction.</Text>
        </View>
      ) : qrphGateway ? (
        <View style={styles.demoCard}>
          <Text style={styles.demoCardGlyph}>▦</Text>
          <Text style={styles.demoCardTitle}>Single-use QR Ph</Text>
          <Text style={styles.demoCardBody}>
            The checkout displays the exact order amount. Do not pay from a separate or static QR code.
          </Text>
        </View>
      ) : liveGateway ? (
        <View style={styles.qrCard}>
          {payment.payment_qr ? (
            <Image source={{ uri: payment.payment_qr }} style={styles.qr} resizeMode="contain" />
          ) : null}
        </View>
      ) : manualReceipt ? (
        <View style={styles.payToCard}>
          <Text style={styles.payToTitle}>Send your payment to</Text>
          {payment.payment_method === 'gcash' ? (
            storeDetails && storeDetails.gcash && storeDetails.gcash.configured ? (
              <>
                <Text style={styles.payToLine}>GCash number: {storeDetails.gcash.number}</Text>
                <Text style={styles.payToLine}>Account name: {storeDetails.gcash.account_name}</Text>
                <StoreQr
                  image={storeDetails.gcash.qr_image}
                  label="Store GCash QR code"
                  caption="Scan this code in your GCash app, or send to the number above."
                  styles={styles}
                />
              </>
            ) : (
              <Text style={styles.payToBody}>
                {storeDetailsError || 'The store has not published its GCash number yet. Contact the store before sending money.'}
              </Text>
            )
          ) : (
            storeDetails && storeDetails.bank && storeDetails.bank.configured ? (
              <>
                <Text style={styles.payToLine}>Bank: {storeDetails.bank.bank_name}</Text>
                <Text style={styles.payToLine}>Account name: {storeDetails.bank.account_name}</Text>
                <Text style={styles.payToLine}>Account number: {storeDetails.bank.account_number}</Text>
                <StoreQr
                  image={storeDetails.bank.qr_image}
                  label="Store bank QR code"
                  caption="Scan this code in your bank app, or send to the account above."
                  styles={styles}
                />
              </>
            ) : (
              <Text style={styles.payToBody}>
                {storeDetailsError || 'The store has not published its bank account yet. Contact the store before sending money.'}
              </Text>
            )
          )}
          {storeDetails && storeDetails.notes ? <Text style={styles.payToBody}>{storeDetails.notes}</Text> : null}
          <Text style={styles.payToBody}>
            Send the exact amount of this order. Then enter the reference number below and submit it.
          </Text>
        </View>
      ) : (
        <View style={styles.demoCard}>
          <Text style={styles.demoCardGlyph}>₱</Text>
          <Text style={styles.demoCardTitle}>Payment on collection</Text>
          <Text style={styles.demoCardBody}>
            No online payment is needed for this order. Settle it with the store when you collect or receive it.
          </Text>
        </View>
      )}

      <View style={styles.refCard}>
        {qrphGateway ? (
          <>
            <Text style={styles.refLabel}>Amount due</Text>
            <Text style={styles.refCode}>₱{Number(payment.amount_due || 0).toFixed(2)}</Text>
          </>
        ) : null}
        <Text style={styles.refLabel}>Order payment reference</Text>
        <Text style={styles.refCode}>{payment.payment_reference || '—'}</Text>
        <Text style={styles.refHint}>
          {payment.payment_method === 'card'
            ? 'Demo transaction ID'
            : manualReceipt
              ? 'Quote this reference in the transfer note if your bank or wallet asks for one.'
              : 'Use this reference if requested by the payment provider.'}
        </Text>
      </View>

      {!qrphGateway && manualReceipt ? (
        <TextInput
          style={styles.referenceInput}
          value={customerReference}
          onChangeText={setCustomerReference}
          onBlur={() => setReferenceTouched(true)}
          placeholder={payment.payment_method === 'gcash' ? 'GCash receipt reference number' : 'Bank transfer reference number'}
          autoCapitalize="characters"
          maxLength={100}
          accessibilityLabel="Payment receipt reference number"
        />
      ) : null}
      {!qrphGateway && manualReceipt && referenceTouched && !/^[A-Za-z0-9\- ]{5,100}$/.test(customerReference.trim()) ? (
        <Text style={styles.referenceError}>
          Enter the reference shown by your bank or wallet (5–100 letters,
          numbers, spaces, or dashes).
        </Text>
      ) : null}

      {sylverDemo && manualReceipt ? (
        <>
          <TextInput style={styles.referenceInput} value={paymentAmount} onChangeText={setPaymentAmount} keyboardType="decimal-pad" placeholder="Amount paid (PHP)" accessibilityLabel="Payment amount in PHP" />
          <TextInput style={styles.referenceInput} value={paymentDate} onChangeText={setPaymentDate} placeholder="Payment date (YYYY-MM-DD)" accessibilityLabel="Payment date" />
          <TouchableOpacity style={[styles.btn, styles.btnLink]} onPress={chooseReceipt}>
            <Text style={styles.btnLinkText}>{proofData ? 'Receipt image attached' : 'Attach payment receipt image'}</Text>
          </TouchableOpacity>
          {proofData ? <Image source={{ uri: proofData }} style={{ width: 140, height: 140, alignSelf: 'center', marginBottom: 12, borderRadius: 8 }} resizeMode="contain" /> : null}
          <Text style={styles.hint}>
            Demo only: do not transfer real money. Staff manually review the
            reference, amount, date and receipt.
          </Text>
        </>
      ) : null}

      {qrphGateway && payment.payment_url ? (
        <TouchableOpacity style={[styles.btn, styles.btnPrimary]} onPress={openLink}>
          <Text style={styles.btnPrimaryText}>Open secure QR Ph checkout ↗</Text>
        </TouchableOpacity>
      ) : null}
      {!qrphGateway && payment.payment_method === 'gcash' && payment.payment_url ? (
        <TouchableOpacity style={[styles.btn, styles.btnLink]} onPress={openLink}>
          <Text style={styles.btnLinkText}>Open payment link ↗</Text>
        </TouchableOpacity>
      ) : null}

      {qrphGateway ? (
        <>
          <TouchableOpacity style={[styles.btn, styles.btnLink]} onPress={checkQrPaymentStatus} disabled={busy}>
            <Text style={styles.btnLinkText}>{busy ? 'Checking…' : 'Check payment status'}</Text>
          </TouchableOpacity>
          {qrStatusMessage ? <Text style={styles.hint}>{qrStatusMessage}</Text> : null}
          <Text style={styles.hint}>
            You can return here after paying. A bank or wallet receipt screenshot is not needed.
          </Text>
        </>
      ) : <TouchableOpacity
        style={[styles.btn, styles.btnPrimary, manualReceipt && !/^[A-Za-z0-9\- ]{5,100}$/.test(customerReference.trim()) && styles.btnDisabled]}
        onPress={submitPayment}
        disabled={busy || (manualReceipt && (!/^[A-Za-z0-9\- ]{5,100}$/.test(customerReference.trim()) || (sylverDemo && !proofData)))}
      >
        <Text style={styles.btnPrimaryText}>
          {busy ? 'Submitting...' : payment.payment_method === 'card' ? 'Complete demo transaction' : sylverDemo ? 'Submit payment for review' : 'Submit receipt reference'}
        </Text>
      </TouchableOpacity>}
      {manualReceipt ? <Text style={styles.hint}>The order stays unpaid until the store verifies your payment.</Text> : null}

      {/* Payment error dialog (cross-platform) */}
      <Dialog
        visible={showError}
        title="Payment issue"
        body={errorMsg}
        confirmLabel="Got it"
        onConfirm={() => setShowError(false)}
        onCancel={() => setShowError(false)}
      />
    </View>
  );
}

// The store's own QR code, when the owner published one, plus the line that
// tells the customer what to do with it. Nothing is shown when it is empty, so
// a store without a QR keeps the plain account details.
function StoreQr({ image, label, caption, styles }) {
  if (!image) return null;
  return (
    <>
      <Image source={{ uri: image }} style={styles.storeQr} resizeMode="contain" accessibilityLabel={label} />
      <Text style={styles.payToBody}>{caption}</Text>
    </>
  );
}

const createStyles = (colors) => StyleSheet.create({
  bigGlyph: { color: colors.success, fontSize: 44, fontWeight: '700', marginBottom: 10 },
  btn: { alignItems: 'center', borderRadius: 12, marginBottom: 10, paddingVertical: 14 },
  btnLink: { borderColor: colors.info, borderWidth: 1.5 },
  btnLinkText: { color: colors.info, fontSize: 15, fontWeight: '700' },
  btnPrimary: { backgroundColor: colors.brandPrimary },
  btnDisabled: { opacity: 0.45 },
  btnPrimaryText: { color: '#fff', fontSize: 16, fontWeight: '700' },
  center: { alignItems: 'center', backgroundColor: colors.background, flex: 1, justifyContent: 'center', padding: 24 },
  container: { backgroundColor: colors.background, flex: 1, padding: 20 },
  demoCard: { alignItems: 'center', backgroundColor: colors.surface, borderColor: colors.border, borderRadius: 16, borderWidth: 1, marginBottom: 16, padding: 24 },
  demoCardGlyph: { fontSize: 36, marginBottom: 8 },
  demoCardTitle: { color: colors.textPrimary, fontSize: 16, fontWeight: '800' },
  demoCardBody: { color: colors.textSecondary, fontSize: 13, lineHeight: 18, marginTop: 6, textAlign: 'center' },
  hint: { color: colors.textSecondary, fontSize: 12, marginTop: 4, textAlign: 'center' },
  qr: { borderRadius: 8, height: 220, width: 220 },
  referenceInput: {
    backgroundColor: colors.surface,
    borderColor: colors.border,
    borderRadius: 10,
    borderWidth: 1,
    color: colors.textPrimary,
    marginBottom: 12,
    padding: 14,
  },
  payToCard: { backgroundColor: colors.surface, borderColor: colors.border, borderRadius: 16, borderWidth: 1, marginBottom: 16, padding: 18 },
  payToTitle: { color: colors.textPrimary, fontSize: 16, fontWeight: '800', marginBottom: 8, textAlign: 'center' },
  payToLine: { color: colors.textPrimary, fontSize: 15, fontWeight: '700', lineHeight: 22, textAlign: 'center' },
  payToBody: { color: colors.textSecondary, fontSize: 12, lineHeight: 18, marginTop: 8, textAlign: 'center' },
  storeQr: { alignSelf: 'center', backgroundColor: '#fff', borderRadius: 8, height: 200, marginTop: 12, width: 200 },
  qrCard: {
    alignSelf: 'center',
    backgroundColor: '#fff',
    borderColor: 'rgba(0,0,0,0.06)',
    borderRadius: 16,
    borderWidth: 1,
    marginBottom: 16,
    padding: 16,
  },
  refCard: { alignItems: 'center', backgroundColor: colors.surface, borderRadius: 12, marginBottom: 16, padding: 14 },
  refCode: { color: colors.textPrimary, fontSize: 20, fontWeight: '800', letterSpacing: 1, marginVertical: 4 },
  refHint: { color: colors.textSecondary, fontSize: 12 },
  refLabel: { color: colors.textSecondary, fontSize: 12 },
  referenceError: { color: colors.error, fontSize: 12, lineHeight: 17, marginBottom: 10, marginTop: -6 },
  subtitle: { color: colors.textSecondary, fontSize: 14, lineHeight: 20, marginBottom: 20, textAlign: 'center' },
  title: { color: colors.textPrimary, fontSize: 22, fontWeight: '700', marginBottom: 6, textAlign: 'center' },
});
