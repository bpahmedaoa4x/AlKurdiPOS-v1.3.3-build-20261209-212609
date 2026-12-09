import type { BatchRecord, CartLine, SplitPaymentInput, UnitTier } from './types';


/** Advance one hidden five-tap control; callers keep independent state per point. */
export function recordSecretTap(
  current: { count: number; lastAt: number },
  now: number,
  maxGapMs = 750,
  requiredTaps = 5
): { count: number; lastAt: number; triggered: boolean } {
  const count = current.lastAt > 0 && now - current.lastAt <= maxGapMs ? current.count + 1 : 1;
  if (count >= requiredTaps) return { count: 0, lastAt: 0, triggered: true };
  return { count, lastAt: now, triggered: false };
}

/** Keep one cashier catalog: ordinary products first, hidden products last. */
export function sortCashierProducts<T extends { id: number; nameAr: string; isHidden?: boolean }>(products: T[]): T[] {
  return [...products].sort((a, b) => Number(Boolean(a.isHidden)) - Number(Boolean(b.isHidden)) ||
    a.nameAr.localeCompare(b.nameAr, 'ar') || a.id - b.id);
}

export function deriveUnitPrices(
  priceBoxSdg: number,
  stripsPerBox: number
): { priceBoxSdg: number; priceStripSdg: number } {
  const safeBox = Math.round(Number(priceBoxSdg) || 0);
  const safeStrips = Math.max(1, Math.round(Number(stripsPerBox) || 1));
  if (safeBox <= 0) throw new Error('سعر بيع العلبة يجب أن يكون أكبر من صفر.');
  const priceStripSdg = Math.max(1, Math.round(safeBox / safeStrips));
  return { priceBoxSdg: safeBox, priceStripSdg };
}

/** Resolve optional box/strip prices without making either one mandatory.
 * A missing side is derived only when the other side and pack size are known.
 * Zero remains the explicit "not yet priced" sentinel.
 */
export function deriveOptionalUnitPrices(
  priceBoxInput: number,
  priceStripInput: number,
  stripsPerBoxInput: number
): { priceBoxSdg: number; priceStripSdg: number } {
  const strips = Number(stripsPerBoxInput);
  if (!Number.isSafeInteger(strips) || strips < 1) {
    throw new Error('عدد الأشرطة في العلبة يجب أن يكون عدداً صحيحاً موجباً.');
  }
  let priceBoxSdg = Number.isFinite(Number(priceBoxInput)) ? Math.max(0, Math.round(Number(priceBoxInput))) : 0;
  let priceStripSdg = Number.isFinite(Number(priceStripInput)) ? Math.max(0, Math.round(Number(priceStripInput))) : 0;
  if (priceBoxSdg > 0 && priceStripSdg <= 0) {
    priceStripSdg = Math.max(1, Math.round(priceBoxSdg / strips));
  } else if (priceStripSdg > 0 && priceBoxSdg <= 0) {
    priceBoxSdg = priceStripSdg * strips;
  }
  return { priceBoxSdg, priceStripSdg };
}

/** Resolve prices while retaining which side was entered manually. The derived side
 * follows the manual source when its value or pack size changes.
 */
export function resolveTrackedUnitPrices(
  priceBoxInput: number,
  priceStripInput: number,
  stripsPerBoxInput: number,
  priceBoxIsManual: boolean,
  priceStripIsManual: boolean
): { priceBoxSdg: number; priceStripSdg: number } {
  const strips = Number(stripsPerBoxInput);
  if (!Number.isSafeInteger(strips) || strips < 1) {
    throw new Error('عدد الأشرطة في العلبة يجب أن يكون عدداً صحيحاً موجباً.');
  }
  let priceBoxSdg = Number.isFinite(Number(priceBoxInput)) ? Math.max(0, Math.round(Number(priceBoxInput))) : 0;
  let priceStripSdg = Number.isFinite(Number(priceStripInput)) ? Math.max(0, Math.round(Number(priceStripInput))) : 0;
  if (priceBoxIsManual && !priceStripIsManual && priceBoxSdg > 0) {
    priceStripSdg = Math.max(1, Math.round(priceBoxSdg / strips));
  } else if (priceStripIsManual && !priceBoxIsManual && priceStripSdg > 0) {
    priceBoxSdg = priceStripSdg * strips;
  } else if (!priceBoxIsManual && !priceStripIsManual) {
    priceBoxSdg = 0;
    priceStripSdg = 0;
  }
  return { priceBoxSdg, priceStripSdg };
}

/** Inventory base units are strips; a box is converted only to its strip count. */
export function toBaseQuantity(quantity: number, unitTier: UnitTier, stripsPerBox: number): number {
  const q = Math.max(0, Math.round(Number(quantity) || 0));
  const s = Math.max(1, Math.round(Number(stripsPerBox) || 1));
  return unitTier === 'BOX' ? q * s : q;
}

export function normalizeAndPromoteCartLines(lines: CartLine[]): CartLine[] {
  const grouped = new Map<number, {
    meta: CartLine;
    totalStrips: number;
    totalDiscountSdg: number;
    tierPrices: Partial<Record<UnitTier, number>>;
    manualPricePerStripSdg?: number;
  }>();

  for (const line of lines) {
    if (!Number.isSafeInteger(line.quantity) || line.quantity <= 0) continue;
    if (line.unitTier !== 'BOX' && line.unitTier !== 'STRIP') {
      throw new Error('وحدة البيع غير معروفة. الوحدات المتاحة هي العلبة والشريط فقط.');
    }
    const strips = toBaseQuantity(line.quantity, line.unitTier, line.stripsPerBox);
    const unitPrice = Math.max(0, Math.round(Number(line.unitPriceSdg) || 0));
    const catalogPrice = Math.max(0, Math.round(Number(line.unitTier === 'BOX' ? line.priceBoxSdg : line.priceStripSdg) || 0));
    const isManualPrice = unitPrice !== catalogPrice;
    const manualPricePerStripSdg = isManualPrice
      ? unitPrice / unitMultiplierBase(line.unitTier, line.stripsPerBox)
      : undefined;
    const current = grouped.get(line.productId);
    if (current) {
      current.totalStrips += strips;
      current.totalDiscountSdg += Math.round(line.discountSdg || 0);
      current.tierPrices[line.unitTier] = unitPrice;
      if (manualPricePerStripSdg !== undefined) current.manualPricePerStripSdg = manualPricePerStripSdg;
    } else {
      grouped.set(line.productId, {
        meta: line,
        totalStrips: strips,
        totalDiscountSdg: Math.round(line.discountSdg || 0),
        tierPrices: { [line.unitTier]: unitPrice },
        manualPricePerStripSdg,
      });
    }
  }

  const result: CartLine[] = [];
  for (const { meta, totalStrips, totalDiscountSdg, tierPrices, manualPricePerStripSdg } of grouped.values()) {
    const stripsPerBox = Math.max(1, Math.round(meta.stripsPerBox || 1));
    // Do not truncate a requested quantity to the available stock. Callers validate stock first.
    const boxes = Math.floor(totalStrips / stripsPerBox);
    const strips = meta.allowStripSale ? totalStrips % stripsPerBox : 0;
    if (!meta.allowStripSale && totalStrips % stripsPerBox !== 0) {
      throw new Error('بيع الشريط غير مفعّل لهذا الصنف، والكمية لا تكوّن علبة كاملة.');
    }

    let discountAssigned = false;
    const pushTier = (tier: UnitTier, quantity: number, catalogPrice: number) => {
      if (quantity <= 0) return;
      const preservedPrice = tierPrices[tier];
      const multiplier = unitMultiplierBase(tier, stripsPerBox);
      const fallbackPrice = manualPricePerStripSdg === undefined
        ? catalogPrice
        : Math.max(0, Math.round(manualPricePerStripSdg * multiplier));
      result.push({
        ...meta,
        unitTier: tier,
        quantity,
        unitPriceSdg: preservedPrice === undefined ? fallbackPrice : preservedPrice,
        discountSdg: !discountAssigned ? totalDiscountSdg : 0,
      });
      discountAssigned = true;
    };

    pushTier('BOX', boxes, meta.priceBoxSdg);
    pushTier('STRIP', strips, meta.priceStripSdg);
  }
  return result;
}

export function allocateFefoBatches(
  batches: BatchRecord[],
  requiredBase: number,
  todayIso: string
): {
  allocations: Array<{
    batchId: number;
    batchNumber: string;
    expiryDate: string;
    quantityBase: number;
    unitCostSdg: number;
  }>;
  totalCostSdg: number;
  totalCogsSdg?: number;
} {
  const validBatches = batches
    // Missing expiry is not a reason to block stock. Known dates keep FEFO priority.
    .filter((b) => b.quantityBase > 0 && (!b.expiryDate || b.expiryDate >= todayIso))
    .sort((a, b) => {
      const aUnknown = !a.expiryDate;
      const bUnknown = !b.expiryDate;
      if (aUnknown !== bUnknown) return aUnknown ? 1 : -1;
      return a.expiryDate.localeCompare(b.expiryDate) || a.id - b.id;
    });

  let remaining = requiredBase;
  let totalCostSdg = 0;
  const allocations: Array<{
    batchId: number;
    batchNumber: string;
    expiryDate: string;
    quantityBase: number;
    unitCostSdg: number;
  }> = [];

  for (const b of validBatches) {
    if (remaining <= 0) break;
    const take = Math.min(remaining, b.quantityBase);
    allocations.push({
      batchId: b.id,
      batchNumber: b.batchNumber,
      expiryDate: b.expiryDate,
      quantityBase: take,
      unitCostSdg: b.purchasePriceBaseSdg,
    });
    totalCostSdg += take * b.purchasePriceBaseSdg;
    remaining -= take;
  }

  if (remaining > 0) {
    throw new Error('الكمية المطلوبة غير متوفرة في التشغيلات الصالحة (غير المنتهية)');
  }

  return { allocations, totalCostSdg, totalCogsSdg: totalCostSdg };
}

export function validateSplitPayment(
  finalTotalSdg: number,
  payment: SplitPaymentInput,
  hasCustomer: boolean
): { valid: boolean; ok?: boolean; errorAr?: string; reasonAr?: string } {
  const cash = Math.round(Number(payment.cashSdg || 0));
  const bankak = Math.round(Number(payment.bankakSdg || 0));
  const credit = Math.round(Number(payment.creditSdg || 0));

  if (cash < 0 || bankak < 0 || credit < 0) {
    return { valid: false, ok: false, errorAr: 'لا يمكن إدخال مبالغ سالبة في الدفع', reasonAr: 'لا يمكن إدخال مبالغ سالبة في الدفع' };
  }
  // The final invoice price must contain every charge. Cash/Bankak cannot be
  // greater than the invoice total; the cashier must edit the invoice total first.
  const receivedSdg = cash + bankak;
  if (receivedSdg > Math.round(finalTotalSdg)) {
    return {
      valid: false,
      ok: false,
      errorAr: 'المبلغ المدفوع أكبر من إجمالي الفاتورة. عدّل إجمالي الفاتورة أو سعر الصنف أولاً حتى يُسجّل المبلغ ضمن المبيعات.',
    };
  }
  const requiredCreditSdg = Math.max(0, Math.round(finalTotalSdg) - receivedSdg);
  if (credit !== requiredCreditSdg) {
    return {
      valid: false,
      errorAr: `مبلغ الآجل يجب أن يساوي المتبقي بعد الكاش وبنكك (${requiredCreditSdg} ج.س).`,
    };
  }
  if (credit > 0 && !hasCustomer) {
    return { valid: false, ok: false, errorAr: 'يجب اختيار أو إضافة عميل عند وجود مبلغ آجل (مديونية)', reasonAr: 'يجب اختيار أو إضافة عميل عند وجود مبلغ آجل (مديونية)' };
  }
  return { valid: true, ok: true };
}

export function getLocalDateString(date: Date = new Date()): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function getLocalMonthString(date: Date = new Date()): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  return `${y}-${m}`;
}

export function isValidCalendarDate(isoDate: string): boolean {
  if (typeof isoDate !== 'string') return false;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate.trim());
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 2000 || year > 2100) return false;
  if (month < 1 || month > 12) return false;
  if (day < 1 || day > 31) return false;
  const dt = new Date(Date.UTC(year, month - 1, day));
  return (
    dt.getUTCFullYear() === year &&
    dt.getUTCMonth() === month - 1 &&
    dt.getUTCDate() === day
  );
}


export function normalizeArabic(text: string | null | undefined): string {
  const digits: Record<string, string> = {
    '٠': '0', '١': '1', '٢': '2', '٣': '3', '٤': '4', '٥': '5', '٦': '6', '٧': '7', '٨': '8', '٩': '9',
    '۰': '0', '۱': '1', '۲': '2', '۳': '3', '۴': '4', '۵': '5', '۶': '6', '۷': '7', '۸': '8', '۹': '9',
  };
  return String(text || '')
    .trim()
    .toLowerCase()
    .replace(/[٠-٩۰-۹]/g, (digit) => digits[digit] || digit)
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/ى/g, 'ي')
    .replace(/[\u064B-\u065Fـ]/g, '');
}

export function roundSdg(n: number): number {
  // SDG is stored and accounted for as whole pounds in this application.
  if (!Number.isFinite(n)) return 0;
  return Math.round(n);
}

export function unitMultiplierBase(tier: UnitTier, stripsPerBox: number): number {
  const spb = Math.max(1, Math.floor(Number(stripsPerBox) || 1));
  return tier === 'BOX' ? spb : 1;
}
