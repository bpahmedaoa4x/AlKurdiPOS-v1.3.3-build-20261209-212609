// Saleable units are intentionally limited to BOX and STRIP. Inventory base quantity is measured in strips.
export type UnitTier = 'BOX' | 'STRIP';
export type SellUnitTier = 'BOX' | 'STRIP';
export type LanMode = 'STANDALONE' | 'SERVER' | 'CLIENT';

export interface LanConfig {
  pairingKey?: string;
  serverHost?: string;
  adminPassword?: string;
  mode: LanMode;
  deviceName: string;
  port: number;
  serverIp: string;
}

export interface LanPeerInfo {
  deviceId: string;
  deviceName: string;
  ip: string;
  pharmacistName: string;
  pharmacistCode: string;
  lastSeenAt: string;
}

export interface LanStatus {
  latencyMs?: number | null;
  lastError?: string | null;
  pairingKey?: string;
  config?: LanConfig;
  connectedClients?: LanPeerInfo[];
  mode: LanMode;
  deviceName: string;
  localIps: string[];
  port: number;
  serverIp: string;
  connected: boolean;
  peers: LanPeerInfo[];
  discoveredServers: Array<{ name: string; ip: string; port: number }>;
}

export interface PharmacySettings {
  pharmacyName: string;
  address: string;
  phone: string;
  receiptFooter: string;
  maxCashierDiscountPercent: number;
  nearExpiryDays: number;
  soundMuted: boolean;
  lanMode: LanMode;
  lanDeviceName: string;
  lanPort: number;
  lanServerIp: string;
  /** Write-only: accepted by settings:update to persist the LAN pairing key,
   *  never returned by settings:get (the key must not leak to the renderer). */
  lanPairingKey?: string;
}

export type UserRole = "MANAGER" | "PHARMACIST" | "CASHIER" | "AUDITOR";
export interface PharmacistAccount {
  role?: UserRole;
  sessionToken?: string;
  id: number;
  code: string;
  name: string;
  roleTitle: string;
  isActive: boolean;
  createdAt: string;
}

export interface BatchRecord {
  id: number;
  productId: number;
  batchNumber: string;
  expiryDate: string;
  purchasePriceBaseSdg: number;
  quantityBase: number;
  supplierName: string;
  receivedAt: string;
}

export interface ProductWithStock {
  id: number;
  nameAr: string;
  nameNormalized: string;
  genericName: string;
  genericNormalized: string;
  category: string;
  barcode: string;
  baseUnitNameAr: string;
  stripsPerBox: number;
  allowStripSale: boolean;
  priceBoxSdg: number;
  priceStripSdg: number;
  reorderLevelBase: number;
  maxStockLevelBase: number;
  requestCount: number;
  isActive: boolean;
  isHidden: boolean;
  availableBase: number;
  expiredBase: number;
  nearestExpiry: string | null;
  latestPurchasePriceBaseSdg: number;
  batches: BatchRecord[];
}

export interface CartLine {
  productId: number;
  nameAr: string;
  unitTier: UnitTier;
  quantity: number;
  unitPriceSdg: number;
  discountSdg: number;
  stripsPerBox: number;
  allowStripSale: boolean;
  priceBoxSdg: number;
  priceStripSdg: number;
  availableBase: number;
}

export type ProductBatch = BatchRecord;

export interface SplitPaymentInput {
  customerId?: number | null;
  cashSdg: number;
  bankakSdg: number;
  creditSdg: number;
  bankakRef?: string;
}

export interface CheckoutInput {
  sessionToken?: string;
  adminOverridePassword?: string;
  managerOverridePassword?: string;
  idempotencyKey?: string;
  pharmacistId: number;
  cashierName: string;
  deviceName?: string;
  customerId?: number;
  lines: CartLine[];
  invoiceDiscountSdg?: number;
  /** Optional exact final invoice total entered at checkout; delta is booked at invoice level. */
  invoiceFinalOverrideSdg?: number;
  payment: SplitPaymentInput;
  
  notes?: string;
}

export interface SaleItemRecord {
  returnedQtyBase?: number;
  id: number;
  saleId: number;
  productId: number;
  productNameAr: string;
  unitTier: UnitTier;
  quantity: number;
  quantityBase: number;
  stripsPerBoxAtSale: number;
  grossLineSdg: number;
  unitPriceSdg: number;
  discountSdg: number;
  /** Proportional share of invoice-level increase, internal allocation for accurate partial returns. */
  invoiceAdjustmentShareSdg?: number;
  lineTotalSdg: number;
  costTotalSdg: number;
  costKnown?: boolean;
  batchAllocations: Array<{
    batchId: number;
    batchNumber: string;
    expiryDate: string;
    quantityBase: number;
    unitCostSdg: number;
  }>;
}

export type InvoiceStatus = "ACTIVE" | "PARTIAL_RETURN" | "RETURNED";
export interface SaleRecord {
  status?: InvoiceStatus;
  shiftId?: number | null;
  id: number;
  invoiceNumber: string;
  idempotencyKey?: string;
  createdAt: string;
  pharmacistId: number;
  cashierName: string;
  deviceName: string;
  customerId?: number | null;
  customerName?: string | null;
  grossTotalSdg: number;
  discountTotalSdg: number;
  finalTotalSdg: number;
  paidCashSdg: number;
  paidBankakSdg: number;
  /** Signed invoice-wide total adjustment (positive = increase, negative = additional discount). */
  invoiceAdjustmentSdg?: number;
  creditSdg: number;
  remainingDebtSdg: number;
  bankakRef: string;
  totalCostSdg: number;
  expectedProfitSdg: number;
  actualProfitSdg: number;
  notes: string;
  isReturned: boolean;
  items?: SaleItemRecord[];
}

export interface CustomerRecord {
  id: number;
  code: string;
  name: string;
  nameNormalized: string;
  phone: string;
  notes: string;
  creditLimitSdg: number;
  balanceSdg: number;
  createdAt: string;
}

export interface DebtPaymentInput {
  idempotencyKey?: string;
  customerId: number;
  saleId?: number;
  pharmacistId: number;
  cashierName: string;
  deviceName?: string;
  cashSdg: number;
  bankakSdg: number;
  bankakRef?: string;
  notes?: string;
}

export interface DebtPaymentReceiptData {
  id: number;
  receiptNumber: string;
  customerId: number;
  customerName: string;
  customerCode: string;
  customerPhone: string;
  pharmacistId: number;
  cashierName: string;
  deviceName: string;
  cashSdg: number;
  bankakSdg: number;
  totalPaidSdg: number;
  bankakRef: string;
  previousBalanceSdg: number;
  newBalanceSdg: number;
  notes: string;
  createdAt: string;
  allocations?: Array<{ saleId: number; amountSdg: number }>;
}

export interface CustomerLedgerDetail {
  customer: CustomerRecord;
  unpaidInvoices: SaleRecord[];
  payments: DebtPaymentReceiptData[];
}

export interface HeldCartRecord {
  id: number;
  pharmacistId: number;
  cashierName: string;
  customerLabel: string;
  lines: CartLine[];
  invoiceDiscountSdg?: number;
  invoiceFinalOverrideSdg?: number | null;
  createdAt: string;
}

export interface ReturnRecord {
  id: number;
  saleItemId?: number | null;
  refundMethod?: 'CASH' | 'BANKAK' | 'CREDIT' | 'SPLIT';
  cashRefundSdg?: number;
  bankakRefundSdg?: number;
  creditReducedSdg?: number;
  costReturnedSdg?: number;
  grossReturnedSdg?: number;
  discountReturnedSdg?: number;
  actualProfitReturnedSdg?: number;
  saleId: number;
  invoiceNumber: string;
  productId: number;
  productNameAr: string;
  quantityBase: number;
  refundSdg: number;
  condition: 'RESTOCK' | 'DAMAGED';
  reason: string;
  createdAt: string;
}

export interface ArchiveSummary {
  id: number;
  monthKey: string;
  salesCount: number;
  grossRevenueSdg: number;
  totalDiscountSdg: number;
  netRevenueSdg: number;
  totalCogsSdg: number;
  netProfitSdg: number;
  expensesTotalSdg: number;
  archivedAt: string;
}

export interface AuditEntry {
  id: number;
  timestamp: string;
  action: string;
  actor: string;
  details: string;
  prevHash: string;
  entryHash: string;
}

export interface BackupFileInfo {
  fullPath?: string;
  encrypted?: boolean;
  fileName: string;
  filePath: string;
  sizeBytes: number;
  createdAt: string;
}

export interface StocktakeItemResult {
  productId: number;
  nameAr: string;
  productNameAr: string;
  systemBase: number;
  countedBase: number;
  diffBase: number;
  valueVarianceSdg: number;
  financialImpactSdg: number;
  reason: string;
}

export interface ExcelImportRow {
  allowStripSale?: boolean;
  baseUnitNameAr?: string;
  initialBatchNumber?: string;
  initialExpiryDate?: string;
  initialQtyBoxes?: number;
  initialPurchasePriceBaseSdg?: number;
  rowNumber: number;
  nameAr: string;
  genericName: string;
  category: string;
  barcode: string;
  stripsPerBox: number;
  priceBoxSdg: number;
  priceStripSdg: number;
  purchasePriceBaseSdg: number;
  reorderLevelBase: number;
  batchNumber: string;
  expiryDate: string;
  initialQuantityBase: number;
  stripsPerBoxProvided?: boolean;
  priceBoxProvided?: boolean;
  priceStripProvided?: boolean;
  warnings?: string[];
}

export interface ExcelImportPreview {
  validRows: ExcelImportRow[];
  errors: Array<{ rowNumber: number; message: string }>;
  warnings?: Array<{ rowNumber: number; message: string }>;
}

export interface AnalyticsFilter {
  dateFrom?: string;
  dateTo?: string;
  fromDate: string;
  toDate: string;
  pharmacistId?: number;
  productId?: number;
  paymentMethod?: 'ALL' | 'CASH' | 'BANKAK' | 'CREDIT' | 'SPLIT';
}

export interface AnalyticsPayload {
  grossSalesSdg: number;
  grossRevenueSdg: number;
  netRevenueSdg: number;
  actualProfitSdg: number;
  profitLostToDiscountsSdg: number;
  uncollectedProfitSdg: number;
  totalCustomerDebtSdg: number;
  totalDiscountsSdg: number;
  netSalesSdg: number;
  totalCogsSdg: number;
  expectedProfitSdg: number;
  actualCollectedProfitSdg: number;
  expensesSdg: number;
  netCashProfitSdg: number;
  cashCollectedSdg: number;
  bankakCollectedSdg: number;
  creditIssuedSdg: number;
  employeePerformance: Array<{
    pharmacistId: number;
    cashierName: string;
    pharmacistCode: string;
    salesCount: number;
    invoiceCount?: number;
    totalItemsBase?: number;
    grossSalesSdg: number;
    discountsGivenSdg: number;
    discountPercent: number;
    netSalesSdg: number;
    cogsSdg: number;
    expectedProfitSdg: number;
    actualProfitSdg: number;
    profitLostToDiscountsSdg: number;
    uncollectedProfitSdg: number;
  }>;
  filteredInvoices: SaleRecord[];
}

export interface AuditVerificationResult {
  valid: boolean;
  totalChecked: number;
  brokenAtId?: number;
  messageAr: string;
}

