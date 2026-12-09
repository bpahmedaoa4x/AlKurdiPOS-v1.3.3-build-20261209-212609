import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  CartLine,
  CustomerLedgerDetail,
  CustomerRecord,
  DebtPaymentReceiptData,
  HeldCartRecord,
  LanStatus,
  PharmacistAccount,
  PharmacySettings,
  ProductWithStock,
  SaleRecord,
  SellUnitTier,
} from '../../shared/types';
import { normalizeAndPromoteCartLines, normalizeArabic, sortCashierProducts, validateSplitPayment } from '../../shared/domain';
import { AR, formatSdg } from '../i18n/dict';
import { sound } from '../utils/sound';
import { useBarcodeScanner } from '../utils/useBarcodeScanner';

const CASHIER_IDLE_TIMEOUT_MS = 10 * 60 * 1000;

interface Props {
  pharmacist: PharmacistAccount;
  settings: PharmacySettings;
  lanStatus: LanStatus | null;
  onExit: () => void;
  onPrintSale: (sale: SaleRecord) => void;
  onPrintDebtReceipt: (receipt: DebtPaymentReceiptData) => void;
  onPrintStatement: (statement: CustomerLedgerDetail) => void;
}

export const SalesScreen: React.FC<Props> = ({
  pharmacist,
  settings,
  lanStatus,
  onExit,
  onPrintSale,
  onPrintDebtReceipt,
  onPrintStatement,
}) => {
  const [activeTab, setActiveTab] = useState<'POS' | 'DEBTS' | 'HELD'>('POS');
  const [products, setProducts] = useState<ProductWithStock[]>([]);
  const [search, setSearch] = useState('');
  const [cart, setCart] = useState<CartLine[]>([]);
  const [invoiceDiscountSdg, setInvoiceDiscountSdg] = useState(0);
  const [invoiceFinalOverrideSdg, setInvoiceFinalOverrideSdg] = useState<number | null>(null);
  const [notes, setNotes] = useState('');
  const [toast, setToast] = useState('');
  const [altProduct, setAltProduct] = useState<ProductWithStock | null>(null);
  const [pendingPriceRequest, setPendingPriceRequest] = useState<{ product: ProductWithStock; tier: SellUnitTier } | null>(null);
  const [temporarySalePrice, setTemporarySalePrice] = useState('');

  // Split Payment Modal State
  const [showPayModal, setShowPayModal] = useState(false);
  const [cashSdg, setCashSdg] = useState(0);
  const [bankakSdg, setBankakSdg] = useState(0);
  const [creditSdg, setCreditSdg] = useState(0);
  const [bankakRef, setBankakRef] = useState('');
  const [selectedCustomerId, setSelectedCustomerId] = useState<number | undefined>(undefined);
  const [adminOverridePassword, setAdminOverridePassword] = useState('');
  const [newCustName, setNewCustName] = useState('');
  const [newCustPhone, setNewCustPhone] = useState('');

  // Customers & Centralized Debt Ledger State
  const [customers, setCustomers] = useState<CustomerRecord[]>([]);
  const [custSearch, setCustSearch] = useState('');
  const [ledgerDetail, setLedgerDetail] = useState<CustomerLedgerDetail | null>(null);
  const [debtCashSdg, setDebtCashSdg] = useState(0);
  const [debtBankakSdg, setDebtBankakSdg] = useState(0);
  const [debtBankakRef, setDebtBankakRef] = useState('');
  const [debtSaleId, setDebtSaleId] = useState<number | undefined>(undefined);

  // Held Carts
  const [heldCarts, setHeldCarts] = useState<HeldCartRecord[]>([]);
  const [holdLabel, setHoldLabel] = useState('');

  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const onExitRef = useRef(onExit);
  onExitRef.current = onExit;
  const checkoutInFlightRef = useRef(false);
  const checkoutKeyRef = useRef<string | null>(null);
  const checkoutFingerprintRef = useRef<string | null>(null);
  const debtPaymentInFlightRef = useRef(false);
  const debtPaymentKeyRef = useRef<string | null>(null);
  const [isCheckoutSubmitting, setIsCheckoutSubmitting] = useState(false);
  const [isDebtSubmitting, setIsDebtSubmitting] = useState(false);
  const notify = (msg: string) => {
    setToast(msg);
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    toastTimerRef.current = setTimeout(() => {
      toastTimerRef.current = null;
      setToast('');
    }, 3400);
  };

  useEffect(() => () => {
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
  }, []);

  // Cashier sessions return to the login screen after 10 minutes without
  // keyboard, mouse, touch, scroll or barcode-scanner activity.
  useEffect(() => {
    let idleTimer: ReturnType<typeof setTimeout> | null = null;
    const activityEvents: Array<keyof WindowEventMap> = [
      'pointerdown', 'pointermove', 'keydown', 'input', 'touchstart', 'wheel',
    ];
    const resetIdleTimer = () => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        void onExitRef.current();
      }, CASHIER_IDLE_TIMEOUT_MS);
    };
    for (const eventName of activityEvents) {
      window.addEventListener(eventName, resetIdleTimer, { passive: true });
    }
    resetIdleTimer();
    return () => {
      if (idleTimer) clearTimeout(idleTimer);
      for (const eventName of activityEvents) {
        window.removeEventListener(eventName, resetIdleTimer);
      }
    };
  }, []);

  const refreshData = useCallback(async () => {
    const [prods, custs, held] = await Promise.all([
      window.alkurdiApi.invoke<ProductWithStock[]>('products:listForSale', ''),
      window.alkurdiApi.invoke<CustomerRecord[]>('customers:list', ''),
      window.alkurdiApi.invoke<HeldCartRecord[]>('held:list', pharmacist.id),
    ]);
    setProducts(prods || []);
    setCustomers(custs || []);
    setHeldCarts(held || []);
  }, [pharmacist.id]);

  useEffect(() => {
    refreshData();
  }, [refreshData]);

  const productMap = useMemo(() => new Map(products.map((p) => [p.id, p])), [products]);

  const addProductToCart = useCallback(
    (product: ProductWithStock, tier: SellUnitTier = 'BOX', temporaryPrice?: number) => {
      if (product.availableBase <= 0) {
        sound.playError();
        notify(`⚠️ الصنف (${product.nameAr}) نفد من المخزون الصالح للبيع`);
        return;
      }
      const idx = cart.findIndex((l) => l.productId === product.id && l.unitTier === tier);
      const catalogPrice = tier === 'BOX' ? product.priceBoxSdg : product.priceStripSdg;
      const unitPrice = temporaryPrice !== undefined ? temporaryPrice : (idx >= 0 ? cart[idx].unitPriceSdg : catalogPrice);
      if (!Number.isFinite(unitPrice) || unitPrice <= 0) {
        setPendingPriceRequest({ product, tier });
        setTemporarySalePrice('');
        sound.playError();
        return;
      }
      try {
        const next: CartLine[] = idx >= 0
          ? cart.map((l, i) => (i === idx ? { ...l, quantity: l.quantity + 1 } : l))
          : [...cart, {
              productId: product.id,
              nameAr: product.nameAr,
              unitTier: tier,
              quantity: 1,
              unitPriceSdg: Math.round(unitPrice),
              discountSdg: 0,
              stripsPerBox: product.stripsPerBox,
              allowStripSale: product.allowStripSale,
              priceBoxSdg: product.priceBoxSdg,
              priceStripSdg: product.priceStripSdg,
              availableBase: product.availableBase,
            }];
        const normalized = normalizeAndPromoteCartLines(next);
        const requestedStrips = normalized
          .filter((line) => line.productId === product.id)
          .reduce((sum, line) => sum + line.quantity * (line.unitTier === 'BOX' ? line.stripsPerBox : 1), 0);
        if (requestedStrips > product.availableBase) throw new Error(`الكمية المطلوبة من (${product.nameAr}) أكبر من الرصيد المتاح.`);
        sound.playClick();
        setCart(normalized);
        setPendingPriceRequest(null);
        setTemporarySalePrice('');
      } catch (err: any) {
        sound.playError();
        notify(err?.message || 'تعذر إضافة الصنف إلى السلة.');
      }
    },
    [cart]
  );

  const acceptTemporarySalePrice = (event: React.FormEvent) => {
    event.preventDefault();
    if (!pendingPriceRequest) return;
    const entered = Number(temporarySalePrice);
    if (!Number.isSafeInteger(entered) || entered <= 0) {
      notify('أدخل سعراً صحيحاً أكبر من صفر.');
      return;
    }
    // This override is copied to the cart line only; it never writes to the product catalog.
    addProductToCart(pendingPriceRequest.product, pendingPriceRequest.tier, entered);
  };

  useBarcodeScanner(
    useCallback(
      (barcode: string) => {
        const match = products.find((p) => p.barcode.toLowerCase() === barcode.trim().toLowerCase());
        if (match) {
          sound.playBarcodeBeep();
          addProductToCart(match, 'BOX');
          notify(`✅ تم مسح الباركود: ${match.nameAr}`);
        } else {
          sound.playError();
          notify(`❌ لم يتم العثور على باركود: ${barcode}`);
        }
      },
      [products, addProductToCart]
    ),
    activeTab === 'POS' && !showPayModal
  );

  const cartGrossTotalSdg = useMemo(
    () => cart.reduce((s, l) => s + Math.round(l.unitPriceSdg * l.quantity), 0),
    [cart]
  );
  const lineDiscountsSdg = useMemo(() => cart.reduce((s, l) => s + Math.round(l.discountSdg || 0), 0), [cart]);
  const calculatedFinalTotalSdg = Math.max(0, cartGrossTotalSdg - lineDiscountsSdg - Math.round(invoiceDiscountSdg || 0));
  const finalTotalSdg = invoiceFinalOverrideSdg === null ? calculatedFinalTotalSdg : invoiceFinalOverrideSdg;
  const invoiceAdjustmentSdg = finalTotalSdg - calculatedFinalTotalSdg;
  // Invoice-level increases are included in gross revenue; decreases are recorded as additional discounts.
  const grossTotalSdg = cartGrossTotalSdg + Math.max(0, invoiceAdjustmentSdg);
  const totalDiscountSdg = lineDiscountsSdg + Math.round(invoiceDiscountSdg || 0) + Math.max(0, -invoiceAdjustmentSdg);
  // Manual line/invoice price adjustments are intentionally allowed for pharmacists.
  // The configurable cashier limit applies only to explicit discount fields.
  const discountReferenceGrossSdg = cart.reduce((sum, line) => {
    const catalogPrice = line.unitTier === 'BOX' ? line.priceBoxSdg : line.priceStripSdg;
    return sum + Math.max(line.unitPriceSdg, catalogPrice) * line.quantity;
  }, 0) + Math.max(0, invoiceAdjustmentSdg);
  const explicitDiscountForLimitSdg = lineDiscountsSdg + Math.round(invoiceDiscountSdg || 0);
  const discountPercent = discountReferenceGrossSdg > 0 ? (explicitDiscountForLimitSdg / discountReferenceGrossSdg) * 100 : 0;
  const needsAdminOverride = discountPercent > settings.maxCashierDiscountPercent;

  const openPaymentModal = useCallback(() => {
    if (cart.length === 0) return;
    sound.playClick();
    setCashSdg(finalTotalSdg);
    setBankakSdg(0);
    setCreditSdg(0);
    setBankakRef('');
    setAdminOverridePassword('');
    setShowPayModal(true);
  }, [cart.length, finalTotalSdg]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'F12' && activeTab === 'POS' && !showPayModal && cart.length > 0) {
        e.preventDefault();
        openPaymentModal();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [activeTab, showPayModal, cart.length, openPaymentModal]);

  const handleQuickCreateCustomer = async () => {
    if (!newCustName.trim()) return;
    try {
      const updated = await window.alkurdiApi.invoke<CustomerRecord[]>('customers:save', {
        name: newCustName.trim(),
        phone: newCustPhone.trim(),
      });
      setCustomers(updated);
      const created = updated.find((c) => c.name === newCustName.trim());
      if (created) setSelectedCustomerId(created.id);
      setNewCustName('');
      setNewCustPhone('');
      sound.playSuccess();
    } catch (err: any) {
      sound.playError();
      notify(err?.message || 'تعذر إضافة العميل');
    }
  };

  const handleConfirmCheckout = async (e: React.FormEvent) => {
    e.preventDefault();
    if (checkoutInFlightRef.current) return;
    const check = validateSplitPayment(
      finalTotalSdg,
      { cashSdg, bankakSdg, creditSdg, bankakRef },
      Boolean(selectedCustomerId)
    );
    if (!check.valid) {
      sound.playError();
      return notify(check.errorAr || 'خطأ في مبالغ الدفع');
    }
    if (bankakSdg > 0 && bankakRef.trim().length < 2) {
      sound.playError();
      return notify('يرجى إدخال رقم مرجع إشعار بنكك (رقمين على الأقل)');
    }

    // Acquire the in-flight lock only after local validation. Otherwise an
    // invalid payment can leave the cashier permanently locked until reload.
    checkoutInFlightRef.current = true;
    setIsCheckoutSubmitting(true);
    const checkoutFingerprint = JSON.stringify({
      pharmacistId: pharmacist.id,
      cart: cart.map((line) => ({
        productId: line.productId, unitTier: line.unitTier, quantity: line.quantity,
        unitPriceSdg: line.unitPriceSdg, discountSdg: line.discountSdg,
      })),
      selectedCustomerId: selectedCustomerId ?? null,
      invoiceDiscountSdg,
      invoiceFinalOverrideSdg,
      payment: { cashSdg, bankakSdg, creditSdg, bankakRef: bankakRef.trim() },
      notes,
    });
    if (!checkoutKeyRef.current || checkoutFingerprintRef.current !== checkoutFingerprint) {
      checkoutFingerprintRef.current = checkoutFingerprint;
      checkoutKeyRef.current = `SALE-${pharmacist.id}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    }
    try {
      const sale = await window.alkurdiApi.invoke<SaleRecord>('sales:checkout', {
        idempotencyKey: checkoutKeyRef.current,
        pharmacistId: pharmacist.id,
        cashierName: pharmacist.name,
        deviceName: lanStatus?.deviceName || settings.lanDeviceName,
        customerId: selectedCustomerId,
        lines: cart,
        invoiceDiscountSdg,
        invoiceFinalOverrideSdg: invoiceFinalOverrideSdg === null ? undefined : invoiceFinalOverrideSdg,
        payment: { cashSdg, bankakSdg, creditSdg, bankakRef },
        adminOverridePassword: adminOverridePassword || undefined,
        notes,
      });
      sound.playSuccess();
      setShowPayModal(false);
      setCart([]);
      checkoutKeyRef.current = null;
      checkoutFingerprintRef.current = null;
      setInvoiceDiscountSdg(0);
      setInvoiceFinalOverrideSdg(null);
      setNotes('');
      await refreshData();
      notify(`✅ تم حفظ الفاتورة ${sale.invoiceNumber} بنجاح`);
      onPrintSale(sale);
    } catch (err: any) {
      sound.playError();
      notify(err?.message || 'فشل إتمام عملية البيع');
    } finally {
      checkoutInFlightRef.current = false;
      setIsCheckoutSubmitting(false);
    }
  };

  const handleHoldCart = async () => {
    if (cart.length === 0) return;
    const list = await window.alkurdiApi.invoke<HeldCartRecord[]>('held:save', {
      pharmacistId: pharmacist.id,
      cashierName: pharmacist.name,
      customerLabel: holdLabel.trim() || `فاتورة معلقة (${new Date().toLocaleTimeString('ar-SD')})`,
      lines: cart,
      invoiceDiscountSdg,
      invoiceFinalOverrideSdg,
    });
    setHeldCarts(list.filter((h) => h.pharmacistId === pharmacist.id));
    setCart([]);
    checkoutKeyRef.current = null;
    checkoutFingerprintRef.current = null;
    setInvoiceDiscountSdg(0);
    setInvoiceFinalOverrideSdg(null);
    setHoldLabel('');
    sound.playSuccess();
    notify('⏸️ تم تعليق الفاتورة باسمك بنجاح');
  };

  const openCustomerLedger = async (customerId: number) => {
    const detail = await window.alkurdiApi.invoke<CustomerLedgerDetail>('customers:ledger', customerId);
    setLedgerDetail(detail);
    setDebtCashSdg(detail.customer.balanceSdg);
    setDebtBankakSdg(0);
    setDebtBankakRef('');
    setDebtSaleId(undefined);
  };

  const handlePayDebt = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!ledgerDetail || debtPaymentInFlightRef.current) return;
    debtPaymentInFlightRef.current = true;
    setIsDebtSubmitting(true);
    if (!debtPaymentKeyRef.current) debtPaymentKeyRef.current = `DEBT-${pharmacist.id}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    try {
      const receipt = await window.alkurdiApi.invoke<DebtPaymentReceiptData>('debts:pay', {
        idempotencyKey: debtPaymentKeyRef.current,
        customerId: ledgerDetail.customer.id,
        saleId: debtSaleId,
        pharmacistId: pharmacist.id,
        cashierName: pharmacist.name,
        deviceName: lanStatus?.deviceName || settings.lanDeviceName,
        cashSdg: debtCashSdg,
        bankakSdg: debtBankakSdg,
        bankakRef: debtBankakRef,
      });
      sound.playSuccess();
      await refreshData();
      debtPaymentKeyRef.current = null;
      await openCustomerLedger(ledgerDetail.customer.id);
      notify(`✅ تم تسجيل السداد وإصدار الإيصال ${receipt.receiptNumber}`);
      onPrintDebtReceipt(receipt);
    } catch (err: any) {
      sound.playError();
      notify(err?.message || 'فشل تسجيل سداد المديونية');
    } finally {
      debtPaymentInFlightRef.current = false;
      setIsDebtSubmitting(false);
    }
  };

  const filteredProducts = useMemo(() => {
    // One unified cashier list: visible products first, hidden products last.
    // Hidden products remain fully searchable and sellable; this is display priority only.
    const ordered = sortCashierProducts(products);
    const raw = search.trim();
    if (!raw) return ordered;
    const qNorm = normalizeArabic(raw);
    const qLow = raw.toLowerCase();
    return ordered.filter(
      (p) =>
        (p.nameNormalized || normalizeArabic(p.nameAr)).includes(qNorm) ||
        (p.genericNormalized || normalizeArabic(p.genericName)).includes(qNorm) ||
        p.barcode.toLowerCase().includes(qLow) ||
        normalizeArabic(p.category).includes(qNorm)
    );
  }, [products, search]);

  const filteredCustomers = useMemo(() => {
    const raw = custSearch.trim();
    if (!raw) return customers;
    const qNorm = normalizeArabic(raw);
    const qLow = raw.toLowerCase();
    return customers.filter(
      (c) =>
        (c.nameNormalized || normalizeArabic(c.name)).includes(qNorm) ||
        c.phone.includes(raw) ||
        c.code.toLowerCase().includes(qLow)
    );
  }, [customers, custSearch]);

  const lowStockCount = useMemo(() => products.filter((p) => p.availableBase <= p.reorderLevelBase).length, [products]);
  const expiredCount = useMemo(() => products.filter((p) => p.expiredBase > 0).length, [products]);

  return (
    <div className={`page sales-page ${activeTab === 'POS' ? 'sales-page-pos' : 'sales-page-ledger'}`}>
      {toast && <div className="toast">{toast}</div>}
      <header className="card row-wrap sales-header" style={{ justifyContent: 'space-between', marginBottom: 16 }}>
        <div>
          <h2 style={{ margin: 0, color: '#3F1016' }}>
            مرحباً بك دكتورة / دكتور {pharmacist.name} <span className="badge">رمز: {pharmacist.code}</span>
          </h2>
          <small style={{ color: '#7D2A33' }}>
            الجهاز: {lanStatus?.deviceName || settings.lanDeviceName} &bull; جميع العمليات تحفظ فورياً في القاعدة المركزية
          </small>
        </div>
        <div className="row-wrap">
          <span className="badge badge-warning">نواقص: {lowStockCount}</span>
          {expiredCount > 0 && <span className="badge badge-danger">منتهي الصلاحية: {expiredCount}</span>}
          <button className={`btn ${activeTab === 'POS' ? '' : 'btn-secondary'}`} onClick={() => setActiveTab('POS')}>🛒 شاشة البيع</button>
          <button className={`btn ${activeTab === 'DEBTS' ? '' : 'btn-secondary'}`} onClick={() => setActiveTab('DEBTS')}>📒 تحصيل الديون ({customers.filter((c) => c.balanceSdg > 0).length})</button>
          <button className={`btn ${activeTab === 'HELD' ? '' : 'btn-secondary'}`} onClick={() => setActiveTab('HELD')}>⏸️ المعلقة ({heldCarts.length})</button>
          <button className="btn btn-danger" onClick={onExit}>خروج وتبديل الموظف</button>
        </div>
      </header>

      {activeTab === 'POS' && (
        <div className="grid grid-2 sales-pos-layout" style={{ alignItems: 'start' }}>
          <div className="card">
            <input
              className="input"
              data-allow-barcode="true"
              placeholder="🔍 ابحث بالاسم التجاري أو العلمي أو امسح الباركود الليزري..."
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              autoFocus
            />
            <div className="table-wrap" style={{ maxHeight: '62vh', marginTop: 12 }}>
              <table>
                <thead>
                  <tr><th>الصنف</th><th>العلبة</th><th>الشريط</th><th>الرصيد</th><th>إضافة</th></tr>
                </thead>
                <tbody>
                  {filteredProducts.map((p) => (
                    <tr key={p.id}>
                      <td>
                        <strong>{p.nameAr || 'بدون اسم'}</strong>{p.priceBoxSdg <= 0 && p.priceStripSdg <= 0 && <span title="لا يوجد سعر دائم؛ سيطلب الكاشير سعراً مؤقتاً" style={{ color: '#b7791f', marginInlineStart: 6 }}>⚠</span>}
                        <div style={{ fontSize: '.78rem', color: '#7D2A33' }}>{p.genericName}</div>
                      </td>
                      <td>{p.priceBoxSdg > 0 ? formatSdg(p.priceBoxSdg) : '—'}</td>
                      <td>{p.allowStripSale ? (p.priceStripSdg > 0 ? formatSdg(p.priceStripSdg) : '—') : '—'}</td>
                      <td>
                        <span className={`badge ${p.availableBase <= 0 ? 'badge-danger' : 'badge-success'}`}>
                          {(p.availableBase / Math.max(1, p.stripsPerBox)).toFixed(1)} علبة
                        </span>
                      </td>
                      <td className="row">
                        <button className="btn" onClick={() => addProductToCart(p, 'BOX')}>+ علبة</button>
                        {p.allowStripSale && p.stripsPerBox > 1 && (
                          <button className="btn btn-secondary" onClick={() => addProductToCart(p, 'STRIP')}>+ شريط</button>
                        )}
                        <button className="btn btn-secondary" onClick={() => setAltProduct(p)} title="البدائل العلمية">🔄</button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {altProduct && (
              <div style={{ marginTop: 12, padding: 12, borderRadius: 12, background: '#F5ECDC' }}>
                <strong>البدائل العلمية لـ ({altProduct.genericName}): </strong>
                {products
                  .filter((x) => x.id !== altProduct.id && x.genericNormalized === altProduct.genericNormalized)
                  .map((alt) => (
                    <button key={alt.id} className="btn btn-secondary" style={{ margin: 4 }} onClick={() => addProductToCart(alt, 'BOX')}>
                      {alt.nameAr} ({formatSdg(alt.priceBoxSdg)})
                    </button>
                  ))}
                <button className="btn btn-danger" style={{ marginRight: 8 }} onClick={() => setAltProduct(null)}>إغلاق</button>
              </div>
            )}
          </div>

          <div className="card">
            <h3 style={{ marginTop: 0 }}>🧾 سلة المبيعات (ترقية تلقائية للوحدات FEFO)</h3>
            <div className="table-wrap" style={{ maxHeight: '44vh' }}>
              <table>
                <thead>
                  <tr><th>الصنف</th><th>الوحدة</th><th>الكمية</th><th>سعر البيع المعدّل</th><th>خصم</th><th>الإجمالي</th><th>×</th></tr>
                </thead>
                <tbody>
                  {cart.map((line, idx) => (
                    <tr key={`${line.productId}-${line.unitTier}`}>
                      <td><strong>{line.nameAr}</strong></td>
                      <td><span className="badge">{AR.unitTierNames[line.unitTier]}</span></td>
                      <td>
                        <input
                          className="input"
                          style={{ width: 72 }}
                          type="number"
                          min={1}
                          value={line.quantity}
                          onChange={(e) => {
                            const q = Math.max(1, Number(e.target.value) || 1);
                            try {
                              setCart(normalizeAndPromoteCartLines(cart.map((l, i) => (i === idx ? { ...l, quantity: q } : l))));
                            } catch (err: any) {
                              notify(err?.message || 'الكمية المطلوبة غير متاحة.');
                            }
                          }}
                        />
                      </td>
                      <td>
                        <input
                          className="input"
                          style={{ width: 105 }}
                          type="number"
                          min={0}
                          step={1}
                          value={line.unitPriceSdg}
                          title="تعديل سعر بيع هذا الصنف لهذه الفاتورة فقط؛ لا يغيّر السعر الرسمي في المخزون"
                          onChange={(e) => {
                            const price = Math.max(0, Math.round(Number(e.target.value) || 0));
                            setCart((prev) => prev.map((l, i) => (l === line || i === idx ? { ...l, unitPriceSdg: price } : l)));
                          }}
                        />
                      </td>
                      <td>
                        <input
                          className="input"
                          style={{ width: 85 }}
                          type="number"
                          min={0}
                          value={line.discountSdg}
                          onChange={(e) => {
                            const d = Math.max(0, Number(e.target.value) || 0);
                            setCart((prev) => prev.map((l, i) => (i === idx ? { ...l, discountSdg: d } : l)));
                          }}
                        />
                      </td>
                      <td><strong>{formatSdg(line.unitPriceSdg * line.quantity - line.discountSdg)}</strong></td>
                      <td>
                        <button className="btn btn-danger" onClick={() => setCart((prev) => prev.filter((_, i) => i !== idx))}>×</button>
                      </td>
                    </tr>
                  ))}
                  {cart.length === 0 && <tr><td colSpan={7}>السلة فارغة — امسح الباركود أو اختر صنفاً من القائمة</td></tr>}
                </tbody>
              </table>
            </div>

            <div className="grid grid-3" style={{ marginTop: 12 }}>
              <div>
                <label>خصم إضافي على الفاتورة (ج.س)</label>
                <input className="input" type="number" min={0} value={invoiceDiscountSdg} onChange={(e) => setInvoiceDiscountSdg(Math.max(0, Number(e.target.value) || 0))} />
              </div>
              <div>
                <label>تعديل إجمالي الفاتورة (اختياري)</label>
                <input
                  className="input"
                  type="number"
                  min={0}
                  step={1}
                  placeholder={String(calculatedFinalTotalSdg)}
                  value={invoiceFinalOverrideSdg === null ? '' : invoiceFinalOverrideSdg}
                  onChange={(e) => setInvoiceFinalOverrideSdg(e.target.value === '' ? null : Math.max(0, Math.round(Number(e.target.value) || 0)))}
                  title="اكتب إجمالي الفاتورة النهائي المطلوب. الفرق يُسجّل كتعديل عام غير مرتبط بصنف محدد"
                />
                <small>اتركها فارغة لاستخدام المجموع المحسوب. التعديل العام يُعرض في الإيصال كبند مستقل عن أسعار الأدوية.</small>
              </div>
              <div>
                <label>تعليق الفاتورة باسم</label>
                <div className="row">
                  <input className="input" placeholder="اسم العميل..." value={holdLabel} onChange={(e) => setHoldLabel(e.target.value)} />
                  <button className="btn btn-secondary" onClick={handleHoldCart} disabled={cart.length === 0}>⏸️ تعليق</button>
                </div>
              </div>
            </div>

            <div style={{ marginTop: 14, padding: 14, borderRadius: 14, background: '#3F1016', color: '#F5ECDC' }}>
              <div className="row" style={{ justifyContent: 'space-between' }}>
                <span>الإجمالي قبل الخصم: {formatSdg(grossTotalSdg)}</span>
                <span>إجمالي الخصم: {formatSdg(totalDiscountSdg)} ({discountPercent.toFixed(1)}%)</span>
              </div>
              <div className="row" style={{ justifyContent: 'space-between', marginTop: 8 }}>
                <strong style={{ fontSize: '1.4rem', color: '#C8A97E' }}>الصافي النهائي: {formatSdg(finalTotalSdg)}</strong>
                <button className="btn btn-gold" onClick={openPaymentModal} disabled={cart.length === 0}>
                  💳 الدفع وإصدار الفاتورة (F12)
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {activeTab === 'DEBTS' && (
        <div className="grid grid-2" style={{ alignItems: 'start' }}>
          <div className="card">
            <h3 style={{ marginTop: 0 }}>📒 البحث الموحد عن العملاء والمديونيات</h3>
            <input className="input" placeholder="ابحث بالاسم أو رقم الهاتف أو كود العميل..." value={custSearch} onChange={(e) => setCustSearch(e.target.value)} />
            <div className="table-wrap" style={{ maxHeight: '58vh', marginTop: 12 }}>
              <table>
                <thead><tr><th>الكود</th><th>اسم العميل</th><th>الهاتف</th><th>المديونية القائمة</th><th>كشف وسداد</th></tr></thead>
                <tbody>
                  {filteredCustomers.map((c) => (
                    <tr key={c.id}>
                      <td><span className="badge">{c.code}</span></td>
                      <td><strong>{c.name}</strong></td>
                      <td>{c.phone || '—'}</td>
                      <td><strong style={{ color: c.balanceSdg > 0 ? '#a92f3c' : '#287451' }}>{formatSdg(c.balanceSdg)}</strong></td>
                      <td><button className="btn" onClick={() => openCustomerLedger(c.id)}>فتح الحساب</button></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          <div className="card">
            {ledgerDetail ? (
              <>
                <div className="row-wrap" style={{ justifyContent: 'space-between' }}>
                  <div>
                    <h3 style={{ margin: 0 }}>{ledgerDetail.customer.name} ({ledgerDetail.customer.code})</h3>
                    <small>هاتف: {ledgerDetail.customer.phone || '—'} | إجمالي المديونية: <strong>{formatSdg(ledgerDetail.customer.balanceSdg)}</strong></small>
                  </div>
                  <button className="btn btn-secondary" onClick={() => onPrintStatement(ledgerDetail)}>🖨️ طباعة كشف حساب</button>
                </div>
                {ledgerDetail.customer.balanceSdg > 0 && (
                  <form onSubmit={handlePayDebt} className="grid" style={{ marginTop: 14, padding: 14, borderRadius: 14, background: '#F5ECDC' }}>
                    <h4 style={{ margin: 0 }}>💵 تسجيل سداد مديونية (كلي أو جزئي)</h4>
                    <div className="grid grid-2">
                      <div>
                        <label>مبلغ الكاش (ج.س)</label>
                        <input className="input" type="number" min={0} value={debtCashSdg} onChange={(e) => setDebtCashSdg(Math.max(0, Number(e.target.value) || 0))} />
                      </div>
                      <div>
                        <label>مبلغ بنكك (ج.س)</label>
                        <input className="input" type="number" min={0} value={debtBankakSdg} onChange={(e) => setDebtBankakSdg(Math.max(0, Number(e.target.value) || 0))} />
                      </div>
                    </div>
                    <input className="input" placeholder="رقم عملية بنكك (اختياري)" value={debtBankakRef} onChange={(e) => setDebtBankakRef(e.target.value)} />
                    <button type="submit" className="btn btn-success" disabled={isDebtSubmitting}>{isDebtSubmitting ? "جارٍ تسجيل السداد..." : "تأكيد السداد وطباعة إيصال 80mm"}</button>
                  </form>
                )}
              </>
            ) : (
              <p>اختر عميلاً من القائمة لعرض فواتيره الآجلة وتسجيل السداد الكلي أو الجزئي.</p>
            )}
          </div>
        </div>
      )}

      {activeTab === 'HELD' && (
        <div className="card">
          <h3 style={{ marginTop: 0 }}>⏸️ الفواتير المعلقة الخاصة بـ {pharmacist.name}</h3>
          <div className="table-wrap">
            <table>
              <thead><tr><th>البيان</th><th>التوقيت</th><th>عدد البنود</th><th>إجراء</th></tr></thead>
              <tbody>
                {heldCarts.map((h) => (
                  <tr key={h.id}>
                    <td><strong>{h.customerLabel}</strong></td>
                    <td>{new Date(h.createdAt).toLocaleString('ar-SD')}</td>
                    <td>{h.lines.length}</td>
                    <td className="row">
                      <button
                        className="btn btn-success"
                        onClick={async () => {
                          try {
                            // Convert legacy held carts to supported box/strip tiers without dropping leftovers.
                            const restoredLines = normalizeAndPromoteCartLines(h.lines);
                            await window.alkurdiApi.invoke('held:delete', h.id);
                            setCart(restoredLines);
                            setInvoiceDiscountSdg(h.invoiceDiscountSdg || 0);
                            setInvoiceFinalOverrideSdg(h.invoiceFinalOverrideSdg ?? null);
                            await refreshData();
                            setActiveTab('POS');
                          } catch (err: any) {
                            sound.playError();
                            notify(err?.message || 'تعذر استرجاع الفاتورة المعلقة؛ راجع وحدات البنود القديمة');
                          }
                        }}
                      >
                        استرجاع للسلة
                      </button>
                    </td>
                  </tr>
                ))}
                {heldCarts.length === 0 && <tr><td colSpan={4}>لا توجد فواتير معلقة حالياً.</td></tr>}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {pendingPriceRequest && (
        <div className="modal-backdrop" onClick={() => setPendingPriceRequest(null)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <h2 style={{ marginTop: 0 }}>💰 سعر البيع غير مسجل</h2>
            <p><strong>{pendingPriceRequest.product.nameAr || 'صنف بدون اسم'}</strong></p>
            <p style={{ color: '#7D2A33' }}>سعر {pendingPriceRequest.tier === 'BOX' ? 'العلبة' : 'الشريط'} غير موجود في بيانات الصنف، ولا يمكن إتمام البيع بهذه الوحدة قبل إدخال سعر.</p>
            <form onSubmit={acceptTemporarySalePrice} className="grid">
              <label>أدخل سعر {pendingPriceRequest.tier === 'BOX' ? 'العلبة' : 'الشريط'} لهذه الفاتورة فقط (ج.س)</label>
              <input className="input" type="number" min={1} step={1} autoFocus value={temporarySalePrice} onChange={(e) => setTemporarySalePrice(e.target.value)} placeholder="السعر بالجنيه السوداني" required />
              <div className="badge badge-warning">السعر المؤقت لا يغيّر السعر الدائم للصنف. لحفظ سعر دائم، استخدم تعديل الأصناف لاحقاً.</div>
              <div className="row" style={{ justifyContent: 'flex-end' }}>
                <button type="button" className="btn btn-secondary" onClick={() => { setPendingPriceRequest(null); setTemporarySalePrice(''); }}>إلغاء</button>
                <button type="submit" className="btn btn-success" disabled={!temporarySalePrice || Number(temporarySalePrice) <= 0}>إضافة بالسعر المؤقت</button>
              </div>
            </form>
          </div>
        </div>
      )}

      {showPayModal && (
        <div className="modal-backdrop" onClick={() => setShowPayModal(false)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <h2 style={{ marginTop: 0 }}>💳 نافذة الدفع المرن والمختلط — الصافي: {formatSdg(finalTotalSdg)}</h2>
            <div className="row-wrap" style={{ marginBottom: 14 }}>
              <button type="button" className="btn btn-secondary" onClick={() => { setCashSdg(finalTotalSdg); setBankakSdg(0); setCreditSdg(0); }}>100% كاش</button>
              <button type="button" className="btn btn-secondary" onClick={() => { setCashSdg(0); setBankakSdg(finalTotalSdg); setCreditSdg(0); }}>100% بنكك</button>
              <button type="button" className="btn btn-secondary" onClick={() => { setCashSdg(0); setBankakSdg(0); setCreditSdg(finalTotalSdg); }}>100% آجل (دين)</button>
            </div>

            <form onSubmit={handleConfirmCheckout} className="grid">
              <div className="grid grid-3">
                <div>
                  <label>مدفوع كاش (ج.س)</label>
                  <input className="input" type="number" min={0} value={cashSdg} onChange={(e) => setCashSdg(Math.max(0, Number(e.target.value) || 0))} />
                </div>
                <div>
                  <label>مدفوع بنكك (ج.س)</label>
                  <input className="input" type="number" min={0} value={bankakSdg} onChange={(e) => setBankakSdg(Math.max(0, Number(e.target.value) || 0))} />
                </div>
                <div>
                  <label>آجل / مديونية (ج.س)</label>
                  <input className="input" type="number" min={0} value={creditSdg} onChange={(e) => setCreditSdg(Math.max(0, Number(e.target.value) || 0))} />
                </div>
              </div>

              {bankakSdg > 0 && (
                <div>
                  <label style={{ fontWeight: 700, color: '#3F1016' }}>رقم مرجع إشعار تطبيق بنكك (إلزامي عند الدفع ببنكك)</label>
                  <input
                    className="input"
                    placeholder="أدخل رقم العملية من إشعار بنكك..."
                    value={bankakRef}
                    onChange={(e) => setBankakRef(e.target.value)}
                    minLength={2}
                    required
                  />
                </div>
              )}

              <div className="card" style={{ background: '#F5ECDC' }}>
                <label><strong>العميل {creditSdg > 0 ? '(إلزامي للبيع الآجل)' : '(اختياري)'}</strong></label>
                <select className="select" value={selectedCustomerId || ''} onChange={(e) => setSelectedCustomerId(e.target.value ? Number(e.target.value) : undefined)}>
                  <option value="">— اختر عميلاً مسجلاً —</option>
                  {customers.map((c) => (
                    <option key={c.id} value={c.id}>{c.name} ({c.code}) - هـ: {c.phone || 'بدون'} - رصيد: {formatSdg(c.balanceSdg)}</option>
                  ))}
                </select>
                <div className="row" style={{ marginTop: 8 }}>
                  <input className="input" placeholder="اسم عميل جديد سريع..." value={newCustName} onChange={(e) => setNewCustName(e.target.value)} />
                  <input className="input" placeholder="رقم الهاتف..." value={newCustPhone} onChange={(e) => setNewCustPhone(e.target.value)} />
                  <button type="button" className="btn btn-secondary" onClick={handleQuickCreateCustomer}>+ إضافة</button>
                </div>
              </div>

              {needsAdminOverride && (
                <div>
                  <label style={{ color: '#a92f3c', fontWeight: 700 }}>⚠️ الخصم يتجاوز {settings.maxCashierDiscountPercent}% — أدخل كلمة مرور المدير للتفويض:</label>
                  <input className="input" type="password" value={adminOverridePassword} onChange={(e) => setAdminOverridePassword(e.target.value)} required />
                </div>
              )}

              <div className="row" style={{ justifyContent: 'space-between' }}>
                <div>
                  <span>مجموع المدخل: <strong>{formatSdg(cashSdg + bankakSdg + creditSdg)}</strong> من أصل {formatSdg(finalTotalSdg)}</span>
                  {cashSdg + bankakSdg < finalTotalSdg && creditSdg > 0 && (
                    <div style={{ color: '#8A5A16', marginTop: 5 }}>
                      المتبقي مسجل آجل: {formatSdg(creditSdg)}
                    </div>
                  )}
                </div>
                <div className="row">
                  <button type="button" className="btn btn-secondary" onClick={() => setShowPayModal(false)}>إلغاء</button>
                  <button type="submit" className="btn btn-success" disabled={isCheckoutSubmitting}>{isCheckoutSubmitting ? "جارٍ حفظ الفاتورة..." : "تأكيد البيع وطباعة الفاتورة"}</button>
                </div>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
