import React, { useEffect, useMemo, useState } from 'react';
import type { PharmacySettings, ProductWithStock } from '../../shared/types';
import { formatSdg } from '../i18n/dict';
import { sound } from '../utils/sound';

export type PublicViewMode = 'SHORTAGES' | 'EXPIRY' | 'DIRECTORY';

interface Props {
  view: PublicViewMode;
  settings: PharmacySettings;
  onBack: () => void;
  onChangeView: (v: PublicViewMode) => void;
}

const perBox = (p: ProductWithStock) => Math.max(1, p.stripsPerBox);
const boxesText = (p: ProductWithStock) => (p.availableBase / perBox(p)).toFixed(2);
const daysUntil = (expiry: string | null): number => {
  if (!expiry) return Number.POSITIVE_INFINITY;
  return Math.ceil((new Date(`${expiry}T00:00:00`).getTime() - Date.now()) / 86_400_000);
};

const TABS: Array<{ id: PublicViewMode; label: string }> = [
  { id: 'DIRECTORY', label: '📖 دليل الأسعار والبدائل' },
  { id: 'SHORTAGES', label: '📉 النواقص وحد الطلب' },
  { id: 'EXPIRY', label: '⏳ رادار الصلاحية' },
];

export const PublicViews: React.FC<Props> = ({ view, settings, onBack, onChangeView }) => {
  const [products, setProducts] = useState<ProductWithStock[]>([]);
  const [search, setSearch] = useState('');
  const [selected, setSelected] = useState<ProductWithStock | null>(null);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    window.alkurdiApi
      .invoke<ProductWithStock[]>('products:list', view === 'DIRECTORY' ? search : '')
      .then((rows) => alive && setProducts(rows || []))
      .catch(() => alive && setProducts([]))
      .finally(() => alive && setLoading(false));
    return () => { alive = false; };
  }, [view, search]);

  const expiryScore = (p: ProductWithStock) => (p.expiredBase > 0 ? -9999 : daysUntil(p.nearestExpiry));
  const shortages = useMemo(
    () => products.filter((p) => p.availableBase <= p.reorderLevelBase).sort((a, b) => a.availableBase - b.availableBase),
    [products]
  );
  const expiryIssues = useMemo(
    () => products
      .filter((p) => p.expiredBase > 0 || daysUntil(p.nearestExpiry) <= settings.nearExpiryDays)
      .sort((a, b) => expiryScore(a) - expiryScore(b)),
    [products, settings.nearExpiryDays]
  );
  const alternatives = useMemo(() => {
    if (!selected) return [];
    const key = selected.genericNormalized || selected.genericName;
    return products.filter((p) => p.id !== selected.id && (p.genericNormalized || p.genericName) === key);
  }, [products, selected]);

  const switchTab = (v: PublicViewMode) => {
    sound.playClick();
    setSelected(null);
    setSearch('');
    onChangeView(v);
  };

  const title =
    view === 'DIRECTORY' ? 'دليل أسعار الأصناف والبدائل العلمية' :
    view === 'SHORTAGES' ? 'الأصناف الناقصة وتحت حد الطلب' :
    `رادار الصلاحية القريبة والمنتهية (خلال ${settings.nearExpiryDays} يوم)`;

  return (
    <div className="page public-page">
      <div className="watermark">الكردي</div>
      <header className="row-wrap" style={{ justifyContent: 'space-between', marginBottom: 16 }}>
        <div>
          <h2 style={{ margin: 0, color: '#3F1016' }}>{title}</h2>
          <small style={{ color: '#7D2A33' }}>عرض آمن للموظفين والجمهور · لا يعرض تكاليف الشراء أو الأرباح</small>
        </div>
        <button className="btn btn-secondary" onClick={() => { sound.playClick(); onBack(); }}>↩ الرجوع للرئيسية</button>
      </header>

      <div className="tabs" style={{ marginBottom: 16 }}>
        {TABS.map((t) => (
          <button key={t.id} className={`tab ${view === t.id ? 'active' : ''}`} onClick={() => switchTab(t.id)}>
            {t.label}
          </button>
        ))}
        {loading && <span className="badge badge-warning">جارٍ التحديث…</span>}
      </div>

      {view === 'DIRECTORY' && (
        <>
          <div className="card" style={{ marginBottom: 16 }}>
            <input
              className="input"
              data-allow-barcode="true"
              placeholder="ابحث بالاسم التجاري / العلمي / الباركود (أو امسح الباركود الليزري)"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              autoFocus
            />
          </div>
          <div className="table-wrap card" style={{ padding: 0 }}>
            <table>
              <thead>
                <tr>
                  <th>الاسم التجاري</th><th>الاسم العلمي</th><th>الباركود</th>
                  <th>سعر العلبة</th><th>سعر الشريط</th>
                  <th>الرصيد (علب)</th><th>بدائل</th>
                </tr>
              </thead>
              <tbody>
                {products.map((p) => (
                  <tr key={p.id}>
                    <td><strong>{p.nameAr}</strong></td>
                    <td>{p.genericName}</td>
                    <td>{p.barcode}</td>
                    <td>{formatSdg(p.priceBoxSdg)}</td>
                    <td>{p.allowStripSale ? formatSdg(p.priceStripSdg) : '—'}</td>
                    <td>{boxesText(p)}</td>
                    <td>
                      <button className="btn btn-secondary" onClick={() => { sound.playClick(); setSelected(p); }}>
                        عرض البدائل
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {selected && (
            <div className="card" style={{ marginTop: 16, animation: 'cardReveal .3s both' }}>
              <div className="row" style={{ justifyContent: 'space-between' }}>
                <h3 style={{ margin: 0 }}>البدائل العلمية لـ «{selected.genericName}»</h3>
                <button className="btn btn-secondary" onClick={() => setSelected(null)}>إغلاق</button>
              </div>
              {alternatives.length === 0 ? (
                <p style={{ marginBottom: 0 }}>لا توجد بدائل مسجلة بنفس الاسم العلمي حالياً.</p>
              ) : (
                <div className="row-wrap" style={{ marginTop: 12 }}>
                  {alternatives.map((a) => (
                    <span key={a.id} className="badge" style={{ padding: '9px 14px' }}>
                      {a.nameAr} · {formatSdg(a.priceBoxSdg)} · رصيد {boxesText(a)} علبة
                    </span>
                  ))}
                </div>
              )}
            </div>
          )}
        </>
      )}

      {view === 'SHORTAGES' && (
        <div className="table-wrap card" style={{ padding: 0 }}>
          <table>
            <thead><tr><th>الصنف</th><th>التصنيف</th><th>الرصيد الحالي</th><th>حد الطلب</th><th>أقرب صلاحية</th><th>الحالة</th></tr></thead>
            <tbody>
              {shortages.map((p) => (
                <tr key={p.id}>
                  <td><strong>{p.nameAr}</strong></td><td>{p.category}</td>
                  <td>{boxesText(p)} علبة</td><td>{(p.reorderLevelBase / perBox(p)).toFixed(2)} علبة</td>
                  <td>{p.nearestExpiry || '—'}</td>
                  <td>
                    <span className={`badge ${p.availableBase === 0 ? 'badge-danger' : 'badge-warning'}`}>
                      {p.availableBase === 0 ? 'نفد من المخزون' : 'تحت حد الطلب'}
                    </span>
                  </td>
                </tr>
              ))}
              {shortages.length === 0 && <tr><td colSpan={6}>✅ لا توجد نواقص مسجلة حالياً.</td></tr>}
            </tbody>
          </table>
        </div>
      )}

      {view === 'EXPIRY' && (
        <div className="table-wrap card" style={{ padding: 0 }}>
          <table>
            <thead><tr><th>الصنف</th><th>أقرب صلاحية</th><th>الأيام</th><th>كمية منتهية</th><th>التشغيلات (رقم / تاريخ / كمية)</th><th>تنبيه</th></tr></thead>
            <tbody>
              {expiryIssues.map((p) => {
                const d = daysUntil(p.nearestExpiry);
                return (
                  <tr key={p.id}>
                    <td><strong>{p.nameAr}</strong></td><td>{p.nearestExpiry || '—'}</td>
                    <td>{Number.isFinite(d) ? d : '—'}</td><td>{p.expiredBase}</td>
                    <td>
                      {p.batches.filter((b) => b.quantityBase > 0).slice(0, 3).map((b) => (
                        <div key={b.id} style={{ fontSize: '.82rem' }}>
                          {b.batchNumber} / {b.expiryDate} / {b.quantityBase}
                        </div>
                      ))}
                    </td>
                    <td>
                      <span className={`badge ${p.expiredBase > 0 ? 'badge-danger' : 'badge-warning'}`}>
                        {p.expiredBase > 0 ? 'يحتوي تشغيلة منتهية' : 'صلاحية قريبة'}
                      </span>
                    </td>
                  </tr>
                );
              })}
              {expiryIssues.length === 0 && <tr><td colSpan={6}>✅ لا توجد صلاحيات قريبة أو منتهية.</td></tr>}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
};
