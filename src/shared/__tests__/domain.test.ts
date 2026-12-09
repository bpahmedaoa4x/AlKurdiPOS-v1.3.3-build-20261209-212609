import { describe, expect, it } from 'vitest';
import { allocateFefoBatches, deriveOptionalUnitPrices, deriveUnitPrices, normalizeAndPromoteCartLines, resolveTrackedUnitPrices, validateSplitPayment } from '../domain';

describe('Al-Kurdi Pharmacy Domain Logic', () => {
  it('normalizes box and strip quantities into the supported tiers', () => {
    const lines = normalizeAndPromoteCartLines([
      {
        productId: 1,
        nameAr: 'أموكسيسيلين',
        unitTier: 'STRIP',
        quantity: 5,
        unitPriceSdg: 1000,
        discountSdg: 0,
        stripsPerBox: 2,
        allowStripSale: true,
        priceBoxSdg: 2000,
        priceStripSdg: 1000,
        availableBase: 100,
      },
    ]);
    expect(lines.find((line) => line.unitTier === 'BOX')?.quantity).toBe(2);
    expect(lines.find((line) => line.unitTier === 'STRIP')?.quantity).toBe(1);
    expect(lines.every((line) => line.unitTier === 'BOX' || line.unitTier === 'STRIP')).toBe(true);
  });

  it('accepts a partial strip balance and normalizes new box additions without losing stock', () => {
    const lines = normalizeAndPromoteCartLines([
      { productId: 3, nameAr: 'صنف رصيد جزئي', unitTier: 'STRIP', quantity: 45, unitPriceSdg: 100,
        discountSdg: 0, stripsPerBox: 3, allowStripSale: true, priceBoxSdg: 300, priceStripSdg: 100, availableBase: 100 },
      { productId: 3, nameAr: 'صنف رصيد جزئي', unitTier: 'BOX', quantity: 2, unitPriceSdg: 300,
        discountSdg: 0, stripsPerBox: 3, allowStripSale: true, priceBoxSdg: 300, priceStripSdg: 100, availableBase: 100 },
    ]);
    expect(lines.find((line) => line.unitTier === 'BOX')?.quantity).toBe(17);
    expect(lines.find((line) => line.unitTier === 'STRIP')).toBeUndefined();
    expect(lines.reduce((sum, line) => sum + line.quantity * (line.unitTier === 'BOX' ? 3 : 1), 0)).toBe(51);
  });

  it('keeps manually edited strip prices while normalizing the cart', () => {
    const lines = normalizeAndPromoteCartLines([{
      productId: 22, nameAr: 'دواء بسعر معدل', unitTier: 'STRIP', quantity: 1,
      unitPriceSdg: 1250, discountSdg: 0, stripsPerBox: 2,
      allowStripSale: true, priceBoxSdg: 2000, priceStripSdg: 1000, availableBase: 100,
    }]);
    expect(lines).toHaveLength(1);
    expect(lines[0].unitTier).toBe('STRIP');
    expect(lines[0].unitPriceSdg).toBe(1250);
  });

  it('does not create a strip sale for products where strip sale is disabled', () => {
    expect(() => normalizeAndPromoteCartLines([{
      productId: 23, nameAr: 'علبة فقط', unitTier: 'BOX', quantity: 1,
      unitPriceSdg: 2000, discountSdg: 0, stripsPerBox: 2,
      allowStripSale: false, priceBoxSdg: 2000, priceStripSdg: 1000, availableBase: 100,
    }])).not.toThrow();
  });

  it('validates split payments and requires customer on credit', () => {
    expect(validateSplitPayment(5000, { cashSdg: 2000, bankakSdg: 3000, creditSdg: 0 }, false).valid).toBe(true);
    expect(validateSplitPayment(5000, { cashSdg: 2000, bankakSdg: 2000, creditSdg: 1000 }, false).valid).toBe(false);
    expect(validateSplitPayment(5000, { cashSdg: 2000, bankakSdg: 2000, creditSdg: 1000 }, true).valid).toBe(true);
    expect(validateSplitPayment(33000, { cashSdg: 40000, bankakSdg: 0, creditSdg: 0 }, false).valid).toBe(false);
    expect(validateSplitPayment(33000, { cashSdg: 25000, bankakSdg: 5000, creditSdg: 3000 }, true).valid).toBe(true);
    expect(validateSplitPayment(33000, { cashSdg: 40000, bankakSdg: 0, creditSdg: 1 }, true).valid).toBe(false);
    expect(validateSplitPayment(33000, { cashSdg: 25000, bankakSdg: 5000, creditSdg: 2000 }, true).valid).toBe(false);
  });

  it('derives a legacy internal unit cost from box price while exposing box and strip prices', () => {
    const p = deriveUnitPrices(3000, 3);
    expect(p.priceStripSdg).toBe(1000);
  });
  it('derives either optional sale unit price from the other and pack size', () => {
    expect(deriveOptionalUnitPrices(3000, 0, 3)).toEqual({ priceBoxSdg: 3000, priceStripSdg: 1000 });
    expect(deriveOptionalUnitPrices(0, 1000, 3)).toEqual({ priceBoxSdg: 3000, priceStripSdg: 1000 });
    expect(deriveOptionalUnitPrices(0, 0, 3)).toEqual({ priceBoxSdg: 0, priceStripSdg: 0 });
  });

  it('keeps batches without an expiry date sellable after known FEFO batches', () => {
    const result = allocateFefoBatches([
      { id: 2, productId: 1, batchNumber: '', expiryDate: '', purchasePriceBaseSdg: 0, quantityBase: 5, supplierName: '', receivedAt: '' },
      { id: 1, productId: 1, batchNumber: 'KNOWN', expiryDate: '2027-01-01', purchasePriceBaseSdg: 50, quantityBase: 5, supplierName: '', receivedAt: '' },
    ], 8, '2026-12-09');
    expect(result.allocations.map((a) => a.batchId)).toEqual([1, 2]);
    expect(result.totalCostSdg).toBe(250);
  });

  it('recalculates the derived side while preserving two manual prices', () => {
    expect(resolveTrackedUnitPrices(3300, 1000, 3, true, false)).toEqual({ priceBoxSdg: 3300, priceStripSdg: 1100 });
    expect(resolveTrackedUnitPrices(3000, 1200, 3, false, true)).toEqual({ priceBoxSdg: 3600, priceStripSdg: 1200 });
    expect(resolveTrackedUnitPrices(3300, 1000, 3, true, true)).toEqual({ priceBoxSdg: 3300, priceStripSdg: 1000 });
  });
});
