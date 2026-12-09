import React, { useCallback, useEffect, useRef, useState } from 'react';
import type {
  AnalyticsFilter,
  AnalyticsPayload,
  ArchiveSummary,
  AuditEntry,
  BackupFileInfo,
  CustomerRecord,
  ExcelImportPreview,
  LanStatus,
  PharmacistAccount,
  PharmacySettings,
  ProductWithStock,
  ReturnRecord,
  SaleRecord,
} from '../../shared/types';
import { recordSecretTap, getLocalDateString } from '../../shared/domain';
import { formatSdg } from '../i18n/dict';
import { sound } from '../utils/sound';

type ManagerTab =
  | 'DASHBOARD'
  | 'ANALYTICS'
  | 'EMPLOYEES'
  | 'PRODUCTS'
  | 'DEBTS'
  | 'RETURNS'
  | 'STOCKTAKE'
  | 'ARCHIVE'
  | 'AUDIT'
  | 'BACKUPS'
  | 'SETTINGS';

interface Props {
  settings: PharmacySettings;
  lanStatus: LanStatus | null;
  onExit: () => void;
  onSettingsChanged: (s: PharmacySettings) => void;
  onOpenLanModal: () => void;
}

export const ManagerArea: React.FC<Props> = ({
  settings,
  lanStatus,
  onExit,
  onSettingsChanged,
  onOpenLanModal,
}) => {
  const [tab, setTab] = useState<ManagerTab>('DASHBOARD');
  const [toast, setToast] = useState('');

  // Core Data States
  const [products, setProducts] = useState<ProductWithStock[]>([]);
  const [allProducts, setAllProducts] = useState<ProductWithStock[]>([]);
  const [pharmacists, setPharmacists] = useState<PharmacistAccount[]>([]);
  const [customers, setCustomers] = useState<CustomerRecord[]>([]);
  const [returnsList, setReturnsList] = useState<ReturnRecord[]>([]);
  const [archives, setArchives] = useState<ArchiveSummary[]>([]);
  const [auditLogs, setAuditLogs] = useState<AuditEntry[]>([]);
  const [backups, setBackups] = useState<BackupFileInfo[]>([]);
  const [recentSales, setRecentSales] = useState<SaleRecord[]>([]);

  // Analytics & Filters (using local date instead of UTC toISOString)
  const todayStr = getLocalDateString();
  const monthStartStr = `${todayStr.slice(0, 7)}-01`;
  const [filter, setFilter] = useState<AnalyticsFilter>({
    fromDate: monthStartStr,
    toDate: todayStr,
    paymentMethod: 'ALL',
  });
  const [analytics, setAnalytics] = useState<AnalyticsPayload | null>(null);
  const [inspectedSale, setInspectedSale] = useState<SaleRecord | null>(null);

  // Forms State
  const [empCode, setEmpCode] = useState('');
  const [empName, setEmpName] = useState('');
  const [empRole, setEmpRole] = useState('صيدلاني');
  const [empPin, setEmpPin] = useState('');

  const [prodName, setProdName] = useState('');
  const [editingProductId, setEditingProductId] = useState<number | null>(null);
  const [hiddenProducts, setHiddenProducts] = useState<ProductWithStock[]>([]);
  const [showHiddenProducts, setShowHiddenProducts] = useState(false);
  const secretClickRef = useRef({ right: { count: 0, lastAt: 0 }, left: { count: 0, lastAt: 0 } });
  useEffect(() => {
    const resetSecretSequence = (event: PointerEvent) => {
      const target = event.target;
      if (target instanceof Element && target.closest('[data-secret-point]')) return;
      secretClickRef.current = { right: { count: 0, lastAt: 0 }, left: { count: 0, lastAt: 0 } };
    };
    window.addEventListener('pointerdown', resetSecretSequence, true);
    return () => window.removeEventListener('pointerdown', resetSecretSequence, true);
  }, []);
  const [showProductHideTools, setShowProductHideTools] = useState(false);
  const [productActionConfirmation, setProductActionConfirmation] = useState<{
    productId: number;
    productName: string;
    action: 'HIDE' | 'DELETE';
  } | null>(null);
  const [productActionBusy, setProductActionBusy] = useState(false);
  const [prodGeneric, setProdGeneric] = useState('');
  const [prodCategory, setProdCategory] = useState('');
  const [prodBarcode, setProdBarcode] = useState('');
  const [stripsPerBox, setStripsPerBox] = useState(1);
  const [priceBoxSdg, setPriceBoxSdg] = useState(0);
  const [priceStripSdg, setPriceStripSdg] = useState(0);
  const [prodReorderLevelBase, setProdReorderLevelBase] = useState(50);
  const [prodMaxStockLevelBase, setProdMaxStockLevelBase] = useState(1000);
  const [prodCurrentStockSummary, setProdCurrentStockSummary] = useState('');
  const [initBatch, setInitBatch] = useState('');
  const [initExpiry, setInitExpiry] = useState('');
  const [initBoxes, setInitBoxes] = useState(0);
  const [initCostBox, setInitCostBox] = useState(0);
  const [excelPreview, setExcelPreview] = useState<ExcelImportPreview | null>(null);



  const [backupPassphrase, setBackupPassphrase] = useState('');
  const [auditVerificationMsg, setAuditVerificationMsg] = useState('');
  const [retSaleId, setRetSaleId] = useState<number | null>(null);
  const [retItemIdx, setRetItemIdx] = useState(0);
  const [retQty, setRetQty] = useState(1);
  const [retUnitTier, setRetUnitTier] = useState<'BOX' | 'STRIP'>('BOX');
  const [pendingRestore, setPendingRestore] = useState<{ kind: 'EXTERNAL' } | { kind: 'LOCAL'; filePath: string; fileName: string } | null>(null);
  const [retCondition, setRetCondition] = useState<'RESTOCK' | 'DAMAGED'>('RESTOCK');


  const [stocktakeProductId, setStocktakeProductId] = useState<number>(0);
  const [stocktakeCountedBoxes, setStocktakeCountedBoxes] = useState<string>('');
  const [stocktakeCountedStrips, setStocktakeCountedStrips] = useState<string>('');
  const [stocktakeBoxesHintVisible, setStocktakeBoxesHintVisible] = useState(true);
  const [stocktakeStripsHintVisible, setStocktakeStripsHintVisible] = useState(true);
  const [stocktakeBatchNumber, setStocktakeBatchNumber] = useState('');
  const [stocktakeExpiryDate, setStocktakeExpiryDate] = useState('');
  const [stocktakePurchasePriceStripSdg, setStocktakePurchasePriceStripSdg] = useState<string>('');
  const [stocktakeReason, setStocktakeReason] = useState('جرد فعلي دوري');
  const [archiveMonthKey, setArchiveMonthKey] = useState(todayStr.slice(0, 7));

  const selectedStocktakeProduct = allProducts.find((product) => product.id === stocktakeProductId);
  const stocktakeStripsPerBox = Math.max(1, Math.trunc(Number(selectedStocktakeProduct?.stripsPerBox) || 1));
  const stocktakeSystemBase = selectedStocktakeProduct
    ? Math.max(0, Number(selectedStocktakeProduct.availableBase) || 0) + Math.max(0, Number(selectedStocktakeProduct.expiredBase) || 0)
    : 0;
  const stocktakeSystemBoxes = selectedStocktakeProduct ? Math.floor(stocktakeSystemBase / stocktakeStripsPerBox) : 0;
  const stocktakeSystemStrips = selectedStocktakeProduct ? stocktakeSystemBase % stocktakeStripsPerBox : 0;
  const stocktakeCountedBasePreview = selectedStocktakeProduct
    ? Math.max(0, Number(stocktakeCountedBoxes) || 0) * stocktakeStripsPerBox + Math.max(0, Number(stocktakeCountedStrips) || 0)
    : 0;

  const [formSettings, setFormSettings] = useState<PharmacySettings>(settings);
  const [currPass, setCurrPass] = useState('');
  const [newPass, setNewPass] = useState('');

  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const notify = (msg: string) => {
    setToast(msg);
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    toastTimerRef.current = setTimeout(() => {
      toastTimerRef.current = null;
      setToast('');
    }, 3500);
  };

  useEffect(() => () => {
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
  }, []);

  // Auto-lock after five minutes without actual user activity. Clicks, typing,
  // scrolling, touch and focus return all count; relying only on mousemove and
  // keydown used to lock users who were actively clicking controls.
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    const reset = () => {
      clearTimeout(timer);
      timer = setTimeout(onExit, 5 * 60 * 1000);
    };
    const activityOptions: AddEventListenerOptions = { passive: true };
    const events: Array<keyof WindowEventMap> = ['pointerdown', 'pointermove', 'keydown', 'wheel', 'touchstart'];
    events.forEach((eventName) => window.addEventListener(eventName, reset, activityOptions));
    window.addEventListener('input', reset, true);
    window.addEventListener('focus', reset);
    document.addEventListener('visibilitychange', reset);
    reset();
    return () => {
      clearTimeout(timer);
      events.forEach((eventName) => window.removeEventListener(eventName, reset));
      window.removeEventListener('input', reset, true);
      window.removeEventListener('focus', reset);
      document.removeEventListener('visibilitychange', reset);
    };
  }, [onExit]);

  const loadAll = useCallback(async () => {
    const [p, allP, ph, c, ret, arc, aud, bkp, rec] = await Promise.all([
      window.alkurdiApi.invoke<ProductWithStock[]>('products:list', ''),
      window.alkurdiApi.invoke<ProductWithStock[]>('products:listForSale', ''),
      window.alkurdiApi.invoke<PharmacistAccount[]>('pharmacists:list'),
      window.alkurdiApi.invoke<CustomerRecord[]>('customers:list', ''),
      window.alkurdiApi.invoke<ReturnRecord[]>('returns:list'),
      window.alkurdiApi.invoke<ArchiveSummary[]>('archives:list'),
      window.alkurdiApi.invoke<AuditEntry[]>('audit:list', 200),
      window.alkurdiApi.invoke<BackupFileInfo[]>('backup:list'),
      window.alkurdiApi.invoke<SaleRecord[]>('sales:recent', 80),
    ]);
    setProducts(p || []);
    setAllProducts(allP || p || []);
    setPharmacists(ph || []);
    setCustomers(c || []);
    setReturnsList(ret || []);
    setArchives(arc || []);
    setAuditLogs(aud || []);
    setBackups(bkp || []);
    setRecentSales(rec || []);
    try {
      const an = await window.alkurdiApi.invoke<AnalyticsPayload>('analytics:get', filter);
      setAnalytics(an || null);
    } catch (err) {
      console.error('فشل تحميل التحليلات:', err);
      setAnalytics(null);
    }
  }, [filter]);

  useEffect(() => {
    loadAll();
  }, [loadAll]);

  const inspectInvoice = async (saleId: number) => {
    try {
      const full = await window.alkurdiApi.invoke<SaleRecord>('sales:getById', saleId);
      setInspectedSale(full);
    } catch (error: any) {
      notify(error?.message || 'تعذر تحميل تفاصيل الفاتورة');
    }
  };

  const handleSaveEmployee = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await window.alkurdiApi.invoke('pharmacists:save', {
        code: empCode,
        name: empName,
        roleTitle: empRole,
        pin: empPin,
      });
      sound.playSuccess();
      setEmpCode('');
      setEmpName('');
      setEmpPin('');
      await loadAll();
      notify('✅ تم حفظ حساب الموظف بنجاح');
    } catch (err: any) {
      sound.playError();
      notify(err?.message || 'تعذر حفظ حساب الموظف');
    }
  };

  const resetProductForm = () => {
    setEditingProductId(null);
    setProdName('');
    setProdGeneric('');
    setProdCategory('');
    setProdBarcode('');
    setStripsPerBox(1);
    setPriceBoxSdg(0);
    setPriceStripSdg(0);
    setProdReorderLevelBase(50);
    setProdMaxStockLevelBase(1000);
    setProdCurrentStockSummary('');
    setInitBatch('');
    setInitExpiry('');
    setInitBoxes(0);
    setInitCostBox(0);
  };

  const beginEditProduct = (p: ProductWithStock) => {
    setEditingProductId(p.id);
    setProdName(p.nameAr);
    setProdGeneric(p.genericName);
    setProdCategory(p.category);
    setProdBarcode(p.barcode);
    setStripsPerBox(p.stripsPerBox);
    setPriceBoxSdg(p.priceBoxSdg);
    setPriceStripSdg(p.priceStripSdg);
    setProdReorderLevelBase(p.reorderLevelBase);
    setProdMaxStockLevelBase(p.maxStockLevelBase);
    setProdCurrentStockSummary(`${(p.availableBase / Math.max(1, p.stripsPerBox)).toFixed(2)} علبة صالحة للبيع — ${p.expiredBase} شريط منتهي`);
    setInitBoxes(0);
    setInitCostBox(0);
    document.getElementById('product-entry-form')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    notify(`✏️ جاري تعديل: ${p.nameAr}`);
  };

  const handleSaveProduct = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      const totalBase = Math.max(1, stripsPerBox);
      const payload = {
        ...(editingProductId ? { id: editingProductId } : {}),
        nameAr: prodName,
        genericName: prodGeneric,
        category: prodCategory,
        barcode: prodBarcode || `BAR-${Date.now()}`,
        baseUnitNameAr: 'شريط',
        stripsPerBox,
        allowStripSale: true,
        // Keep the raw entered sides separate; the database tracks which side is manual
        // and recalculates only the derived counterpart when price/pack size changes.
        priceBoxSdg,
        priceStripSdg,
        reorderLevelBase: editingProductId ? prodReorderLevelBase : 5 * totalBase,
        maxStockLevelBase: editingProductId ? prodMaxStockLevelBase : 1000,
        ...(editingProductId ? {} : {
          initialBatchNumber: initBatch,
          initialExpiryDate: initExpiry,
          initialQuantityBase: Math.round(initBoxes * totalBase),
          initialPurchasePriceBaseSdg: Math.round((initCostBox || 0) / totalBase),
        }),
      };
      await window.alkurdiApi.invoke(editingProductId ? 'products:update' : 'products:save', payload);
      sound.playSuccess();
      const wasEditing = Boolean(editingProductId);
      resetProductForm();
      await loadAll();
      notify(wasEditing ? '✅ تم تحديث بيانات الصنف دون المساس بالمخزون والتشغيلات' : '✅ تم حفظ الصنف؛ أي بيانات مخزون أو تكلفة ناقصة يمكن استكمالها لاحقاً');
    } catch (err: any) {
      sound.playError();
      notify(err?.message || 'فشل حفظ الصنف');
    }
  };

  const openHiddenProducts = async () => {
    try {
      const rows = await window.alkurdiApi.invoke<ProductWithStock[]>('products:listHidden');
      setHiddenProducts(rows || []);
      setShowHiddenProducts(true);
    } catch (err: any) {
      notify(err?.message || 'تعذر فتح قائمة الأصناف المخفية');
    }
  };

  const handleSecretPointClick = (side: 'right' | 'left') => {
    const now = Date.now();
    const otherSide = side === 'left' ? 'right' : 'left';
    // A sequence belongs to one point only; alternating points must never combine.
    secretClickRef.current[otherSide] = { count: 0, lastAt: 0 };
    const next = recordSecretTap(secretClickRef.current[side], now);
    secretClickRef.current[side] = { count: next.count, lastAt: next.lastAt };
    if (next.triggered) {
      if (side === 'left') {
        setShowProductHideTools((visible) => !visible);
      } else {
        void openHiddenProducts();
      }
    }
  };

  const handlePickExcel = async () => {
    try {
      const prev = await window.alkurdiApi.invoke<ExcelImportPreview | null>('excel:pickAndPreview');
      if (prev) setExcelPreview(prev);
    } catch (err: any) {
      sound.playError();
      notify(err?.message || 'تعذر فتح ملف Excel');
    }
  };

  const handleCommitExcel = async () => {
    if (!excelPreview) return;
    try {
      const res = await window.alkurdiApi.invoke<{ imported: number }>('excel:commitImport', excelPreview.validRows);
      sound.playSuccess();
      setExcelPreview(null);
      await loadAll();
      notify(`✅ تم استيراد ${res.imported} صنف من ملف الإكسيل`);
    } catch (err: any) {
      sound.playError();
      notify(err?.message || 'تعذر اعتماد استيراد Excel');
    }
  };

  const NAV: Array<{ id: ManagerTab; label: string }> = [
    { id: 'DASHBOARD', label: '1. الرئيسية ومراقبة الكاشير' },
    { id: 'ANALYTICS', label: '2. التحليلات وأرباح الموظفين' },
    { id: 'EMPLOYEES', label: '3. حسابات الموظفين (PIN)' },
    { id: 'PRODUCTS', label: '4. الأصناف والتشغيلات وExcel' },
    { id: 'DEBTS', label: '5. دفتر الديون المركزي' },
    { id: 'RETURNS', label: '6. المرتجعات' },
    { id: 'STOCKTAKE', label: '7. الجرد الفعلي' },
    { id: 'ARCHIVE', label: '8. الأرشفة الشهرية' },
    { id: 'AUDIT', label: '9. سجل التدقيق الأمني' },
    { id: 'BACKUPS', label: '10. النسخ الاحتياطي' },
    { id: 'SETTINGS', label: '11. الإعدادات والشبكة' },
  ];

  return (
    <div className="page manager-page">
      {toast && <div className="toast">{toast}</div>}
      <aside className="manager-sidebar" aria-label="قائمة إدارة الصيدلية">
        <div className="manager-brand">
          <div className="manager-brand-mark">ك</div>
          <div><strong>صيدلية الكردي</strong><small>نظام الإدارة المتكامل</small></div>
        </div>
        <div className="manager-sidebar-caption">إدارة الصيدلية</div>
        {NAV.map((n) => (
          <button key={n.id} type="button" className={`manager-nav-item ${tab === n.id ? 'active' : ''}`} onClick={() => { sound.playClick(); setTab(n.id); }}>
            <span className="manager-nav-index">{n.id === 'DASHBOARD' ? '01' : n.id === 'ANALYTICS' ? '02' : n.id === 'EMPLOYEES' ? '03' : n.id === 'PRODUCTS' ? '04' : n.id === 'DEBTS' ? '05' : n.id === 'RETURNS' ? '06' : n.id === 'STOCKTAKE' ? '07' : n.id === 'ARCHIVE' ? '08' : n.id === 'AUDIT' ? '09' : n.id === 'BACKUPS' ? '10' : '11'}</span>
            <span>{n.label.replace(/^\d+\.\s*/, '')}</span>
          </button>
        ))}
        <div className="manager-sidebar-footer">AlKurdiPOS · v1.3.3</div>
      </aside>
      <main className="manager-main">
      <header className="card row-wrap manager-header" style={{ justifyContent: 'space-between', marginBottom: 14 }}>
        <div>
          <h2 style={{ margin: 0, color: '#3F1016' }}>👑 مركز تحكم المدير — {settings.pharmacyName}</h2>
          <small style={{ color: '#7D2A33' }}>قفل تلقائي بعد 5 دقائق من عدم النشاط لحماية الأسرار المالية</small>
        </div>
        <div className="row-wrap">
          <button className="btn btn-secondary" onClick={onOpenLanModal}>🌐 إعدادات الشبكة ({lanStatus?.mode || 'STANDALONE'})</button>
          <button className="btn btn-danger" onClick={onExit}>🔒 قفل وخروج للرئيسية</button>
        </div>
      </header>

      <div className="manager-workspace">

      {tab === 'DASHBOARD' && analytics && (
        <div className="grid">
          <div className="grid grid-4">
            <div className="card"><h4>إجمالي المبيعات (قبل الخصم)</h4><h2>{formatSdg(analytics.grossRevenueSdg)}</h2></div>
            <div className="card"><h4>صافي المبيعات الفعلية</h4><h2 style={{ color: '#287451' }}>{formatSdg(analytics.netRevenueSdg)}</h2></div>
            <div className="card"><h4>الربح المتوقع (بدون خصومات)</h4><h2>{formatSdg(analytics.expectedProfitSdg)}</h2></div>
            <div className="card"><h4>الربح الفعلي المحقق</h4><h2 style={{ color: '#287451' }}>{formatSdg(analytics.actualProfitSdg)}</h2></div>
            <div className="card"><h4>أرباح غير محصلة (مبيعات آجلة)</h4><h2 style={{ color: '#a92f3c' }}>{formatSdg(analytics.uncollectedProfitSdg)}</h2></div>
            <div className="card"><h4>المبيعات النقدية (كاش)</h4><h2>{formatSdg(analytics.cashCollectedSdg)}</h2></div>
            <div className="card"><h4>مبيعات تطبيق بنكك</h4><h2>{formatSdg(analytics.bankakCollectedSdg)}</h2></div>
            <div className="card"><h4>إجمالي ديون العملاء القائمة</h4><h2 style={{ color: '#b97818' }}>{formatSdg(analytics.totalCustomerDebtSdg)}</h2></div>
          </div>

          <div className="card">
            <h3 style={{ marginTop: 0 }}>📡 المراقبة الحية لأجهزة الكاشير المتصلة عبر نقطة الاتصال</h3>
            {lanStatus && lanStatus.peers.length > 0 ? (
              <div className="table-wrap">
                <table>
                  <thead><tr><th>اسم الجهاز</th><th>عنوان IP</th><th>الموظف النشط</th><th>رمز الموظف</th><th>آخر اتصال</th></tr></thead>
                  <tbody>
                    {lanStatus.peers.map((p) => (
                      <tr key={p.deviceId}>
                        <td><strong>{p.deviceName}</strong></td>
                        <td>{p.ip}</td>
                        <td>{p.pharmacistName}</td>
                        <td><span className="badge">{p.pharmacistCode}</span></td>
                        <td>{new Date(p.lastSeenAt).toLocaleTimeString('ar-SD')}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <p style={{ margin: 0 }}>لا توجد أجهزة كاشير فرعية متصلة حالياً (أو يعمل النظام في وضع جهاز مستقل).</p>
            )}
          </div>
        </div>
      )}

      {tab === 'ANALYTICS' && analytics && (
        <div className="grid">
          <div className="card row-wrap">
            <div><label>من تاريخ</label><input className="input" type="date" value={filter.fromDate} onChange={(e) => setFilter({ ...filter, fromDate: e.target.value })} /></div>
            <div><label>إلى تاريخ</label><input className="input" type="date" value={filter.toDate} onChange={(e) => setFilter({ ...filter, toDate: e.target.value })} /></div>
            <div>
              <label>الموظف</label>
              <select className="select" value={filter.pharmacistId || ''} onChange={(e) => setFilter({ ...filter, pharmacistId: e.target.value ? Number(e.target.value) : undefined })}>
                <option value="">كل الموظفين</option>
                {pharmacists.map((ph) => <option key={ph.id} value={ph.id}>{ph.name} (رمز {ph.code})</option>)}
              </select>
            </div>
            <div>
              <label>الصنف</label>
              <select className="select" value={filter.productId || ''} onChange={(e) => setFilter({ ...filter, productId: e.target.value ? Number(e.target.value) : undefined })}>
                <option value="">كل الأصناف</option>
                {allProducts.map((pr) => <option key={pr.id} value={pr.id}>{pr.nameAr}</option>)}
              </select>
            </div>
            <div>
              <label>طريقة الدفع</label>
              <select className="select" value={filter.paymentMethod || 'ALL'} onChange={(e) => setFilter({ ...filter, paymentMethod: e.target.value as any })}>
                <option value="ALL">الكل</option>
                <option value="CASH">كاش فقط</option>
                <option value="BANKAK">بنكك فقط</option>
                <option value="CREDIT">آجل فقط</option>
                <option value="SPLIT">دفع مختلط</option>
              </select>
            </div>
          </div>

          <div className="card">
            <h3 style={{ marginTop: 0 }}>👩‍⚕️ تقرير الأرباح والخصومات التفصيلي لكل موظف على حدة</h3>
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>الموظف</th><th>الرمز</th><th>عدد الفواتير</th><th>المبيعات قبل الخصم</th>
                    <th>الخصومات الممنوحة</th><th>نسبة الخصم</th><th>صافي المبيعات</th>
                    <th>تكلفة البضاعة</th><th>الربح المتوقع</th><th>الربح الفعلي</th><th>أرباح غير محصلة (آجل)</th>
                  </tr>
                </thead>
                <tbody>
                  {analytics.employeePerformance.map((emp) => (
                    <tr key={emp.pharmacistId}>
                      <td><strong>{emp.cashierName}</strong></td>
                      <td><span className="badge">{emp.pharmacistCode}</span></td>
                      <td>{emp.salesCount}</td>
                      <td>{formatSdg(emp.grossSalesSdg)}</td>
                      <td style={{ color: '#a92f3c' }}>{formatSdg(emp.discountsGivenSdg)}</td>
                      <td>{emp.discountPercent}%</td>
                      <td><strong>{formatSdg(emp.netSalesSdg)}</strong></td>
                      <td>{formatSdg(emp.cogsSdg)}</td>
                      <td>{formatSdg(emp.expectedProfitSdg)}</td>
                      <td style={{ color: '#287451', fontWeight: 700 }}>{formatSdg(emp.actualProfitSdg)}</td>
                      <td style={{ color: '#a92f3c' }}>{formatSdg(emp.uncollectedProfitSdg)}</td>
                    </tr>
                  ))}
                  {analytics.employeePerformance.length === 0 && <tr><td colSpan={11}>لا توجد مبيعات في الفترة المحددة.</td></tr>}
                </tbody>
              </table>
            </div>
          </div>

          <div className="card">
            <h3 style={{ marginTop: 0 }}>🔍 فحص ومراجعة الفواتير بالتفصيل ({analytics.filteredInvoices.length})</h3>
            <div className="table-wrap" style={{ maxHeight: 300 }}>
              <table>
                <thead><tr><th>رقم الفاتورة</th><th>التوقيت</th><th>الموظف</th><th>الصافي</th><th>الخصم</th><th>الربح الفعلي</th><th>التفاصيل</th></tr></thead>
                <tbody>
                  {analytics.filteredInvoices.map((inv) => (
                    <tr key={inv.id}>
                      <td><strong>{inv.invoiceNumber}</strong></td>
                      <td>{new Date(inv.createdAt).toLocaleString('ar-SD')}</td>
                      <td>{inv.cashierName}</td>
                      <td>{formatSdg(inv.finalTotalSdg)}</td>
                      <td>{formatSdg(inv.discountTotalSdg)}</td>
                      <td style={{ color: '#287451' }}>{formatSdg(inv.actualProfitSdg)}</td>
                      <td><button className="btn btn-secondary" onClick={() => inspectInvoice(inv.id)}>عرض البنود</button></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {inspectedSale && (
              <div style={{ marginTop: 12, padding: 14, borderRadius: 14, background: '#F5ECDC' }}>
                <div className="row" style={{ justifyContent: 'space-between' }}>
                  <strong>بنود الفاتورة {inspectedSale.invoiceNumber} (الموظف: {inspectedSale.cashierName})</strong>
                  <button className="btn btn-danger" onClick={() => setInspectedSale(null)}>إغلاق</button>
                </div>
                <p style={{ margin: '6px 0' }}>
                  كاش: {formatSdg(inspectedSale.paidCashSdg)} | بنكك: {formatSdg(inspectedSale.paidBankakSdg)} | آجل: {formatSdg(inspectedSale.creditSdg)}
                </p>
                {(inspectedSale.items || []).map((it, i) => (
                  <div key={i}>• {it.productNameAr} — الكمية: {it.quantity} ({it.unitTier}) — سعر البيع: {formatSdg(Number(it.unitPriceSdg || 0) * Number(it.quantity || 0))}</div>
                ))}
                <p style={{ margin: '6px 0' }}>إجمالي الأصناف: {formatSdg((inspectedSale.items || []).reduce((sum, it) => sum + Number(it.unitPriceSdg || 0) * Number(it.quantity || 0), 0))}</p>
                {Math.max(0, Number(inspectedSale.discountTotalSdg || 0) - Math.max(0, -Number(inspectedSale.invoiceAdjustmentSdg || 0))) > 0 && <p style={{ margin: '6px 0' }}>الخصومات: {formatSdg(Math.max(0, Number(inspectedSale.discountTotalSdg || 0) - Math.max(0, -Number(inspectedSale.invoiceAdjustmentSdg || 0))))}</p>}
                {(inspectedSale.invoiceAdjustmentSdg || 0) !== 0 && (
                  <p style={{ margin: '6px 0', fontWeight: 700 }}>تعديل إجمالي الفاتورة: {(inspectedSale.invoiceAdjustmentSdg || 0) > 0 ? '+' : '−'}{formatSdg(Math.abs(inspectedSale.invoiceAdjustmentSdg || 0))}</p>
                )}
                <p style={{ margin: '6px 0', fontWeight: 700 }}>الصافي النهائي: {formatSdg(inspectedSale.finalTotalSdg)}</p>
              </div>
            )}
          </div>
        </div>
      )}

      {tab === 'EMPLOYEES' && (
        <div className="grid grid-2" style={{ alignItems: 'start' }}>
          <form onSubmit={handleSaveEmployee} className="card grid">
            <h3 style={{ marginTop: 0 }}>➕ إضافة موظف / صيدلاني جديد</h3>
            <input className="input" placeholder="رمز الدخول السريع (مثال: 1 أو 2)" value={empCode} onChange={(e) => setEmpCode(e.target.value)} required />
            <input className="input" placeholder="اسم الموظف الكامل (مثال: آمنة الكردي)" value={empName} onChange={(e) => setEmpName(e.target.value)} required />
            <select className="select" value={empRole} onChange={(e) => setEmpRole(e.target.value)} aria-label="المسمى الوظيفي">
              <option value="صيدلاني">صيدلاني</option>
              <option value="كاشير">كاشير</option>
              <option value="مراجع">مراجع</option>
              <option value="مدير">مدير</option>
            </select>
            <input className="input" type="password" placeholder="الرمز السري PIN (من 4 إلى 8 أرقام)" value={empPin} onChange={(e) => setEmpPin(e.target.value.replace(/\D/g, '').slice(0, 8))} inputMode="numeric" maxLength={8} required />
            <button type="submit" className="btn">حفظ حساب الموظف</button>
          </form>

          <div className="card">
            <h3 style={{ marginTop: 0 }}>👥 قائمة الموظفين المسجلين ({pharmacists.length})</h3>
            <div className="table-wrap">
              <table>
                <thead><tr><th>الرمز</th><th>الاسم</th><th>المسمى</th><th>إجراء</th></tr></thead>
                <tbody>
                  {pharmacists.map((ph) => (
                    <tr key={ph.id}>
                      <td><span className="badge">{ph.code}</span></td>
                      <td><strong>{ph.name}</strong></td>
                      <td>{ph.roleTitle}</td>
                      <td>
                        <button className="btn btn-danger" onClick={async () => {
                          try {
                            await window.alkurdiApi.invoke('pharmacists:delete', ph.id);
                            await loadAll();
                            notify(`تم حذف حساب ${ph.name}`);
                          } catch (err: any) {
                            notify(err?.message || 'تعذر حذف حساب الموظف');
                          }
                        }}>حذف</button>
                      </td>
                    </tr>
                  ))}
                  {pharmacists.length === 0 && <tr><td colSpan={4}>لم يتم تسجيل موظفين بعد — أضف أول موظف من النموذج المقابل.</td></tr>}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {tab === 'PRODUCTS' && (
        <div className="grid">
          <div className="card row-wrap" style={{ justifyContent: 'space-between' }}>
            <h3 style={{ margin: 0 }}>📦 إدارة الأصناف والتشغيلات (FEFO) واستيراد/تصدير إكسيل</h3>
            <div className="row">
              <button className="btn btn-secondary" onClick={handlePickExcel}>📥 استيراد من Excel (.xlsx)</button>
              <button className="btn btn-secondary" onClick={async () => {
                try {
                  const exported = await window.alkurdiApi.invoke<boolean>('excel:exportProducts');
                  if (exported) notify('تم تصدير ملف الأصناف إلى Excel');
                } catch (err: any) {
                  notify(err?.message || 'تعذر تصدير الأصناف إلى Excel');
                }
              }}>📤 تصدير الأصناف إلى Excel</button>
            </div>
          </div>

          {excelPreview && (
            <div className="card" style={{ background: '#F5ECDC' }}>
              <h4>معاينة استيراد الإكسيل: مقبولة ({excelPreview.validRows.length}) | أخطاء حقيقية ({excelPreview.errors.length}) | تنبيهات بيانات ({excelPreview.warnings?.length || 0})</h4>
              <p style={{ marginTop: 0 }}>نقص السعر أو التكلفة أو الصلاحية أو رقم التشغيلة لا يرفض الصنف. الأصناف التي لا تملك أي سعر بيع ستدخل النظام لكنها لن تُباع حتى إدخال سعر أو اعتماد سعر مؤقت في الكاشير.</p>
              <p style={{ marginTop: 0, color: '#8a5a16' }}>تنبيه: استيراد الملف يضيف كميات المخزون إلى الرصيد الحالي؛ لا تعتمد الملف نفسه مرة ثانية إلا إذا كنت تقصد إضافة الكميات مرة أخرى.</p>
              <div className="table-wrap" style={{ maxHeight: 300 }}>
                <table>
                  <thead><tr><th>الصف</th><th>الصنف</th><th>سعر العلبة</th><th>سعر الشريط</th><th>الكمية (شريط)</th><th>الحالة</th></tr></thead>
                  <tbody>
                    {excelPreview.validRows.map((r) => (
                      <tr key={`${r.rowNumber}-${r.barcode}`}>
                        <td>{r.rowNumber}</td><td>{r.nameAr || 'بدون اسم'}</td>
                        <td>{r.priceBoxSdg > 0 ? formatSdg(r.priceBoxSdg) : '—'}</td>
                        <td>{r.priceStripSdg > 0 ? formatSdg(r.priceStripSdg) : '—'}</td>
                        <td>{r.initialQuantityBase}</td>
                        <td>
                          {r.priceBoxSdg > 0 || r.priceStripSdg > 0 ? <span className="badge badge-success">سعر متاح</span> : <span className="badge badge-warning">⚠ يحتاج سعر بيع</span>}
                          {(r.warnings || []).map((warning, index) => <small key={`${r.rowNumber}-warning-${index}`} style={{ display: 'block', marginTop: 3, color: '#8a5a16' }}>⚠ {warning}</small>)}
                        </td>
                      </tr>
                    ))}
                    {excelPreview.errors.map((e) => <tr key={`error-${e.rowNumber}`}><td>{e.rowNumber}</td><td colSpan={5} style={{ color: '#a92f3c' }}>❌ {e.message}</td></tr>)}
                  </tbody>
                </table>
              </div>
              <div className="row" style={{ marginTop: 12 }}>
                <button className="btn btn-success" onClick={handleCommitExcel} disabled={excelPreview.validRows.length === 0}>تأكيد واعتماد الأصناف المقبولة</button>
                <button className="btn btn-danger" onClick={() => setExcelPreview(null)}>إلغاء</button>
              </div>
            </div>
          )}

          <form id="product-entry-form" onSubmit={handleSaveProduct} className="card grid grid-4">
            <div className="row" style={{ gridColumn: "1 / -1", justifyContent: "space-between", alignItems: "center", minHeight: 36 }}>
              <h3 style={{ margin: 0 }}>{editingProductId ? "✏️ تعديل بيانات الصنف" : "➕ إضافة صنف جديد"}</h3>
              <div
                aria-hidden="true"
                style={{ display: 'flex', direction: 'ltr', alignItems: 'center', justifyContent: 'center', gap: 6, minWidth: 64, height: 36, flexShrink: 0 }}
              >
                <button
                  type="button"
                  data-secret-point="left"
                  tabIndex={-1}
                  onClick={() => handleSecretPointClick('left')}
                  aria-label=""
                  title=""
                  style={{ width: 20, height: 20, minWidth: 20, padding: 0, display: 'grid', placeItems: 'center', borderRadius: '50%', background: 'transparent', border: 0, boxShadow: 'none', outline: 'none', cursor: 'default' }}
                ><span style={{ width: 7, height: 7, display: 'block', borderRadius: '50%', background: '#5B1B22', pointerEvents: 'none' }} /></button>
                <span style={{ width: 7, height: 7, display: 'block', borderRadius: '50%', background: '#5B1B22', pointerEvents: 'none' }} />
                <button
                  type="button"
                  data-secret-point="right"
                  tabIndex={-1}
                  onClick={() => handleSecretPointClick('right')}
                  aria-label=""
                  title=""
                  style={{ width: 20, height: 20, minWidth: 20, padding: 0, display: 'grid', placeItems: 'center', borderRadius: '50%', background: 'transparent', border: 0, boxShadow: 'none', outline: 'none', cursor: 'default' }}
                ><span style={{ width: 7, height: 7, display: 'block', borderRadius: '50%', background: '#5B1B22', pointerEvents: 'none' }} /></button>
              </div>
            </div>
            <input className="input" placeholder="الاسم التجاري للصنف (يمكن استكماله لاحقاً)" value={prodName} onChange={(e) => setProdName(e.target.value)} />
            <input className="input" placeholder="الاسم العلمي (للبدائل)" value={prodGeneric} onChange={(e) => setProdGeneric(e.target.value)} />
            <input className="input" placeholder="التصنيف" value={prodCategory} onChange={(e) => setProdCategory(e.target.value)} />
            <input className="input" placeholder="الباركود" value={prodBarcode} onChange={(e) => setProdBarcode(e.target.value)} />
            <input className="input" type="number" min={1} placeholder="شرائط بالعلبة" value={stripsPerBox} onChange={(e) => setStripsPerBox(Number(e.target.value))} />
            <input className="input" type="number" min={0} placeholder="سعر بيع العلبة (اختياري)" value={priceBoxSdg || ''} onChange={(e) => setPriceBoxSdg(Number(e.target.value))} />
            <input className="input" type="number" min={0} placeholder="سعر بيع الشريط (اختياري)" value={priceStripSdg || ''} onChange={(e) => setPriceStripSdg(Number(e.target.value))} />
            {!editingProductId && <input className="input" type="number" min={0} placeholder="تكلفة شراء العلبة (ج.س)" value={initCostBox || ''} onChange={(e) => setInitCostBox(Number(e.target.value))} />}
            {!editingProductId && <>
              <input className="input" placeholder="رقم التشغيلة" value={initBatch} onChange={(e) => setInitBatch(e.target.value)} />
              <input className="input" type="date" value={initExpiry} onChange={(e) => setInitExpiry(e.target.value)} />
              <input className="input" type="number" min={0} placeholder="الرصيد الافتتاحي (بالعلب)" value={initBoxes || ''} onChange={(e) => setInitBoxes(Number(e.target.value))} />
            </>}
            {editingProductId && <>
              <input className="input" value={prodReorderLevelBase} type="number" min={1} placeholder="حد إعادة الطلب (بوحدات المخزون)" onChange={(e) => setProdReorderLevelBase(Number(e.target.value))} />
              <input className="input" value={prodMaxStockLevelBase} type="number" min={10} placeholder="الحد الأقصى للمخزون (بوحدات المخزون)" onChange={(e) => setProdMaxStockLevelBase(Number(e.target.value))} />
              <input className="input" value={prodCurrentStockSummary} readOnly aria-label="الرصيد الحالي للصنف" />
              <div className="badge badge-warning" style={{ gridColumn: "1 / -1" }}>الرصيد الحالي للعرض فقط هنا. تعديل الكمية يتم من «الجرد الفعلي» حتى لا تتغير بيانات التشغيلات أو تواريخ الصلاحية.</div>
            </>}
            <div className="badge badge-warning" style={{ gridColumn: '1 / -1' }}>يمكن حفظ الصنف دون أسعار أو تكلفة أو صلاحية أو رقم تشغيلة. سيظهر تنبيه بجواره، ولن يسمح الكاشير ببيعه بوحدة ليس لها سعر صالح.</div>
            <button type="submit" className="btn">{editingProductId ? "💾 حفظ التعديلات" : "💾 حفظ الصنف"}</button>
            {editingProductId && <button type="button" className="btn btn-secondary" onClick={resetProductForm}>إلغاء التعديل</button>}
          </form>

          <div className="table-wrap card" style={{ padding: 0 }}>
            <table>
              <thead><tr><th>الصنف</th><th>العلمي</th><th>سعر العلبة</th><th>سعر الشريط</th><th>الرصيد الصالح</th><th>أقرب صلاحية</th><th>إجراءات المدير</th></tr></thead>
              <tbody>
                {products.map((p) => (
                  <tr key={p.id}>
                    <td><strong>{p.nameAr || 'بدون اسم'}</strong>{p.priceBoxSdg <= 0 && p.priceStripSdg <= 0 && <span title="لا يوجد سعر بيع؛ الصنف غير جاهز للبيع" style={{ color: '#b7791f', marginInlineStart: 7, fontWeight: 800 }}>⚠</span>}</td>
                    <td>{p.genericName || '—'}</td>
                    <td>{p.priceBoxSdg > 0 ? formatSdg(p.priceBoxSdg) : '—'}</td>
                    <td>{p.priceStripSdg > 0 ? formatSdg(p.priceStripSdg) : '—'}</td>
                    <td>{(p.availableBase / Math.max(1, p.stripsPerBox)).toFixed(2)} علبة</td>
                    <td>{p.nearestExpiry || '—'}</td>
                    <td><div className="row" style={{ gap: 6 }}>
                      <button className="btn btn-secondary" type="button" onClick={() => beginEditProduct(p)}>✏️ تعديل</button>
{showProductHideTools && (
                      <button className="btn btn-secondary" type="button" onClick={() => setProductActionConfirmation({ productId: p.id, productName: p.nameAr, action: 'HIDE' })}>🙈 إخفاء</button>
                    )}
                      <button className="btn btn-danger" type="button" onClick={() => setProductActionConfirmation({ productId: p.id, productName: p.nameAr, action: 'DELETE' })}>🗑️ حذف</button>
                    </div></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {productActionConfirmation && (
        <div className="modal-backdrop" onClick={() => !productActionBusy && setProductActionConfirmation(null)}>
          <div className="modal-card" role="dialog" aria-modal="true" aria-labelledby="product-action-confirm-title" style={{ maxWidth: 520 }} onClick={(e) => e.stopPropagation()}>
            <h3 id="product-action-confirm-title" style={{ marginTop: 0, color: '#3F1016' }}>
              {productActionConfirmation.action === 'HIDE' ? 'تأكيد إخفاء الصنف' : 'تأكيد إيقاف الصنف'}
            </h3>
            <p style={{ lineHeight: 1.8 }}>
              {productActionConfirmation.action === 'HIDE'
                ? `هل تريد إخفاء «${productActionConfirmation.productName}» من إدارة الأصناف؟ سيظل متاحاً في شاشة البيع.`
                : `هل تريد إيقاف «${productActionConfirmation.productName}» من القوائم؟ لن تُحذف الفواتير أو التشغيلات أو البيانات المحاسبية.`}
            </p>
            <div className="row" style={{ justifyContent: 'flex-end' }}>
              <button type="button" className="btn btn-secondary" disabled={productActionBusy} onClick={() => setProductActionConfirmation(null)}>إلغاء</button>
              <button
                type="button"
                className={`btn ${productActionConfirmation.action === 'HIDE' ? 'btn-gold' : 'btn-danger'}`}
                disabled={productActionBusy}
                onClick={async () => {
                  const pending = productActionConfirmation;
                  if (!pending || productActionBusy) return;
                  setProductActionBusy(true);
                  try {
                    if (pending.action === 'HIDE') {
                      await window.alkurdiApi.invoke('products:setHidden', { id: pending.productId, hidden: true });
                      notify('تم إخفاء الصنف؛ ما زال متاحاً للبيع');
                    } else {
                      await window.alkurdiApi.invoke('products:softDelete', pending.productId);
                      notify('تم إيقاف الصنف مع الاحتفاظ بكامل بياناته السابقة');
                    }
                    setProductActionConfirmation(null);
                    await loadAll();
                  } catch (err: any) {
                    notify(err?.message || (pending.action === 'HIDE' ? 'تعذر إخفاء الصنف' : 'تعذر حذف الصنف'));
                  } finally {
                    setProductActionBusy(false);
                  }
                }}
              >
                {productActionBusy ? 'جارٍ التنفيذ...' : productActionConfirmation.action === 'HIDE' ? 'تأكيد الإخفاء' : 'تأكيد الإيقاف'}
              </button>
            </div>
          </div>
        </div>
      )}

      {showHiddenProducts && (
        <div className="modal-backdrop" onClick={() => setShowHiddenProducts(false)}>
          <div className="modal-card" style={{ width: 'min(900px, 96vw)' }} onClick={(e) => e.stopPropagation()}>
            <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
              <h3 style={{ marginTop: 0 }}>🔒 المنتجات المخفية</h3>
              <button className="btn btn-secondary" onClick={() => setShowHiddenProducts(false)}>إغلاق</button>
            </div>
            <p className="muted">الأصناف هنا لا تظهر في إدارة الأصناف أو دليل المنتجات، لكنها تظل متاحة في شاشة البيع والبحث بالاسم والباركود.</p>
            <div className="table-wrap">
              <table>
                <thead><tr><th>الصنف</th><th>الباركود</th><th>سعر العلبة</th><th>الرصيد</th><th>إجراء</th></tr></thead>
                <tbody>{hiddenProducts.map((p) => <tr key={p.id}>
                  <td>{p.nameAr}</td><td>{p.barcode}</td><td>{formatSdg(p.priceBoxSdg)}</td>
                  <td>{(p.availableBase / Math.max(1, p.stripsPerBox)).toFixed(2)} علبة</td>
                  <td><button className="btn btn-success" onClick={async () => {
                    try { await window.alkurdiApi.invoke('products:setHidden', { id: p.id, hidden: false });
                      setHiddenProducts((old) => old.filter((x) => x.id !== p.id)); await loadAll(); notify(`تم إظهار ${p.nameAr} في إدارة الأصناف`);
                    } catch (err: any) { notify(err?.message || 'تعذر إظهار الصنف'); }
                  }}>إظهار في الإدارة</button></td>
                </tr>)}
                {hiddenProducts.length === 0 && <tr><td colSpan={5}>لا توجد أصناف مخفية حالياً.</td></tr>}</tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {tab === 'DEBTS' && (
        <div className="card">
          <h3 style={{ marginTop: 0 }}>📒 دفتر ديون العملاء المركزي</h3>
          <div className="table-wrap">
            <table>
              <thead><tr><th>الكود</th><th>اسم العميل</th><th>الهاتف</th><th>حد الائتمان</th><th>المديونية القائمة</th></tr></thead>
              <tbody>
                {customers.map((c) => (
                  <tr key={c.id}>
                    <td><span className="badge">{c.code}</span></td>
                    <td><strong>{c.name}</strong></td>
                    <td>{c.phone || '—'}</td>
                    <td>{formatSdg(c.creditLimitSdg)}</td>
                    <td><strong style={{ color: c.balanceSdg > 0 ? '#a92f3c' : '#287451' }}>{formatSdg(c.balanceSdg)}</strong></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {tab === 'RETURNS' && (
        <div className="card">
          <h3 style={{ marginTop: 0 }}>↩️ سجل المرتجعات وإدارة الفواتير الأخيرة</h3>
          <div className="table-wrap" style={{ maxHeight: 280 }}>
            <table>
              <thead><tr><th>رقم الفاتورة</th><th>الموظف</th><th>الصافي</th><th>الحالة</th><th>إجراء</th></tr></thead>
              <tbody>
                {recentSales.map((s) => (
                  <tr key={s.id}>
                    <td><strong>{s.invoiceNumber}</strong></td>
                    <td>{s.cashierName}</td>
                    <td>{formatSdg(s.finalTotalSdg)}</td>
                    <td>{s.isReturned ? <span className="badge badge-danger">مرتجع</span> : <span className="badge badge-success">مكتملة</span>}</td>
                    <td>
                      {!s.isReturned && s.items && s.items.length > 0 && retSaleId !== s.id && (
                        <button
                          className="btn btn-secondary"
                          onClick={() => {
                            setRetSaleId(s.id);
                            setRetItemIdx(0);
                            const it0 = s.items![0];
                            setRetQty(1);
                            setRetUnitTier(it0.unitTier || 'BOX');
                            setRetCondition('RESTOCK');
                          }}
                        >
                          إرجاع للمخزون
                        </button>
                      )}
                      {!s.isReturned && s.items && retSaleId === s.id && (
                        <div className="grid" style={{ gap: 4, minWidth: 250 }}>
                          <select
                            className="input"
                            value={retItemIdx}
                            onChange={(e) => {
                              const idx = Number(e.target.value);
                              setRetItemIdx(idx);
                              const it = s.items![idx];
                              setRetQty(1);
                              setRetUnitTier(it.unitTier || 'BOX');
                            }}
                          >
                            {s.items.map((it, idx) => {
                              const ret = it.quantityBase - (it.returnedQtyBase || 0);
                              return (
                                <option key={it.id} value={idx} disabled={ret <= 0}>
                                  {it.productNameAr} — متاح {ret} شريط
                                </option>
                              );
                            })}
                          </select>
                          <select className="input" value={retUnitTier} onChange={(e) => { setRetUnitTier(e.target.value as 'BOX' | 'STRIP'); setRetQty(1); }}>
                            <option value="BOX">الكمية بالعلبة</option>
                            <option value="STRIP">الكمية بالشريط</option>
                          </select>
                          <input
                            className="input"
                            type="number"
                            min={1}
                            step={1}
                            max={Math.max(1, s.items[retItemIdx] ? Math.floor((s.items[retItemIdx].quantityBase - (s.items[retItemIdx].returnedQtyBase || 0)) / (retUnitTier === 'BOX' ? Math.max(1, s.items[retItemIdx].stripsPerBoxAtSale || 1) : 1)) : 1)}
                            value={retQty}
                            onChange={(e) => setRetQty(e.target.value === '' ? 0 : Number(e.target.value))}
                            placeholder="الكمية المرتجعة"
                          />
                          <select
                            className="input"
                            value={retCondition}
                            onChange={(e) => setRetCondition(e.target.value as 'RESTOCK' | 'DAMAGED')}
                          >
                            <option value="RESTOCK">سليم — إعادة للمخزون</option>
                            <option value="DAMAGED">تالف — بدون إعادة</option>
                          </select>
                          <div style={{ display: 'flex', gap: 6 }}>
                            <button
                              className="btn btn-danger"
                              onClick={async () => {
                                const it = s.items![retItemIdx];
                                if (!it) return;
                                const multiplier = retUnitTier === 'BOX' ? Math.max(1, it.stripsPerBoxAtSale || 1) : 1;
                                const maxUnits = Math.floor((it.quantityBase - (it.returnedQtyBase || 0)) / multiplier);
                                const qty = Math.floor(Number(retQty || 0));
                                if (!Number.isSafeInteger(qty) || qty <= 0 || qty > maxUnits) {
                                  notify(`الكمية غير صحيحة. المتاح ${maxUnits} ${retUnitTier === 'BOX' ? 'علبة' : 'شريط'}`);
                                  return;
                                }
                                // Refund is calculated from the exact paid invoice line value.
                                try {
                                  await window.alkurdiApi.invoke('returns:process', {
                                    saleId: s.id,
                                    saleItemId: it.id,
                                    productId: it.productId,
                                    quantity: qty,
                                    unitTier: retUnitTier,
                                    condition: retCondition,
                                    reason: retCondition === 'RESTOCK' ? 'مرتجع وإعادة للمخزون' : 'مرتجع تالف',
                                  });
                                  sound.playSuccess();
                                  setRetSaleId(null);
                                  await loadAll();
                                  notify('✅ تم تسجيل المرتجع');
                                } catch (err: any) {
                                  sound.playError();
                                  notify(err?.message || 'تعذر تسجيل المرتجع');
                                }
                              }}
                            >
                              تأكيد الإرجاع
                            </button>
                            <button className="btn" onClick={() => setRetSaleId(null)}>
                              إلغاء
                            </button>
                          </div>
                        </div>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {tab === 'STOCKTAKE' && (
        <div className="card grid stocktake-workspace">
          <h3 style={{ marginTop: 0 }}>📋 تسوية الجرد الفعلي للمخزون</h3>
          <select className="select" value={stocktakeProductId} onChange={(e) => {
            setStocktakeProductId(Number(e.target.value));
            setStocktakeCountedBoxes('');
            setStocktakeCountedStrips('');
            setStocktakeBoxesHintVisible(true);
            setStocktakeStripsHintVisible(true);
            setStocktakeReason('جرد فعلي دوري');
            setStocktakeBatchNumber('');
            setStocktakeExpiryDate('');
            setStocktakePurchasePriceStripSdg('');
          }}>
            <option value={0}>— اختر الصنف المراد جرده —</option>
            {allProducts.map((p) => <option key={p.id} value={p.id}>{p.nameAr}</option>)}
          </select>

          {selectedStocktakeProduct && (
            <>
              <section className="stocktake-section" aria-label="الرصيد المسجل في النظام">
                <div className="stocktake-section-heading">
                  <strong>الرصيد المسجل في النظام</strong>
                  <span>بيانات للعرض فقط — لا تكتب فيها</span>
                </div>
                <div className="stocktake-quantity-grid">
                  <div className="stocktake-quantity-card">
                    <small>عدد العلب المسجلة</small>
                    <strong>{stocktakeSystemBoxes.toLocaleString('en-US')}</strong>
                    <span>علبة</span>
                  </div>
                  <div className="stocktake-quantity-card">
                    <small>عدد الأشرطة المسجلة</small>
                    <strong>{stocktakeSystemStrips.toLocaleString('en-US')}</strong>
                    <span>شريط</span>
                  </div>
                </div>
                <div className="stocktake-system-note">
                  {selectedStocktakeProduct.nameAr} — العلبة الواحدة تحتوي {stocktakeStripsPerBox} شريط.
                  إجمالي رصيد النظام: {stocktakeSystemBase.toLocaleString('en-US')} شريط، ويشمل الكميات المنتهية.
                </div>
              </section>

              <section className="stocktake-section" aria-label="الجرد الفعلي">
                <div className="stocktake-section-heading">
                  <strong>الجرد الفعلي</strong>
                  <span>أدخل ما وجدته عند العد فقط</span>
                </div>
                <div className="stocktake-input-grid">
                  <label className="stocktake-field">
                    <span>عدد العلب الفعلية</span>
                    <input className="input stocktake-number-input" type="number" min={0} step={1} inputMode="numeric" aria-label="عدد العلب الفعلية" placeholder={stocktakeBoxesHintVisible ? 'العلب التي وجدتها فعلياً' : ''} value={stocktakeCountedBoxes} onFocus={() => setStocktakeBoxesHintVisible(false)} onBlur={(e) => setStocktakeBoxesHintVisible(e.currentTarget.value === '')} onChange={(e) => { const value = e.target.value; setStocktakeCountedBoxes(value); setStocktakeBoxesHintVisible(value === ''); }} />
                  </label>
                  <label className="stocktake-field">
                    <span>عدد الأشرطة الفعلية الإضافية</span>
                    <input className="input stocktake-number-input" type="number" min={0} step={1} inputMode="numeric" aria-label="عدد الأشرطة الفعلية الإضافية" placeholder={stocktakeStripsHintVisible ? 'الأشرطة المنفصلة خارج العلب' : ''} value={stocktakeCountedStrips} onFocus={() => setStocktakeStripsHintVisible(false)} onBlur={(e) => setStocktakeStripsHintVisible(e.currentTarget.value === '')} onChange={(e) => { const value = e.target.value; setStocktakeCountedStrips(value); setStocktakeStripsHintVisible(value === ''); }} />
                    <small>لا تحسب الأشرطة الموجودة داخل العلب مرة أخرى.</small>
                  </label>
                </div>
                <div className="stocktake-preview" aria-live="polite">
                  <strong>معاينة الجرد الذي أدخلته</strong>
                  <span>{stocktakeCountedBoxes.trim() === '' ? '—' : Number(stocktakeCountedBoxes).toLocaleString('en-US')} علبة + {stocktakeCountedStrips.trim() === '' ? '—' : Number(stocktakeCountedStrips).toLocaleString('en-US')} شريط إضافي</span>
                  <small>الإجمالي المكافئ: {stocktakeCountedBasePreview.toLocaleString('en-US')} شريط</small>
                </div>
              </section>
            </>
          )}

          <div className="grid grid-2">
            <input className="input" placeholder="سبب التسوية (اختياري)" value={stocktakeReason} onChange={(e) => setStocktakeReason(e.target.value)} />
            <input className="input" placeholder="رقم تشغيلة الزيادة (عند وجود فائض)" value={stocktakeBatchNumber} onChange={(e) => setStocktakeBatchNumber(e.target.value)} />
            <label className="stocktake-field">
              <span>تاريخ صلاحية تشغيلة الزيادة (عند وجود فائض)</span>
              <input className="input" type="date" aria-label="تاريخ صلاحية تشغيلة الزيادة" value={stocktakeExpiryDate} onChange={(e) => setStocktakeExpiryDate(e.target.value)} />
            </label>
            <label className="stocktake-field">
              <span>تكلفة شراء الشريط عند وجود فائض (ج.س)</span>
              <input className="input" type="number" min={0} step={1} inputMode="numeric" placeholder="تكلفة الشريط بالجنيه" value={stocktakePurchasePriceStripSdg} onChange={(e) => setStocktakePurchasePriceStripSdg(e.target.value)} />
            </label>
          </div>
          <button
            className="btn"
            disabled={!selectedStocktakeProduct}
            onClick={async () => {
              const p = allProducts.find((x) => x.id === stocktakeProductId);
              const boxesText = stocktakeCountedBoxes.trim();
              const stripsText = stocktakeCountedStrips.trim();
              if (!p) return notify('يرجى اختيار الصنف أولاً');
              if (boxesText === '' && stripsText === '') return notify('أدخل عدد العلب الفعلية أو الأشرطة الإضافية على الأقل');
              const countedBoxes = boxesText === '' ? 0 : Number(boxesText);
              const countedStrips = stripsText === '' ? 0 : Number(stripsText);
              const purchasePriceStrip = stocktakePurchasePriceStripSdg.trim() === '' ? undefined : Number(stocktakePurchasePriceStripSdg);
              if (!Number.isSafeInteger(countedBoxes) || countedBoxes < 0) return notify('أدخل عدد العلب الفعلية كرقم صحيح غير سالب');
              if (!Number.isSafeInteger(countedStrips) || countedStrips < 0) return notify('أدخل عدد الأشرطة الإضافية كرقم صحيح غير سالب');
              if (purchasePriceStrip !== undefined && (!Number.isSafeInteger(purchasePriceStrip) || purchasePriceStrip < 0)) return notify('تكلفة شراء الشريط إن أُدخلت يجب أن تكون رقماً صحيحاً غير سالب');
              if (!Number.isSafeInteger(p.stripsPerBox) || p.stripsPerBox < 1) return notify('إعداد عدد الأشرطة في العلبة لهذا الصنف غير صحيح؛ راجع بيانات الصنف أولاً');
              const countedBase = countedBoxes * p.stripsPerBox + countedStrips;
              if (!Number.isSafeInteger(countedBase)) return notify('إجمالي كمية الجرد أكبر من الحد المسموح');
              try {
                await window.alkurdiApi.invoke('stocktake:apply', [{
                  productId: p.id,
                  countedBase,
                  reason: stocktakeReason,
                  batchNumber: stocktakeBatchNumber.trim(),
                  expiryDate: stocktakeExpiryDate,
                  purchasePriceBaseSdg: purchasePriceStrip === undefined ? undefined : Math.round(purchasePriceStrip),
                }]);
                sound.playSuccess();
                await loadAll();
                setStocktakeCountedBoxes('');
                setStocktakeCountedStrips('');
                setStocktakeBoxesHintVisible(true);
                setStocktakeStripsHintVisible(true);
                setStocktakeBatchNumber('');
                setStocktakeExpiryDate('');
                setStocktakePurchasePriceStripSdg('');
                notify('✅ تم اعتماد تسوية الجرد الفعلي');
              } catch (err: any) {
                sound.playError();
                notify(err?.message || 'تعذر اعتماد تسوية الجرد');
              }
            }}
          >
            اعتماد تسوية الجرد
          </button>
        </div>
      )}
      {tab === 'ARCHIVE' && (
        <div className="card grid">
          <h3 style={{ marginTop: 0 }}>🗄️ الأرشفة المالية الشهرية</h3>
          <div className="row">
            <input className="input" style={{ maxWidth: 220 }} placeholder="YYYY-MM" value={archiveMonthKey} onChange={(e) => setArchiveMonthKey(e.target.value)} />
            <button className="btn" onClick={async () => {
              try {
                await window.alkurdiApi.invoke('archives:create', archiveMonthKey);
                await loadAll();
                notify('✅ تمت أرشفة الشهر');
              } catch (err: any) {
                notify(err?.message || 'تعذر أرشفة الشهر');
              }
            }}>أرشفة الشهر</button>
          </div>
          <div className="table-wrap">
            <table>
              <thead><tr><th>الشهر</th><th>الفواتير</th><th>صافي المبيعات</th><th>الربح المحقق قبل مصروفات التشغيل</th><th>تاريخ الأرشفة</th></tr></thead>
              <tbody>
                {archives.map((a) => (
                  <tr key={a.id}>
                    <td><strong>{a.monthKey}</strong></td><td>{a.salesCount}</td>
                    <td>{formatSdg(a.netRevenueSdg)}</td><td>{formatSdg(a.netProfitSdg)}</td>
                    <td>{new Date(a.archivedAt).toLocaleDateString('ar-SD')}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {tab === 'AUDIT' && (
        <div className="card grid">
          <div className="row-wrap" style={{ justifyContent: 'space-between' }}>
            <h3 style={{ margin: 0 }}>🛡️ سجل التدقيق الأمني المتسلسل (غير قابل للتعديل)</h3>
            <button
              className="btn btn-secondary"
              onClick={async () => {
                try {
                  const res = await window.alkurdiApi.invoke<{ valid: boolean; messageAr: string }>('audit:verify');
                  setAuditVerificationMsg(`${res.valid ? '✅' : '❌'} ${res.messageAr}`);
                  notify(res.messageAr);
                } catch (err: any) {
                  setAuditVerificationMsg('❌ تعذر فحص سلسلة التدقيق');
                  notify(err?.message || 'تعذر فحص سلسلة التدقيق');
                }
              }}
            >
              🔍 فحص سلامة سلسلة التدقيق التشفيرية
            </button>
          </div>
          {auditVerificationMsg && (
            <div className="badge badge-success" style={{ padding: 10 }}>
              {auditVerificationMsg}
            </div>
          )}
          <div className="table-wrap" style={{ maxHeight: '60vh' }}>
            <table>
              <thead><tr><th>التوقيت</th><th>الحدث</th><th>المنفذ</th><th>التفاصيل</th><th>البصمة التشفيرية</th></tr></thead>
              <tbody>
                {auditLogs.map((log) => (
                  <tr key={log.id}>
                    <td>{new Date(log.timestamp).toLocaleString('ar-SD')}</td>
                    <td><span className="badge">{log.action}</span></td>
                    <td>{log.actor}</td>
                    <td>{log.details}</td>
                    <td style={{ fontFamily: 'monospace', fontSize: '.75rem' }}>{log.entryHash}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {tab === 'BACKUPS' && (
        <div className="card grid">
          <div className="row-wrap" style={{ justifyContent: 'space-between' }}>
            <h3 style={{ margin: 0 }}>💾 النسخ الاحتياطي التلقائي والاستعادة الآمنة عبر الأجهزة</h3>
            <div className="row-wrap">
              <button className="btn btn-success" onClick={async () => {
                try {
                  await window.alkurdiApi.invoke('backup:create');
                  await loadAll();
                  notify('✅ تم إنشاء نسخة احتياطية فورية');
                } catch (err: any) {
                  notify(err?.message || 'تعذر إنشاء النسخة الاحتياطية');
                }
              }}>+ إنشاء نسخة احتياطية محلية</button>
            </div>
          </div>

          <div style={{ padding: 14, borderRadius: 14, background: '#F5ECDC' }} className="grid">
            <strong>🔐 التصدير والاسترداد الخارجي القابل للنقل (فلاشة USB / جهاز جديد عند الطوارئ)</strong>
            <small style={{ color: '#5B1B22' }}>
              أدخل كلمة مرور لتشفير النسخة المصدّرة (مثل كلمة مرور المدير) لتتمكن من استعادتها على أي جهاز آخر حتى في حال تعطل القرص الصلب بالكامل:
            </small>
            <div className="row-wrap">
              <input
                className="input"
                style={{ maxWidth: 320 }}
                type="password"
                placeholder="كلمة مرور تشفير / فك تشفير النسخة الخارجية..."
                value={backupPassphrase}
                onChange={(e) => setBackupPassphrase(e.target.value)}
              />
              <button
                className="btn btn-gold"
                onClick={async () => {
                  if (backupPassphrase.trim() && backupPassphrase.trim().length < 4) {
                    sound.playError();
                    return notify('كلمة مرور التشفير يجب ألا تقل عن 4 خانات');
                  }
                  try {
                    const exp = await window.alkurdiApi.invoke('backup:exportExternal', backupPassphrase.trim() || undefined);
                    if (exp) {
                      sound.playSuccess();
                      await loadAll();
                      notify('✅ تم تصدير النسخة الاحتياطية المشفرة بنجاح');
                    }
                  } catch (err: any) {
                    sound.playError();
                    notify(err?.message || 'فشل تصدير النسخة الاحتياطية');
                  }
                }}
              >
                📤 تصدير نسخة مشفرة إلى USB
              </button>
              <button className="btn btn-secondary" onClick={() => setPendingRestore({ kind: 'EXTERNAL' })}>
                📂 استعادة من ملف خارجي
              </button>
            </div>
          </div>

          <div className="table-wrap">
            <table>
              <thead><tr><th>اسم الملف</th><th>الحجم</th><th>التاريخ</th><th>استعادة</th></tr></thead>
              <tbody>
                {backups.map((b) => (
                  <tr key={b.filePath}>
                    <td><strong>{b.fileName}</strong></td>
                    <td>{(b.sizeBytes / 1024).toFixed(1)} KB</td>
                    <td>{new Date(b.createdAt).toLocaleString('ar-SD')}</td>
                    <td>
                      <button className="btn btn-secondary" onClick={() => setPendingRestore({ kind: 'LOCAL', filePath: b.filePath, fileName: b.fileName })}>
                        استعادة
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {tab === 'SETTINGS' && (
        <div className="grid grid-2" style={{ alignItems: 'start' }}>
          <form
            onSubmit={async (e) => {
              e.preventDefault();
              const updated = await window.alkurdiApi.invoke<PharmacySettings>('settings:update', formSettings);
              onSettingsChanged(updated);
              sound.playSuccess();
              notify('✅ تم حفظ إعدادات الصيدلية');
            }}
            className="card grid"
          >
            <h3 style={{ marginTop: 0 }}>⚙️ إعدادات الصيدلية والفواتير</h3>
            <input className="input" placeholder="اسم الصيدلية" value={formSettings.pharmacyName} onChange={(e) => setFormSettings({ ...formSettings, pharmacyName: e.target.value })} />
            <input className="input" placeholder="العنوان" value={formSettings.address} onChange={(e) => setFormSettings({ ...formSettings, address: e.target.value })} />
            <input className="input" placeholder="الهاتف" value={formSettings.phone} onChange={(e) => setFormSettings({ ...formSettings, phone: e.target.value })} />
            <input className="input" type="number" placeholder="أقصى نسبة خصم للكاشير (%)" value={formSettings.maxCashierDiscountPercent} onChange={(e) => setFormSettings({ ...formSettings, maxCashierDiscountPercent: Number(e.target.value) })} />
            <button type="submit" className="btn">حفظ الإعدادات</button>
          </form>

          <form
            onSubmit={async (e) => {
              e.preventDefault();
              try {
                await window.alkurdiApi.invoke('auth:changePassword', currPass, newPass);
                sound.playSuccess();
                setCurrPass('');
                setNewPass('');
                notify('✅ تم تغيير كلمة مرور المدير');
              } catch (err: any) {
                sound.playError();
                notify(err?.message || 'كلمة المرور الحالية غير صحيحة');
              }
            }}
            className="card grid"
          >
            <h3 style={{ marginTop: 0 }}>🔑 تغيير كلمة مرور المدير</h3>
            <input className="input" type="password" placeholder="كلمة المرور الحالية" value={currPass} onChange={(e) => setCurrPass(e.target.value)} required />
            <input className="input" type="password" placeholder="كلمة المرور الجديدة (6 خانات فأكثر)" value={newPass} onChange={(e) => setNewPass(e.target.value)} required />
            <button type="submit" className="btn">تحديث كلمة المرور</button>
          </form>
        </div>
      )}
      </div>
      {pendingRestore && (
        <div className="modal-backdrop" role="presentation" onMouseDown={(e) => { if (e.target === e.currentTarget) setPendingRestore(null); }}>
          <div className="modal card grid" role="dialog" aria-modal="true" aria-labelledby="restore-confirm-title" style={{ maxWidth: 480 }}>
            <h3 id="restore-confirm-title">تأكيد استعادة النسخة الاحتياطية</h3>
            <p>الاستعادة ستستبدل قاعدة البيانات الحالية ببيانات النسخة المحددة. سيتم أخذ نسخة احتياطية تلقائية من الحالة الحالية قبل الاستبدال.</p>
            {pendingRestore.kind === 'LOCAL' && <strong>{pendingRestore.fileName}</strong>}
            <div className="row" style={{ justifyContent: 'flex-end' }}>
              <button className="btn btn-secondary" onClick={() => setPendingRestore(null)}>إلغاء</button>
              <button className="btn btn-danger" onClick={async () => {
                const requested = pendingRestore;
                setPendingRestore(null);
                try {
                  const ok = requested.kind === 'EXTERNAL'
                    ? await window.alkurdiApi.invoke('backup:pickAndRestore', backupPassphrase.trim() || undefined)
                    : await window.alkurdiApi.invoke('backup:restore', requested.filePath, backupPassphrase.trim() || undefined);
                  if (ok) { sound.playSuccess(); await loadAll(); notify('✅ تمت استعادة قاعدة البيانات بنجاح'); }
                } catch (err: any) { sound.playError(); notify(err?.message || 'فشل استعادة النسخة الاحتياطية'); }
              }}>تأكيد الاستعادة</button>
            </div>
          </div>
        </div>
      )}
      </main>
    </div>
  );
};
