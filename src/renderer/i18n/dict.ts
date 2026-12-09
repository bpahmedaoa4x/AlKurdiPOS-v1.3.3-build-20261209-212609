export const AR = {
  brandTitle: 'صيدلية الكردي',
  brandSubtitle: 'نظام المبيعات والإدارة الصيدلانية المتكامل',
  currency: 'ج.س',
  unitTierNames: {
    BOX: 'علبة',
    STRIP: 'شريط',
  },
  paymentMethodNames: {
    CASH: 'كاش (نقدي)',
    BANKAK: 'تطبيق بنكك',
    CREDIT: 'آجل (مديونية)',
    SPLIT: 'دفع مختلط',
  },
};

export function formatSdg(amount: number): string {
  return `${Math.round(amount || 0).toLocaleString('en-US')} ج.س`;
}
