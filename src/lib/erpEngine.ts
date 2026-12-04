import type {
  Account,
  CurrencyCode,
  Invoice,
  JournalEntry,
  JournalLine,
  PaymentMethod,
  PayrollItem,
  Product,
  RawMaterial,
  RecipeIngredient,
  SelectedModifier,
  StaffUser,
} from '../types/erp';

export const DEFAULT_CHART_OF_ACCOUNTS: Account[] = [
  { code: '1010', nameAr: 'الصندوق والنقدية', nameEn: 'Cash on Hand', type: 'ASSET' },
  { code: '1020', nameAr: 'البنك والبطاقات وInstaPay', nameEn: 'Bank & Card Clearing', type: 'ASSET' },
  { code: '1100', nameAr: 'العملاء (الذمم المدينة)', nameEn: 'Accounts Receivable', type: 'ASSET' },
  { code: '1200', nameAr: 'المخزون السلعي', nameEn: 'Inventory Asset', type: 'ASSET' },
  { code: '1300', nameAr: 'ضريبة القيمة المضافة — مدخلات', nameEn: 'Input VAT Recoverable', type: 'ASSET' },
  { code: '2010', nameAr: 'الموردون (الذمم الدائنة)', nameEn: 'Accounts Payable', type: 'LIABILITY' },
  { code: '2100', nameAr: 'ضريبة القيمة المضافة — مخرجات', nameEn: 'Output VAT Payable', type: 'LIABILITY' },
  { code: '3010', nameAr: 'رأس المال والأرباح المبقاة', nameEn: 'Owner Equity & Retained Earnings', type: 'EQUITY' },
  { code: '4010', nameAr: 'إيرادات المبيعات', nameEn: 'Sales Revenue', type: 'REVENUE' },
  { code: '4020', nameAr: 'مردودات المبيعات', nameEn: 'Sales Returns', type: 'REVENUE' },
  { code: '5010', nameAr: 'تكلفة البضاعة المباعة', nameEn: 'Cost of Goods Sold (COGS)', type: 'EXPENSE' },
  { code: '5100', nameAr: 'مصروفات تشغيلية', nameEn: 'Operating Expenses', type: 'EXPENSE' },
];

const PAYMENT_ACCOUNT_MAP: Record<PaymentMethod, string> = {
  CASH: '1010',
  CARD_MADA: '1020',
  INSTAPAY: '1020',
  CREDIT: '1100',
};

function safeNonNeg(n: number): number {
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function assertNonNegInt(n: number): number {
  if (!Number.isFinite(n) || n < 0) {
    throw new Error('INVALID_JOURNAL_LINE');
  }
  return Math.trunc(n);
}

// Half-up integer rounding in basis points (10000 = 100%).
export function calcVatMinor(taxableMinor: number, vatBps: number): number {
  if (!Number.isFinite(taxableMinor) || !Number.isFinite(vatBps) || taxableMinor <= 0 || vatBps <= 0) {
    return 0;
  }
  return Math.floor((taxableMinor * vatBps + 5000) / 10000);
}

export function allocateDiscount(totalDiscountMinor: number, lineWeights: number[]): number[] {
  if (!Number.isFinite(totalDiscountMinor)) {
    throw new Error('DISCOUNT_EXCEEDS_SUBTOTAL');
  }
  const total = Math.trunc(totalDiscountMinor);
  const clean = lineWeights.map((w) => (Number.isFinite(w) ? Math.max(0, Math.trunc(w)) : 0));
  const denom = clean.reduce((sum, w) => sum + w, 0);
  if (total < 0 || total > denom) {
    throw new Error('DISCOUNT_EXCEEDS_SUBTOTAL');
  }
  if (total === 0) return clean.map(() => 0);
  if (denom <= 0) throw new Error('DISCOUNT_EXCEEDS_SUBTOTAL');

  const allocations = clean.map((w) => Math.floor((total * w) / denom));
  const remainder = total - allocations.reduce((s, a) => s + a, 0);
  const indices = clean
    .map((w, idx) => ({ idx, rem: (total * w) % denom }))
    .sort((a, b) => b.rem - a.rem);

  for (let i = 0; i < remainder; i++) {
    allocations[indices[i].idx] += 1;
  }
  return allocations;
}

interface CartTotalsInput {
  items: Array<{
    qty: number;
    unitPriceMinor: number;
    lineDiscountMinor?: number;
  }>;
  cartDiscountMinor?: number;
  vatBps: number;
}

interface CartTotalsResult {
  grossSubtotalMinor: number;
  lineDiscountsMinor: number;
  cartDiscountMinor: number;
  totalDiscountMinor: number;
  taxableMinor: number;
  vatMinor: number;
  grandTotalMinor: number;
}

export function computeCartTotals(input: CartTotalsInput): CartTotalsResult {
  let grossSubtotalMinor = 0;
  let lineDiscountsMinor = 0;
  for (const item of input.items) {
    const qty = safeNonNeg(item.qty);
    const unitPrice = safeNonNeg(item.unitPriceMinor);
    const gross = Math.round(unitPrice * qty);
    const lineDisc = Math.min(gross, Math.trunc(safeNonNeg(item.lineDiscountMinor ?? 0)));
    grossSubtotalMinor += gross;
    lineDiscountsMinor += lineDisc;
  }
  const afterLineDiscounts = Math.max(0, grossSubtotalMinor - lineDiscountsMinor);
  const cartDiscountMinor = Math.min(
    afterLineDiscounts,
    Math.trunc(safeNonNeg(input.cartDiscountMinor ?? 0))
  );
  const totalDiscountMinor = lineDiscountsMinor + cartDiscountMinor;
  const taxableMinor = Math.max(0, grossSubtotalMinor - totalDiscountMinor);
  const vatMinor = calcVatMinor(taxableMinor, input.vatBps);
  const grandTotalMinor = taxableMinor + vatMinor;

  return {
    grossSubtotalMinor,
    lineDiscountsMinor,
    cartDiscountMinor,
    totalDiscountMinor,
    taxableMinor,
    vatMinor,
    grandTotalMinor,
  };
}

export function calcWeightedAverageCost(
  currentQty: number,
  currentCostMinor: number,
  receivedQty: number,
  receivedUnitCostMinor: number
): number {
  const safeCurrentQty = safeNonNeg(currentQty);
  const safeCurrentCost = safeNonNeg(currentCostMinor);
  const safeReceivedQty = safeNonNeg(receivedQty);
  const safeReceivedCost = safeNonNeg(receivedUnitCostMinor);
  if (safeReceivedQty <= 0) return Math.round(safeCurrentCost);
  const totalQty = safeCurrentQty + safeReceivedQty;
  const totalVal = safeCurrentQty * safeCurrentCost + safeReceivedQty * safeReceivedCost;
  return Math.round(totalVal / totalQty);
}

export function encodeZatcaTlv(params: {
  sellerName: string;
  vatNumber: string;
  timestampIso: string;
  totalMinor: number;
  vatMinor: number;
}): string {
  if (!Number.isFinite(params.totalMinor) || !Number.isFinite(params.vatMinor)) {
    throw new Error('INVALID_TLV_AMOUNT');
  }
  const encoder = new TextEncoder();
  const fields: Array<[number, string]> = [
    [1, params.sellerName.trim() || 'RAZD POS'],
    [2, params.vatNumber.trim() || '300000000000003'],
    [3, params.timestampIso],
    [4, (params.totalMinor / 100).toFixed(2)],
    [5, (params.vatMinor / 100).toFixed(2)],
  ];
  const chunks: Uint8Array[] = [];
  let totalLen = 0;
  for (const [tag, value] of fields) {
    const valBytes = encoder.encode(value);
    if (valBytes.length > 255) {
      throw new Error(`TLV_VALUE_TOO_LONG:${tag}`);
    }
    const block = new Uint8Array(2 + valBytes.length);
    block[0] = tag;
    block[1] = valBytes.length;
    block.set(valBytes, 2);
    chunks.push(block);
    totalLen += block.length;
  }
  const merged = new Uint8Array(totalLen);
  let offset = 0;
  for (const c of chunks) {
    merged.set(c, offset);
    offset += c.length;
  }
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(merged).toString('base64');
  }
  let binary = '';
  for (let i = 0; i < merged.length; i++) {
    binary += String.fromCharCode(merged[i]);
  }
  return btoa(binary);
}

export function decodeZatcaTlv(qrBase64: string): Record<number, string> {
  const cleaned = qrBase64.trim();
  if (!cleaned || cleaned.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(cleaned)) {
    throw new Error('INVALID_TLV_BASE64');
  }
  let bytes: Uint8Array;
  if (typeof Buffer !== 'undefined') {
    bytes = new Uint8Array(Buffer.from(cleaned, 'base64'));
  } else {
    const bin = atob(cleaned);
    bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  }
  if (bytes.length === 0) {
    throw new Error('INVALID_TLV_BASE64');
  }
  const decoder = new TextDecoder();
  const out: Record<number, string> = {};
  let idx = 0;
  while (idx < bytes.length) {
    if (idx + 2 > bytes.length) {
      throw new Error('TRUNCATED_TLV_DATA');
    }
    const tag = bytes[idx];
    const len = bytes[idx + 1];
    idx += 2;
    if (idx + len > bytes.length) {
      throw new Error('TRUNCATED_TLV_DATA');
    }
    const slice = bytes.slice(idx, idx + len);
    out[tag] = decoder.decode(slice);
    idx += len;
  }
  return out;
}

export function validateJournalLines(lines: JournalLine[]): JournalLine[] {
  const clean: JournalLine[] = [];
  let totalDr = 0;
  let totalCr = 0;
  for (const line of lines) {
    if (
      !line.accountCode?.trim() ||
      !Number.isFinite(line.debitMinor) ||
      !Number.isFinite(line.creditMinor)
    ) {
      throw new Error('INVALID_JOURNAL_LINE');
    }
    const dr = Math.trunc(line.debitMinor);
    const cr = Math.trunc(line.creditMinor);
    if (dr < 0 || cr < 0 || (dr > 0 && cr > 0)) {
      throw new Error('INVALID_JOURNAL_LINE');
    }
    if (dr > 0 || cr > 0) {
      clean.push({ accountCode: line.accountCode, debitMinor: dr, creditMinor: cr });
      totalDr += dr;
      totalCr += cr;
    }
  }
  if (clean.length === 0 || totalDr <= 0 || totalDr !== totalCr) {
    throw new Error(`UNBALANCED_JOURNAL_ENTRY:dr=${totalDr},cr=${totalCr}`);
  }
  return clean;
}

export function buildSaleJournalLines(params: {
  payments: Array<{ method: PaymentMethod; amountMinor: number }>;
  netSalesMinor: number;
  vatMinor: number;
  cogsMinor: number;
}): JournalLine[] {
  const netSales = assertNonNegInt(params.netSalesMinor);
  const vat = assertNonNegInt(params.vatMinor);
  const cogs = assertNonNegInt(params.cogsMinor);
  const grouped = new Map<string, number>();
  for (const p of params.payments) {
    const code = PAYMENT_ACCOUNT_MAP[p.method];
    grouped.set(code, (grouped.get(code) ?? 0) + assertNonNegInt(p.amountMinor));
  }
  const lines: JournalLine[] = [];
  for (const [accountCode, amount] of grouped.entries()) {
    if (amount > 0) lines.push({ accountCode, debitMinor: amount, creditMinor: 0 });
  }
  if (netSales > 0) {
    lines.push({ accountCode: '4010', debitMinor: 0, creditMinor: netSales });
  }
  if (vat > 0) {
    lines.push({ accountCode: '2100', debitMinor: 0, creditMinor: vat });
  }
  if (cogs > 0) {
    lines.push({ accountCode: '5010', debitMinor: cogs, creditMinor: 0 });
    lines.push({ accountCode: '1200', debitMinor: 0, creditMinor: cogs });
  }
  // 100%-discounted complimentary sale with zero COGS produces no GL movement.
  if (lines.length === 0) return [];
  return validateJournalLines(lines);
}

export function buildCreditNoteJournalLines(params: {
  refundMethod: PaymentMethod;
  netSalesMinor: number;
  vatMinor: number;
  cogsMinor: number;
}): JournalLine[] {
  const netSales = assertNonNegInt(params.netSalesMinor);
  const vat = assertNonNegInt(params.vatMinor);
  const cogs = assertNonNegInt(params.cogsMinor);
  const total = netSales + vat;
  const lines: JournalLine[] = [];
  if (netSales > 0) {
    lines.push({ accountCode: '4020', debitMinor: netSales, creditMinor: 0 });
  }
  if (vat > 0) {
    lines.push({ accountCode: '2100', debitMinor: vat, creditMinor: 0 });
  }
  lines.push({
    accountCode: PAYMENT_ACCOUNT_MAP[params.refundMethod],
    debitMinor: 0,
    creditMinor: total,
  });
  if (cogs > 0) {
    lines.push({ accountCode: '1200', debitMinor: cogs, creditMinor: 0 });
    lines.push({ accountCode: '5010', debitMinor: 0, creditMinor: cogs });
  }
  return validateJournalLines(lines);
}

export function buildPurchaseJournalLines(netMinor: number, vatMinor: number): JournalLine[] {
  const net = assertNonNegInt(netMinor);
  const vat = assertNonNegInt(vatMinor);
  const total = net + vat;
  const lines: JournalLine[] = [{ accountCode: '1200', debitMinor: net, creditMinor: 0 }];
  if (vat > 0) {
    lines.push({ accountCode: '1300', debitMinor: vat, creditMinor: 0 });
  }
  lines.push({ accountCode: '2010', debitMinor: 0, creditMinor: total });
  return validateJournalLines(lines);
}

export function buildExpenseJournalLines(netMinor: number, vatMinor: number): JournalLine[] {
  const net = assertNonNegInt(netMinor);
  const vat = assertNonNegInt(vatMinor);
  const total = net + vat;
  const lines: JournalLine[] = [{ accountCode: '5100', debitMinor: net, creditMinor: 0 }];
  if (vat > 0) {
    lines.push({ accountCode: '1300', debitMinor: vat, creditMinor: 0 });
  }
  lines.push({ accountCode: '1010', debitMinor: 0, creditMinor: total });
  return validateJournalLines(lines);
}

interface TrialBalanceRow {
  accountCode: string;
  nameAr: string;
  nameEn: string;
  type: Account['type'];
  debitMinor: number;
  creditMinor: number;
  netBalanceMinor: number;
}

export interface TrialBalanceReport {
  rows: TrialBalanceRow[];
  totalDebitMinor: number;
  totalCreditMinor: number;
  isBalanced: boolean;
}

export function computeTrialBalance(
  accounts: Account[],
  entries: JournalEntry[]
): TrialBalanceReport {
  const totals = new Map<string, { dr: number; cr: number }>();
  for (const acc of accounts) {
    totals.set(acc.code, { dr: 0, cr: 0 });
  }
  let hasInvalidLine = false;
  for (const entry of entries) {
    for (const line of entry.lines) {
      if (!Number.isFinite(line.debitMinor) || !Number.isFinite(line.creditMinor)) {
        hasInvalidLine = true;
        continue;
      }
      const cur = totals.get(line.accountCode);
      if (cur) {
        cur.dr += line.debitMinor;
        cur.cr += line.creditMinor;
      }
    }
  }
  let totalDebitMinor = 0;
  let totalCreditMinor = 0;
  const rows: TrialBalanceRow[] = accounts.map((acc) => {
    const t = totals.get(acc.code)!;
    totalDebitMinor += t.dr;
    totalCreditMinor += t.cr;
    const netBalanceMinor =
      acc.type === 'ASSET' || acc.type === 'EXPENSE' ? t.dr - t.cr : t.cr - t.dr;
    return {
      accountCode: acc.code,
      nameAr: acc.nameAr,
      nameEn: acc.nameEn,
      type: acc.type,
      debitMinor: t.dr,
      creditMinor: t.cr,
      netBalanceMinor,
    };
  });
  return {
    rows,
    totalDebitMinor,
    totalCreditMinor,
    isBalanced: !hasInvalidLine && totalDebitMinor === totalCreditMinor,
  };
}

export interface ProfitAndLossSummary {
  grossSalesMinor: number;
  salesReturnsMinor: number;
  netRevenueMinor: number;
  cogsMinor: number;
  grossProfitMinor: number;
  grossMarginPct: number;
  operatingExpensesMinor: number;
  netProfitMinor: number;
  netMarginPct: number;
  outputVatMinor: number;
  inputVatMinor: number;
  netVatPayableMinor: number;
  invoicesCount: number;
  returnsCount: number;
  avgOrderValueMinor: number;
}

export function computeFinancialSummary(
  entries: JournalEntry[],
  invoices: Invoice[]
): ProfitAndLossSummary {
  let grossSalesMinor = 0;
  let salesReturnsMinor = 0;
  let cogsMinor = 0;
  let operatingExpensesMinor = 0;
  let outputVatMinor = 0;
  let inputVatMinor = 0;

  for (const e of entries) {
    for (const l of e.lines) {
      const dr = Number.isFinite(l.debitMinor) ? l.debitMinor : 0;
      const cr = Number.isFinite(l.creditMinor) ? l.creditMinor : 0;
      switch (l.accountCode) {
        case '4010':
          grossSalesMinor += cr - dr;
          break;
        case '4020':
          salesReturnsMinor += dr - cr;
          break;
        case '5010':
          cogsMinor += dr - cr;
          break;
        case '5100':
          operatingExpensesMinor += dr - cr;
          break;
        case '2100':
          outputVatMinor += cr - dr;
          break;
        case '1300':
          inputVatMinor += dr - cr;
          break;
      }
    }
  }

  const netRevenueMinor = grossSalesMinor - salesReturnsMinor;
  const grossProfitMinor = netRevenueMinor - cogsMinor;
  const netProfitMinor = grossProfitMinor - operatingExpensesMinor;
  const netVatPayableMinor = outputVatMinor - inputVatMinor;

  let invoicesCount = 0;
  let returnsCount = 0;
  let salesTotalMinor = 0;
  for (const inv of invoices) {
    if (inv.docType === 'INVOICE') {
      invoicesCount += 1;
      if (Number.isFinite(inv.totalMinor)) salesTotalMinor += inv.totalMinor;
    } else if (inv.docType === 'CREDIT_NOTE') {
      returnsCount += 1;
    }
  }
  const avgOrderValueMinor = invoicesCount > 0 ? Math.round(salesTotalMinor / invoicesCount) : 0;

  return {
    grossSalesMinor,
    salesReturnsMinor,
    netRevenueMinor,
    cogsMinor,
    grossProfitMinor,
    grossMarginPct: netRevenueMinor > 0 ? Math.round((grossProfitMinor / netRevenueMinor) * 1000) / 10 : 0,
    operatingExpensesMinor,
    netProfitMinor,
    netMarginPct: netRevenueMinor > 0 ? Math.round((netProfitMinor / netRevenueMinor) * 1000) / 10 : 0,
    outputVatMinor,
    inputVatMinor,
    netVatPayableMinor,
    invoicesCount,
    returnsCount,
    avgOrderValueMinor,
  };
}

export function suggestCashTenders(totalMinor: number): number[] {
  if (!Number.isFinite(totalMinor) || totalMinor <= 0) return [];
  const exact = Math.round(totalMinor);
  const candidates = new Set<number>([exact]);
  const steps = [500, 1000, 2000, 5000, 10000, 20000, 50000];
  for (const step of steps) {
    const rounded = Math.ceil(exact / step) * step;
    if (rounded > exact) candidates.add(rounded);
    if (candidates.size >= 4) break;
  }
  return Array.from(candidates).sort((a, b) => a - b).slice(0, 4);
}

export function formatMoney(
  minor: number,
  currency: CurrencyCode = 'SAR',
  lang: 'ar' | 'en' = 'ar'
): string {
  const safeMinor = Number.isFinite(minor) ? minor : 0;
  const val = (safeMinor / 100).toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  if (lang === 'ar') {
    const sym = currency === 'SAR' ? 'ر.س' : 'ج.م';
    return `${val}\u00A0${sym}`;
  }
  return `${currency} ${val}`;
}

export function computeModifierDeltaMinor(modifiers?: SelectedModifier[]): number {
  if (!modifiers || modifiers.length === 0) return 0;
  return modifiers.reduce(
    (sum, m) => sum + (Number.isFinite(m.priceDeltaMinor) ? Math.trunc(m.priceDeltaMinor) : 0),
    0
  );
}

export function computeRecipeCostMinor(
  recipe: RecipeIngredient[] | undefined,
  rawMaterials: RawMaterial[]
): number {
  if (!recipe || recipe.length === 0) return 0;
  const matMap = new Map(rawMaterials.map((r) => [r.id, r]));
  let total = 0;
  for (const ing of recipe) {
    const mat = matMap.get(ing.rawMaterialId);
    if (
      mat &&
      Number.isFinite(ing.qtyPerUnit) &&
      ing.qtyPerUnit > 0 &&
      Number.isFinite(mat.unitCostMinor) &&
      mat.unitCostMinor > 0
    ) {
      total += Math.round(mat.unitCostMinor * ing.qtyPerUnit);
    }
  }
  return total;
}

export function buildWasteJournalLines(totalCostMinor: number): JournalLine[] {
  if (!Number.isFinite(totalCostMinor) || Math.trunc(totalCostMinor) <= 0) {
    throw new Error('WASTE_COST_MUST_BE_POSITIVE');
  }
  const cost = Math.trunc(totalCostMinor);
  return validateJournalLines([
    { accountCode: '5100', debitMinor: cost, creditMinor: 0 },
    { accountCode: '1200', debitMinor: 0, creditMinor: cost },
  ]);
}

export function buildPayrollJournalLines(totalPayrollMinor: number): JournalLine[] {
  if (!Number.isFinite(totalPayrollMinor) || Math.trunc(totalPayrollMinor) <= 0) {
    throw new Error('PAYROLL_MUST_BE_POSITIVE');
  }
  const total = Math.trunc(totalPayrollMinor);
  return validateJournalLines([
    { accountCode: '5100', debitMinor: total, creditMinor: 0 },
    { accountCode: '1020', debitMinor: 0, creditMinor: total },
  ]);
}

export function computeStaffCommissions(users: StaffUser[], invoices: Invoice[]): PayrollItem[] {
  const salesByUser = new Map<string, number>();
  for (const inv of invoices) {
    const sub = Number.isFinite(inv.subtotalMinor) ? inv.subtotalMinor : 0;
    const disc = Number.isFinite(inv.discountMinor) ? inv.discountMinor : 0;
    const net = sub - disc;
    if (inv.docType === 'INVOICE') {
      salesByUser.set(inv.userId, (salesByUser.get(inv.userId) ?? 0) + net);
    } else if (inv.docType === 'CREDIT_NOTE') {
      salesByUser.set(inv.userId, (salesByUser.get(inv.userId) ?? 0) - net);
    }
  }

  return users
    .filter((u) => u.active)
    .map((u) => {
      const salesMinor = Math.max(0, salesByUser.get(u.id) ?? 0);
      const bps = safeNonNeg(u.commissionBps || 0);
      const commissionMinor = bps > 0 ? Math.floor((salesMinor * bps + 5000) / 10000) : 0;
      const baseSalaryMinor = Math.trunc(safeNonNeg(u.baseSalaryMinor || 0));
      return {
        userId: u.id,
        userName: u.name,
        role: u.role,
        salesMinor,
        baseSalaryMinor,
        commissionMinor,
        totalMinor: baseSalaryMinor + commissionMinor,
      };
    });
}

interface ProductSalesMetric {
  productId: string;
  sku: string;
  nameAr: string;
  nameEn: string;
  category: string;
  qtySold: number;
  revenueMinor: number;
  profitMinor: number;
  marginPct: number;
}

export function computeTopProductsAnalytics(
  invoices: Invoice[],
  products: Product[]
): ProductSalesMetric[] {
  const prodMap = new Map<string, Product>();
  for (const p of products) {
    prodMap.set(p.id, p);
  }
  const acc = new Map<string, ProductSalesMetric>();

  for (const inv of invoices) {
    const sign = inv.docType === 'INVOICE' ? 1 : -1;
    for (const item of inv.items) {
      const qty = Number.isFinite(item.qty) ? item.qty : 0;
      const lineTotal = Number.isFinite(item.lineTotalMinor) ? item.lineTotalMinor : 0;
      const unitCost = Number.isFinite(item.unitCostMinor) ? item.unitCostMinor : 0;
      let cur = acc.get(item.productId);
      if (!cur) {
        cur = {
          productId: item.productId,
          sku: item.sku,
          nameAr: item.nameAr,
          nameEn: item.nameEn,
          category: prodMap.get(item.productId)?.category ?? 'عام',
          qtySold: 0,
          revenueMinor: 0,
          profitMinor: 0,
          marginPct: 0,
        };
        acc.set(item.productId, cur);
      }
      cur.qtySold += sign * qty;
      cur.revenueMinor += sign * lineTotal;
      cur.profitMinor += sign * (lineTotal - Math.round(unitCost * qty));
    }
  }

  const result: ProductSalesMetric[] = [];
  for (const m of acc.values()) {
    if (m.qtySold > 0) {
      m.marginPct = m.revenueMinor > 0 ? Math.round((m.profitMinor / m.revenueMinor) * 1000) / 10 : 0;
      result.push(m);
    }
  }
  return result.sort((a, b) => b.revenueMinor - a.revenueMinor);
}

interface CategorySalesMetric {
  category: string;
  revenueMinor: number;
  qtySold: number;
  sharePct: number;
}

export function computeCategorySalesAnalytics(
  invoices: Invoice[],
  products: Product[]
): CategorySalesMetric[] {
  const top = computeTopProductsAnalytics(invoices, products);
  const byCat = new Map<string, { revenueMinor: number; qtySold: number }>();
  let totalRev = 0;

  for (const item of top) {
    const cur = byCat.get(item.category) ?? { revenueMinor: 0, qtySold: 0 };
    cur.revenueMinor += item.revenueMinor;
    cur.qtySold += item.qtySold;
    byCat.set(item.category, cur);
    totalRev += item.revenueMinor;
  }

  return Array.from(byCat.entries())
    .map(([category, v]) => ({
      category,
      revenueMinor: v.revenueMinor,
      qtySold: v.qtySold,
      sharePct: totalRev > 0 ? Math.round((v.revenueMinor / totalRev) * 100) : 0,
    }))
    .sort((a, b) => b.revenueMinor - a.revenueMinor);
}

const CSV_FORMULA_PREFIX_RE = /^[=+\-@\t\r]/;

export function buildCsvWithBom(headers: string[], rows: Array<Array<string | number>>): string {
  const escapeCell = (val: string | number): string => {
    const raw = String(val ?? '');
    const s = CSV_FORMULA_PREFIX_RE.test(raw) ? `'${raw}` : raw;
    if (s.includes(',') || s.includes('"') || s.includes('\n') || s.includes('\r')) {
      return `"${s.replace(/"/g, '""')}"`;
    }
    return s;
  };
  const lines = [headers.map(escapeCell).join(','), ...rows.map((r) => r.map(escapeCell).join(','))];
  return `\uFEFF${lines.join('\r\n')}`;
}
