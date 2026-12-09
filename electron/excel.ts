import fs from 'node:fs';
import { createHash } from 'node:crypto';
import * as XLSX from 'xlsx';
import type { ExcelImportPreview, ExcelImportRow, ProductWithStock } from '../src/shared/types';
import { deriveOptionalUnitPrices, isValidCalendarDate } from '../src/shared/domain';

if (typeof (XLSX as any).set_fs === 'function') (XLSX as any).set_fs(fs);

const MAX_EXCEL_BYTES = 10 * 1024 * 1024; // 10 MB

function firstValue(raw: Record<string, any>, keys: string[]): any {
  for (const key of keys) {
    const value = raw[key];
    if (value !== '' && value !== null && value !== undefined) return value;
  }
  return undefined;
}

function pickNum(raw: Record<string, any>, keys: string[], fallback: number): number {
  const value = firstValue(raw, keys);
  if (value === undefined) return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : Number.NaN;
}

function normalizeDateInput(raw: any): string {
  if (raw === null || raw === undefined || String(raw).trim() === '') return '';
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    const parsed = XLSX.SSF.parse_date_code(raw);
    if (parsed && parsed.y && parsed.m && parsed.d) {
      return `${String(parsed.y).padStart(4, '0')}-${String(parsed.m).padStart(2, '0')}-${String(parsed.d).padStart(2, '0')}`;
    }
  }
  const str = String(raw).trim();
  const dmy = /^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})$/.exec(str);
  if (dmy) return `${dmy[3]}-${dmy[2].padStart(2, '0')}-${dmy[1].padStart(2, '0')}`;
  const ymd = /^(\d{4})[\/\-](\d{1,2})[\/\-](\d{1,2})$/.exec(str);
  if (ymd) return `${ymd[1]}-${ymd[2].padStart(2, '0')}-${ymd[3].padStart(2, '0')}`;
  return str;
}

export function parseExcelPreview(filePath: string): ExcelImportPreview {
  if (!fs.existsSync(filePath)) throw new Error('ملف الإكسيل غير موجود.');
  if (fs.statSync(filePath).size > MAX_EXCEL_BYTES) throw new Error('حجم ملف الإكسيل يتجاوز الحد الأقصى المسموح (10 ميجابايت).');
  const wb = XLSX.read(fs.readFileSync(filePath), { type: 'buffer', cellDates: false });
  const sheetName = wb.SheetNames[0];
  if (!sheetName) return { validRows: [], errors: [{ rowNumber: 0, message: 'ملف الإكسيل لا يحتوي على أي ورقة عمل.' }] };

  const rawRows = XLSX.utils.sheet_to_json<Record<string, any>>(wb.Sheets[sheetName], { defval: '' });
  const validRows: ExcelImportRow[] = [];
  const errors: Array<{ rowNumber: number; message: string }> = [];
  const warnings: Array<{ rowNumber: number; message: string }> = [];
  const barcodeIdentity = new Map<string, string>();
  const seenBatchKeys = new Set<string>();

  rawRows.forEach((r, idx) => {
    const rowNumber = idx + 2;
    // Incomplete catalog rows are intentionally accepted; only completely blank rows are ignored.
    if (Object.values(r).every((v) => v === '' || v === null || v === undefined)) return;
    const nameAr = String(firstValue(r, ['الاسم التجاري', 'اسم الصنف', 'الاسم', 'nameAr', 'name']) ?? '').trim();
    const genericName = String(firstValue(r, ['الاسم العلمي', 'genericName', 'generic']) ?? '').trim();
    const category = String(firstValue(r, ['التصنيف', 'الفئة', 'category']) ?? '').trim();
    const suppliedBarcode = String(firstValue(r, ['الباركود', 'Barcode', 'barcode']) ?? '').trim();
    const barcode = suppliedBarcode || `AUTO-${createHash('sha256').update([rowNumber, nameAr, genericName, category].join('\u001f')).digest('hex').slice(0, 16).toUpperCase()}`;

    const rawStrips = firstValue(r, ['أشرطة بالعلبة', 'أشرطة بالصندوق', 'عدد الشرائط', 'شرائط في العلبة', 'stripsPerBox']);
    const stripsPerBoxProvided = rawStrips !== undefined;
    const stripsPerBox = stripsPerBoxProvided ? Number(rawStrips) : 1;
    const priceBoxRaw = firstValue(r, ['سعر الصندوق', 'سعر العلبة', 'سعر بيع العلبة', 'سعر بيع الصندوق', 'سعر البيع', 'priceBoxSdg', 'priceBox']);
    const priceStripRaw = firstValue(r, ['سعر الشريط', 'سعر بيع الشريط', 'priceStripSdg', 'priceStrip']);
    const priceBoxProvided = priceBoxRaw !== undefined && String(priceBoxRaw).trim() !== '';
    const priceStripProvided = priceStripRaw !== undefined && String(priceStripRaw).trim() !== '';
    const rawBoxPrice = priceBoxProvided ? Number(priceBoxRaw) : 0;
    const rawStripPrice = priceStripProvided ? Number(priceStripRaw) : 0;
    const quantity = pickNum(r, ['الكمية بالشرائط', 'إجمالي الشرائط', 'الكمية', 'الرصيد', 'initialQuantityBase', 'quantityBase'], 0);
    const purchaseCost = pickNum(r, ['تكلفة الشريط', 'تكلفة وحدة المخزون الداخلية', 'سعر الشراء', 'تكلفة الشراء', 'initialPurchasePriceBaseSdg'], 0);
    const reorderLevel = pickNum(r, ['حد إعادة الطلب', 'reorderLevelBase'], 10);
    const batchNumber = String(firstValue(r, ['رقم التشغيلة', 'التشغيلة', 'batchNumber', 'initialBatchNumber']) ?? '').trim();
    const rawExpiry = firstValue(r, ['تاريخ الصلاحية', 'الصلاحية', 'expiryDate', 'initialExpiryDate']);
    const parsedExpiry = normalizeDateInput(rawExpiry);
    const rowWarnings: string[] = [];

    if (!Number.isSafeInteger(stripsPerBox) || stripsPerBox < 1) {
      errors.push({ rowNumber, message: 'عدد الأشرطة في العلبة غير صالح؛ أدخل عدداً صحيحاً موجباً أو اتركه فارغاً لاستخدام 1.' });
      return;
    }
    if (!Number.isFinite(rawBoxPrice) || rawBoxPrice < 0 || !Number.isFinite(rawStripPrice) || rawStripPrice < 0) {
      errors.push({ rowNumber, message: 'سعر البيع إن وُجد يجب أن يكون رقماً غير سالب.' });
      return;
    }
    if (!Number.isSafeInteger(quantity) || quantity < 0 || !Number.isFinite(purchaseCost) || purchaseCost < 0 || !Number.isFinite(reorderLevel) || reorderLevel < 0) {
      errors.push({ rowNumber, message: 'الكمية أو تكلفة الشراء أو حد إعادة الطلب يحتوي على قيمة غير صالحة.' });
      return;
    }

    let expiryDate = parsedExpiry;
    if (expiryDate && !isValidCalendarDate(expiryDate)) {
      rowWarnings.push(`تاريخ الصلاحية (${expiryDate}) غير صالح وتم تركه فارغاً.`);
      expiryDate = '';
    }
    if (!nameAr) rowWarnings.push('اسم الصنف فارغ؛ تم قبول الصف كما هو.');
    if (!priceBoxProvided && !priceStripProvided) rowWarnings.push('لا يوجد سعر بيع؛ الصنف سيُستورد لكنه لن يكون جاهزاً للبيع.');
    if (quantity > 0 && !purchaseCost) rowWarnings.push('تكلفة الشراء غير معروفة؛ ستُسجل تكلفة المخزون كغير محددة.');

    const prices = deriveOptionalUnitPrices(rawBoxPrice, rawStripPrice, stripsPerBox);
    const identity = JSON.stringify([nameAr, genericName, category, stripsPerBox]);
    const previousIdentity = barcodeIdentity.get(barcode);
    if (previousIdentity && previousIdentity !== identity) {
      errors.push({ rowNumber, message: `بيانات الصنف الأساسية المرتبطة بالباركود (${barcode}) غير متطابقة بين الصفوف.` });
      return;
    }
    const batchKey = `${barcode}|${batchNumber}|${expiryDate}`;
    if (quantity > 0 && (batchNumber || expiryDate) && seenBatchKeys.has(batchKey)) {
      rowWarnings.push('تكررت بيانات التشغيلة نفسها داخل الملف؛ قد تُدمج مع التشغيلة الموجودة عند الاعتماد.');
    }
    barcodeIdentity.set(barcode, identity);
    if (quantity > 0 && (batchNumber || expiryDate)) seenBatchKeys.add(batchKey);
    warnings.push(...rowWarnings.map((message) => ({ rowNumber, message })));

    validRows.push({
      rowNumber,
      allowStripSale: true,
      nameAr,
      genericName,
      category,
      barcode,
      baseUnitNameAr: 'شريط',
      stripsPerBox,
      priceBoxSdg: prices.priceBoxSdg,
      priceStripSdg: prices.priceStripSdg,
      purchasePriceBaseSdg: Math.round(purchaseCost),
      reorderLevelBase: Math.max(0, Math.round(reorderLevel)),
      initialQuantityBase: Math.round(quantity),
      batchNumber,
      expiryDate,
      initialBatchNumber: batchNumber,
      initialExpiryDate: expiryDate,
      initialQtyBoxes: Math.max(0, Math.floor(quantity / stripsPerBox)),
      initialPurchasePriceBaseSdg: Math.round(purchaseCost),
      stripsPerBoxProvided,
      priceBoxProvided,
      priceStripProvided,
      warnings: rowWarnings,
    });
  });
  return { validRows, errors, warnings };
}

export function exportProductsToExcel(products: ProductWithStock[], targetPath: string, includeCosts = true): void {
  const rows = products.flatMap((p) => {
    const batches = p.batches.filter((b) => b.quantityBase > 0);
    const batchRows = batches.length ? batches : [null];
    return batchRows.map((batch) => ({
      'الاسم التجاري': p.nameAr,
      'الاسم العلمي': p.genericName,
      'التصنيف': p.category,
      'الباركود': p.barcode,
      'وحدة المخزون الداخلية': 'شريط',
      'أشرطة بالعلبة': p.stripsPerBox,
      'سعر الصندوق': p.priceBoxSdg || '',
      'سعر الشريط': p.priceStripSdg || '',
      'حد إعادة الطلب': p.reorderLevelBase,
      'الكمية بالشرائط': batch ? batch.quantityBase : 0,
      'رقم التشغيلة': batch?.batchNumber || '',
      'تاريخ الصلاحية': batch?.expiryDate || '',
      'تكلفة الشريط': includeCosts && batch && batch.purchasePriceBaseSdg > 0 ? batch.purchasePriceBaseSdg : '',
    }));
  });
  const ws = XLSX.utils.json_to_sheet(rows);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'الأصناف والمخزون');
  fs.writeFileSync(targetPath, XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }));
}
