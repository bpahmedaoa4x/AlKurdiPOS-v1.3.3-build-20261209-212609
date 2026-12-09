import React from 'react';
import type { CustomerLedgerDetail, DebtPaymentReceiptData, PharmacySettings, SaleRecord } from '../../shared/types';
import { formatSdg, AR } from '../i18n/dict';

interface Props {
  settings: PharmacySettings;
  sale?: SaleRecord | null;
  debtReceipt?: DebtPaymentReceiptData | null;
  statement?: CustomerLedgerDetail | null;
}

export const ReceiptPrintView: React.FC<Props> = ({ settings, sale, debtReceipt, statement }) => {
  if (!sale && !debtReceipt && !statement) return null;

  return (
    <div
      className="print-only print-area receipt-80mm"
      style={{
        display: 'none',
        width: '76mm',
        maxWidth: '76mm',
        margin: '0 auto',
        padding: '0',
        fontFamily: 'Tahoma, Arial, sans-serif',
        fontSize: '12px',
        color: '#000',
        background: '#fff',
      }}
    >
      <div style={{ textAlign: 'center', borderBottom: '1px dashed #000', paddingBottom: 6, marginBottom: 6 }}>
        <h3 style={{ margin: 0, fontSize: '16px' }}>{settings.pharmacyName}</h3>
        <div>{settings.address}</div>
        <div>هاتف: {settings.phone}</div>
      </div>

      {sale && (
        <div>
          <div><strong>فاتورة مبيعات:</strong> {sale.invoiceNumber}</div>
          <div>التاريخ: {new Date(sale.createdAt).toLocaleString('ar-SD')}</div>
          <div>الصيدلاني: {sale.cashierName} ({sale.deviceName})</div>
          {sale.customerName && <div>العميل: {sale.customerName}</div>}
          <hr style={{ borderTop: '1px dashed #000' }} />
          <table style={{ width: '100%', fontSize: '11px' }}>
            <thead>
              <tr>
                <th>الصنف</th>
                <th>الكمية</th>
                <th>الإجمالي</th>
              </tr>
            </thead>
            <tbody>
              {(sale.items || []).map((it, idx) => (
                <tr key={idx}>
                  <td>{it.productNameAr} ({AR.unitTierNames[it.unitTier]})</td>
                  <td>{it.quantity}</td>
                  <td>{formatSdg(Number(it.unitPriceSdg || 0) * Number(it.quantity || 0))}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <hr style={{ borderTop: '1px dashed #000' }} />
          <div>إجمالي الأصناف: {formatSdg((sale.items || []).reduce((sum, it) => sum + Number(it.unitPriceSdg || 0) * Number(it.quantity || 0), 0))}</div>
          {Math.max(0, Number(sale.discountTotalSdg || 0) - Math.max(0, -Number(sale.invoiceAdjustmentSdg || 0))) > 0 && <div>الخصومات: {formatSdg(Math.max(0, Number(sale.discountTotalSdg || 0) - Math.max(0, -Number(sale.invoiceAdjustmentSdg || 0))))}</div>}
          {(sale.invoiceAdjustmentSdg || 0) !== 0 && <div>تعديل إجمالي الفاتورة: {(sale.invoiceAdjustmentSdg || 0) > 0 ? '+' : '−'}{formatSdg(Math.abs(sale.invoiceAdjustmentSdg || 0))}</div>}
          <div style={{ fontWeight: 'bold', fontSize: '14px' }}>الصافي المطلوب: {formatSdg(sale.finalTotalSdg)}</div>
          <div>مدفوع كاش: {formatSdg(sale.paidCashSdg)}</div>
          <div>مدفوع بنكك: {formatSdg(sale.paidBankakSdg)} {sale.bankakRef ? `(${sale.bankakRef})` : ''}</div>
          {sale.creditSdg > 0 && <div>مسجل آجل (دين): {formatSdg(sale.creditSdg)}</div>}
        </div>
      )}

      {debtReceipt && (
        <div>
          <h4 style={{ margin: '4px 0' }}>إيصال سداد مديونية: {debtReceipt.receiptNumber}</h4>
          <div>التاريخ: {new Date(debtReceipt.createdAt).toLocaleString('ar-SD')}</div>
          <div>العميل: {debtReceipt.customerName} ({debtReceipt.customerCode})</div>
          <div>المستلم: {debtReceipt.cashierName}</div>
          <hr style={{ borderTop: '1px dashed #000' }} />
          <div>الرصيد السابق: {formatSdg(debtReceipt.previousBalanceSdg)}</div>
          <div>المسدد كاش: {formatSdg(debtReceipt.cashSdg)}</div>
          <div>المسدد بنكك: {formatSdg(debtReceipt.bankakSdg)} {debtReceipt.bankakRef ? `(${debtReceipt.bankakRef})` : ''}</div>
          <div style={{ fontWeight: 'bold' }}>إجمالي المسدد: {formatSdg(debtReceipt.totalPaidSdg)}</div>
          <div style={{ fontWeight: 'bold' }}>الرصيد المتبقي: {formatSdg(debtReceipt.newBalanceSdg)}</div>
        </div>
      )}

      {statement && (
        <div>
          <h4 style={{ margin: '4px 0' }}>كشف حساب عميل: {statement.customer.name}</h4>
          <div>الكود: {statement.customer.code} | الهاتف: {statement.customer.phone}</div>
          <div style={{ fontWeight: 'bold' }}>إجمالي الرصيد المتبقي: {formatSdg(statement.customer.balanceSdg)}</div>
        </div>
      )}

      <div style={{ textAlign: 'center', borderTop: '1px dashed #000', marginTop: 8, paddingTop: 6 }}>
        {settings.receiptFooter}
      </div>
    </div>
  );
};
