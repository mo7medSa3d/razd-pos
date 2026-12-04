import test from 'node:test';
import assert from 'node:assert/strict';
import {
  allocateDiscount,
  buildCreditNoteJournalLines,
  buildCsvWithBom,
  buildExpenseJournalLines,
  buildPayrollJournalLines,
  buildPurchaseJournalLines,
  buildSaleJournalLines,
  buildWasteJournalLines,
  calcVatMinor,
  calcWeightedAverageCost,
  computeCartTotals,
  computeCategorySalesAnalytics,
  computeFinancialSummary,
  computeModifierDeltaMinor,
  computeRecipeCostMinor,
  computeStaffCommissions,
  computeTopProductsAnalytics,
  computeTrialBalance,
  decodeZatcaTlv,
  DEFAULT_CHART_OF_ACCOUNTS,
  encodeZatcaTlv,
  formatMoney,
  suggestCashTenders,
  validateJournalLines,
} from './erpEngine';
import { createInitialSeedState } from './erpStore';
import { performance } from 'node:perf_hooks';
import type { HeldCart, Invoice, JournalEntry, StaffUser } from '../types/erp';

test('VAT calculation rounds half-up for KSA 15% and EGY 14%', () => {
  assert.equal(calcVatMinor(10000, 1500), 1500);
  assert.equal(calcVatMinor(10000, 1400), 1400);
  assert.equal(calcVatMinor(333, 1500), 50);
  assert.equal(calcVatMinor(0, 1500), 0);
});

test('VAT calculation handles exact half-up ties, negative, zero, and non-finite inputs', () => {
  assert.equal(calcVatMinor(10, 1500), 2);
  assert.equal(calcVatMinor(5, 1000), 1);
  assert.equal(calcVatMinor(25, 1400), 4);
  assert.equal(calcVatMinor(1005, 1500), 151);
  assert.equal(calcVatMinor(-1000, 1500), 0);
  assert.equal(calcVatMinor(1000, -1500), 0);
  assert.equal(calcVatMinor(1000, 0), 0);
  assert.equal(calcVatMinor(Number.NaN, 1500), 0);
  assert.equal(calcVatMinor(Number.POSITIVE_INFINITY, 1500), 0);
  assert.equal(calcVatMinor(1000, Number.NaN), 0);
  assert.equal(calcVatMinor(1000, Number.POSITIVE_INFINITY), 0);
});

test('Proportional cart discount allocation preserves every minor unit', () => {
  const allocated = allocateDiscount(100, [333, 333, 334]);
  assert.equal(allocated.reduce((s, n) => s + n, 0), 100);
  assert.deepEqual(allocated, [33, 33, 34]);
});

test('Proportional discount allocation handles edge cases: zero weights, full discount, negative, overflow, non-finite', () => {
  assert.deepEqual(allocateDiscount(0, [0, 0]), [0, 0]);
  assert.deepEqual(allocateDiscount(0, []), []);
  assert.deepEqual(allocateDiscount(100, [333, 0, 333, 334]), [33, 0, 33, 34]);
  assert.deepEqual(allocateDiscount(500, [200, 300]), [200, 300]);
  assert.throws(() => allocateDiscount(1, [0, 0]), /DISCOUNT_EXCEEDS_SUBTOTAL/);
  assert.throws(() => allocateDiscount(501, [200, 300]), /DISCOUNT_EXCEEDS_SUBTOTAL/);
  assert.throws(() => allocateDiscount(-10, [200, 300]), /DISCOUNT_EXCEEDS_SUBTOTAL/);
  assert.throws(() => allocateDiscount(Number.NaN, [200, 300]), /DISCOUNT_EXCEEDS_SUBTOTAL/);
  assert.throws(() => allocateDiscount(Number.POSITIVE_INFINITY, [200, 300]), /DISCOUNT_EXCEEDS_SUBTOTAL/);
  assert.deepEqual(allocateDiscount(100, [Number.NaN, 200, Number.POSITIVE_INFINITY]), [0, 100, 0]);
});

test('Cart totals compute net taxable, VAT, and grand total accurately', () => {
  const res = computeCartTotals({
    items: [
      { qty: 2, unitPriceMinor: 2400, lineDiscountMinor: 200 },
      { qty: 1, unitPriceMinor: 1600 },
    ],
    cartDiscountMinor: 400,
    vatBps: 1500,
  });
  assert.equal(res.grossSubtotalMinor, 6400);
  assert.equal(res.totalDiscountMinor, 600);
  assert.equal(res.taxableMinor, 5800);
  assert.equal(res.vatMinor, 870);
  assert.equal(res.grandTotalMinor, 6670);
});

test('Cart totals clamp negative prices/discounts and guard non-finite inputs', () => {
  const res = computeCartTotals({
    items: [
      { qty: 2, unitPriceMinor: -500, lineDiscountMinor: 100 },
      { qty: Number.NaN, unitPriceMinor: 1000 },
      { qty: 1, unitPriceMinor: 1000, lineDiscountMinor: Number.NaN },
    ],
    cartDiscountMinor: Number.NaN,
    vatBps: 1500,
  });
  assert.equal(res.grossSubtotalMinor, 1000);
  assert.equal(res.lineDiscountsMinor, 0);
  assert.equal(res.cartDiscountMinor, 0);
  assert.equal(res.taxableMinor, 1000);
  assert.equal(res.vatMinor, 150);
  assert.equal(res.grandTotalMinor, 1150);
});

test('ZATCA Phase 2 TLV Base64 QR encodes and decodes Arabic seller names faithfully', () => {
  const qr = encodeZatcaTlv({
    sellerName: 'محمصة رَزْد المختصة',
    vatNumber: '310482917400003',
    timestampIso: '2026-12-01T14:30:00Z',
    totalMinor: 11500,
    vatMinor: 1500,
  });
  const tags = decodeZatcaTlv(qr);
  assert.equal(tags[1], 'محمصة رَزْد المختصة');
  assert.equal(tags[2], '310482917400003');
  assert.equal(tags[3], '2026-12-01T14:30:00Z');
  assert.equal(tags[4], '115.00');
  assert.equal(tags[5], '15.00');
});

test('ZATCA TLV handles multi-byte UTF-8 > 127 bytes, rejects > 255 bytes, and rejects corrupt/truncated Base64', () => {
  // 80 Arabic chars = 160 UTF-8 bytes (> 127 and <= 255)
  const longArabic = 'ش'.repeat(80);
  assert.equal(new TextEncoder().encode(longArabic).length, 160);
  const qr = encodeZatcaTlv({
    sellerName: longArabic,
    vatNumber: '310482917400003',
    timestampIso: '2026-12-01T14:30:00Z',
    totalMinor: 1000,
    vatMinor: 150,
  });
  assert.equal(decodeZatcaTlv(qr)[1], longArabic);

  // 130 Arabic chars = 260 UTF-8 bytes (> 255 -> must throw)
  assert.throws(
    () =>
      encodeZatcaTlv({
        sellerName: 'ش'.repeat(130),
        vatNumber: '310482917400003',
        timestampIso: '2026-12-01T14:30:00Z',
        totalMinor: 1000,
        vatMinor: 150,
      }),
    /TLV_VALUE_TOO_LONG:1/
  );

  assert.throws(
    () =>
      encodeZatcaTlv({
        sellerName: 'RAZD',
        vatNumber: '310482917400003',
        timestampIso: '2026-12-01T14:30:00Z',
        totalMinor: Number.NaN,
        vatMinor: 150,
      }),
    /INVALID_TLV_AMOUNT/
  );

  assert.throws(() => decodeZatcaTlv(''), /INVALID_TLV_BASE64/);
  assert.throws(() => decodeZatcaTlv('!!!not-base64!!!'), /INVALID_TLV_BASE64/);
  assert.throws(() => decodeZatcaTlv('abc'), /INVALID_TLV_BASE64/);

  // Truncated TLV payload (tag=1, len=10, only 3 bytes of value)
  const truncatedVal = Buffer.from([1, 10, 65, 66, 67]).toString('base64');
  assert.throws(() => decodeZatcaTlv(truncatedVal), /TRUNCATED_TLV_DATA/);

  // Trailing orphan byte after valid TLV record
  const orphanTrailing = Buffer.from([1, 2, 65, 66, 99]).toString('base64');
  assert.throws(() => decodeZatcaTlv(orphanTrailing), /TRUNCATED_TLV_DATA/);
});

test('Weighted Average Cost (WAC) updates accurately upon receiving stock', () => {
  assert.equal(calcWeightedAverageCost(10, 1000, 10, 2000), 1500);
  assert.equal(calcWeightedAverageCost(0, 0, 5, 1250), 1250);
});

test('Weighted Average Cost (WAC) guards negative stock, zero incoming qty, negative cost, and non-finite inputs', () => {
  assert.equal(calcWeightedAverageCost(-5, 1000, 10, 2000), 2000);
  assert.equal(calcWeightedAverageCost(10, 1000, 0, 2000), 1000);
  assert.equal(calcWeightedAverageCost(0, 1000, 0, 2000), 1000);
  assert.equal(calcWeightedAverageCost(10, -500, 10, -200), 0);
  assert.equal(calcWeightedAverageCost(Number.NaN, 1000, 5, 2000), 2000);
  assert.equal(calcWeightedAverageCost(10, 1000, Number.NaN, 2000), 1000);
  assert.equal(calcWeightedAverageCost(10, Number.POSITIVE_INFINITY, 10, 2000), 1000);
});

test('Double-entry journal builders strictly balance debits and credits', () => {
  const saleLines = buildSaleJournalLines({
    payments: [
      { method: 'CASH', amountMinor: 5000 },
      { method: 'CARD_MADA', amountMinor: 6500 },
    ],
    netSalesMinor: 10000,
    vatMinor: 1500,
    cogsMinor: 3200,
  });
  const dr = saleLines.reduce((s, l) => s + l.debitMinor, 0);
  const cr = saleLines.reduce((s, l) => s + l.creditMinor, 0);
  assert.equal(dr, cr);
  assert.equal(dr, 14700);

  const cnLines = buildCreditNoteJournalLines({
    refundMethod: 'CASH',
    netSalesMinor: 10000,
    vatMinor: 1500,
    cogsMinor: 3200,
  });
  assert.equal(
    cnLines.reduce((s, l) => s + l.debitMinor, 0),
    cnLines.reduce((s, l) => s + l.creditMinor, 0)
  );

  const poLines = buildPurchaseJournalLines(20000, 3000);
  assert.equal(
    poLines.reduce((s, l) => s + l.debitMinor, 0),
    poLines.reduce((s, l) => s + l.creditMinor, 0)
  );

  const expLines = buildExpenseJournalLines(5000, 750);
  assert.equal(
    expLines.reduce((s, l) => s + l.debitMinor, 0),
    expLines.reduce((s, l) => s + l.creditMinor, 0)
  );

  const payrollLines = buildPayrollJournalLines(850000);
  assert.equal(
    payrollLines.reduce((s, l) => s + l.debitMinor, 0),
    payrollLines.reduce((s, l) => s + l.creditMinor, 0)
  );

  const wasteLines = buildWasteJournalLines(4200);
  assert.equal(
    wasteLines.reduce((s, l) => s + l.debitMinor, 0),
    wasteLines.reduce((s, l) => s + l.creditMinor, 0)
  );

  assert.throws(() =>
    validateJournalLines([
      { accountCode: '1010', debitMinor: 5000, creditMinor: 0 },
      { accountCode: '4010', debitMinor: 0, creditMinor: 4000 },
    ])
  );
});

test('Journal validation and builders reject NaN, Infinity, negative, and empty account inputs', () => {
  assert.throws(
    () =>
      validateJournalLines([
        { accountCode: '1010', debitMinor: Number.POSITIVE_INFINITY, creditMinor: 0 },
        { accountCode: '4010', debitMinor: 0, creditMinor: Number.POSITIVE_INFINITY },
      ]),
    /INVALID_JOURNAL_LINE/
  );
  assert.throws(
    () =>
      validateJournalLines([
        { accountCode: '1010', debitMinor: 1000, creditMinor: 0 },
        { accountCode: '4010', debitMinor: 0, creditMinor: 1000 },
        { accountCode: '5010', debitMinor: Number.NaN, creditMinor: 0 },
      ]),
    /INVALID_JOURNAL_LINE/
  );
  assert.throws(
    () =>
      validateJournalLines([
        { accountCode: '', debitMinor: 1000, creditMinor: 0 },
        { accountCode: '4010', debitMinor: 0, creditMinor: 1000 },
      ]),
    /INVALID_JOURNAL_LINE/
  );
  assert.throws(
    () =>
      buildSaleJournalLines({
        payments: [{ method: 'CASH', amountMinor: 1000 }],
        netSalesMinor: 1000,
        vatMinor: 0,
        cogsMinor: -100,
      }),
    /INVALID_JOURNAL_LINE/
  );
  assert.throws(
    () =>
      buildCreditNoteJournalLines({
        refundMethod: 'CASH',
        netSalesMinor: 1000,
        vatMinor: 150,
        cogsMinor: Number.NaN,
      }),
    /INVALID_JOURNAL_LINE/
  );
  assert.throws(() => buildWasteJournalLines(Number.NaN), /WASTE_COST_MUST_BE_POSITIVE/);
  assert.throws(() => buildWasteJournalLines(Number.POSITIVE_INFINITY), /WASTE_COST_MUST_BE_POSITIVE/);
  assert.throws(() => buildPayrollJournalLines(Number.NaN), /PAYROLL_MUST_BE_POSITIVE/);
  assert.throws(() => buildPayrollJournalLines(Number.POSITIVE_INFINITY), /PAYROLL_MUST_BE_POSITIVE/);
});

test('Initial ERP seed state has a 100% balanced Trial Balance and valid P&L', () => {
  const seed = createInitialSeedState();
  const tb = computeTrialBalance(DEFAULT_CHART_OF_ACCOUNTS, seed.journalEntries);
  assert.equal(tb.isBalanced, true);
  assert.equal(tb.totalDebitMinor, tb.totalCreditMinor);
  assert.ok(tb.totalDebitMinor > 0);

  const pnl = computeFinancialSummary(seed.journalEntries, seed.invoices);
  assert.ok(pnl.netRevenueMinor > 0);
  assert.ok(pnl.grossProfitMinor > 0);
  assert.equal(pnl.invoicesCount, 6);
});

test('Trial Balance and Financial Summary handle empty arrays, credit note reversals, and non-finite entries', () => {
  const emptyTb = computeTrialBalance(DEFAULT_CHART_OF_ACCOUNTS, []);
  assert.equal(emptyTb.isBalanced, true);
  assert.equal(emptyTb.totalDebitMinor, 0);
  assert.equal(emptyTb.totalCreditMinor, 0);

  const emptyPnl = computeFinancialSummary([], []);
  assert.equal(emptyPnl.netRevenueMinor, 0);
  assert.equal(emptyPnl.grossMarginPct, 0);
  assert.equal(emptyPnl.netMarginPct, 0);
  assert.equal(emptyPnl.avgOrderValueMinor, 0);

  const saleEntry: JournalEntry = {
    id: 'je-1',
    entryNumber: 'JE-1',
    refType: 'POS_SALE',
    refId: 'inv-1',
    memo: 'sale',
    createdAt: '2026-12-01T00:00:00Z',
    lines: buildSaleJournalLines({
      payments: [{ method: 'CASH', amountMinor: 11500 }],
      netSalesMinor: 10000,
      vatMinor: 1500,
      cogsMinor: 4000,
    }),
  };
  const cnEntry: JournalEntry = {
    id: 'je-2',
    entryNumber: 'JE-2',
    refType: 'POS_CREDIT_NOTE',
    refId: 'cn-1',
    memo: 'return',
    createdAt: '2026-12-01T01:00:00Z',
    lines: buildCreditNoteJournalLines({
      refundMethod: 'CASH',
      netSalesMinor: 10000,
      vatMinor: 1500,
      cogsMinor: 4000,
    }),
  };
  const reversedPnl = computeFinancialSummary([saleEntry, cnEntry], []);
  assert.equal(reversedPnl.grossSalesMinor, 10000);
  assert.equal(reversedPnl.salesReturnsMinor, 10000);
  assert.equal(reversedPnl.netRevenueMinor, 0);
  assert.equal(reversedPnl.cogsMinor, 0);
  assert.equal(reversedPnl.outputVatMinor, 0);

  // Corrupted Infinity entry must NOT report isBalanced: true
  const corruptEntry: JournalEntry = {
    id: 'je-bad',
    entryNumber: 'JE-BAD',
    refType: 'MANUAL',
    refId: 'bad',
    memo: 'corrupt',
    createdAt: '2026-12-01T02:00:00Z',
    lines: [
      { accountCode: '1010', debitMinor: Number.POSITIVE_INFINITY, creditMinor: 0 },
      { accountCode: '4010', debitMinor: 0, creditMinor: Number.POSITIVE_INFINITY },
    ],
  };
  const badTb = computeTrialBalance(DEFAULT_CHART_OF_ACCOUNTS, [corruptEntry]);
  assert.equal(badTb.isBalanced, false);
  assert.equal(Number.isFinite(badTb.totalDebitMinor), true);
  assert.equal(Number.isFinite(badTb.totalCreditMinor), true);
});

test('Smart cash tenders return sorted practical denominations starting with exact total', () => {
  const tenders = suggestCashTenders(4350);
  assert.equal(tenders[0], 4350);
  assert.ok(tenders.length >= 2 && tenders.length <= 4);
  assert.ok(tenders[1] > 4350);

  assert.deepEqual(suggestCashTenders(0), []);
  assert.deepEqual(suggestCashTenders(-500), []);
  assert.deepEqual(suggestCashTenders(Number.NaN), []);
  assert.deepEqual(suggestCashTenders(Number.POSITIVE_INFINITY), []);
});

test('formatMoney guards non-finite inputs', () => {
  assert.equal(formatMoney(12345, 'SAR', 'en'), 'SAR 123.45');
  assert.equal(formatMoney(Number.NaN, 'SAR', 'en'), 'SAR 0.00');
  assert.equal(formatMoney(Number.POSITIVE_INFINITY, 'EGP', 'ar'), '0.00\u00A0ج.م');
});

test('POS modifier deltas and BOM recipe costing calculate exact minor units', () => {
  const delta = computeModifierDeltaMinor([
    { optionId: 'sz-l', nameAr: 'حجم كبير', nameEn: 'Large', priceDeltaMinor: 400 },
    { optionId: 'mk-oat', nameAr: 'حليب شوفان', nameEn: 'Oat Milk', priceDeltaMinor: 300 },
  ]);
  assert.equal(delta, 700);
  assert.equal(
    computeModifierDeltaMinor([
      { optionId: 'bad', nameAr: 'x', nameEn: 'x', priceDeltaMinor: Number.POSITIVE_INFINITY },
    ]),
    0
  );

  const recipeCost = computeRecipeCostMinor(
    [
      { rawMaterialId: 'rm-1', qtyPerUnit: 0.02 },
      { rawMaterialId: 'rm-2', qtyPerUnit: 0.25 },
      { rawMaterialId: 'rm-bad', qtyPerUnit: 1 }, // negative unit cost must be ignored
    ],
    [
      { id: 'rm-1', sku: 'RM-01', nameAr: 'بن إسبريسو', nameEn: 'Espresso Beans', unit: 'كجم', stockQty: 25, minStockQty: 5, unitCostMinor: 9000 },
      { id: 'rm-2', sku: 'RM-02', nameAr: 'حليب طازج', nameEn: 'Fresh Milk', unit: 'لتر', stockQty: 60, minStockQty: 15, unitCostMinor: 800 },
      { id: 'rm-bad', sku: 'RM-03', nameAr: 'خطأ', nameEn: 'Bad', unit: 'كجم', stockQty: 1, minStockQty: 0, unitCostMinor: -500 },
    ]
  );
  assert.equal(recipeCost, 380);
});

test('Staff commissions, product analytics, and UTF-8 BOM CSV export work end-to-end', () => {
  const seed = createInitialSeedState();
  const payroll = computeStaffCommissions(seed.users, seed.invoices);
  assert.ok(payroll.length >= 3);
  const ownerRow = payroll.find((p) => p.userId === 'u-owner')!;
  assert.ok(ownerRow.salesMinor > 0);
  assert.ok(ownerRow.commissionMinor > 0);

  // Negative commissionBps must not reduce base salary
  const negUser: StaffUser = {
    id: 'u-neg',
    name: 'Test',
    role: 'CASHIER',
    pin: '0000',
    active: true,
    baseSalaryMinor: 300000,
    commissionBps: -500,
  };
  const fakeInv: Invoice = {
    ...seed.invoices[0],
    userId: 'u-neg',
    docType: 'INVOICE',
    subtotalMinor: 10000,
    discountMinor: 0,
  };
  const negPayroll = computeStaffCommissions([negUser], [fakeInv]);
  assert.equal(negPayroll[0].commissionMinor, 0);
  assert.equal(negPayroll[0].totalMinor, 300000);

  const top = computeTopProductsAnalytics(seed.invoices, seed.products);
  assert.ok(top.length > 0);
  assert.ok(top[0].revenueMinor >= top[top.length - 1].revenueMinor);

  const cats = computeCategorySalesAnalytics(seed.invoices, seed.products);
  assert.ok(cats.length > 0);

  const csv = buildCsvWithBom(['الرقم', 'الوصف'], [
    ['INV-0001', 'فاتورة "نقدية", الرياض'],
    ['INV-0002', 'سطر\rثاني'],
  ]);
  assert.equal(csv.charCodeAt(0), 0xfeff);
  assert.ok(csv.includes('"فاتورة ""نقدية"", الرياض"'));
  assert.ok(csv.includes('"سطر\rثاني"'));
});

test('buildCsvWithBom neutralizes CSV formula injection across headers and rows', () => {
  const csv = buildCsvWithBom(
    ['=HEADER', 'القيمة'],
    [
      ["=cmd|'/C calc'!A0", '+1+1'],
      ['-2+3', '@SUM(A1:A2)'],
      ['\t=1+1', '\r=1+1'],
      ['=HYPERLINK("http://evil.example","click")', 1250],
      ['عادي', -50],
    ]
  );
  assert.equal(csv.charCodeAt(0), 0xfeff);
  const lines = csv.slice(1).split('\r\n');
  assert.equal(lines[0], "'=HEADER,القيمة");
  assert.equal(lines[1], "'=cmd|'/C calc'!A0,'+1+1");
  assert.equal(lines[2], "'-2+3,'@SUM(A1:A2)");
  assert.equal(lines[3], "'\t=1+1,\"'\r=1+1\"");
  assert.equal(lines[4], `"'=HYPERLINK(""http://evil.example"",""click"")",1250`);
  assert.equal(lines[5], "عادي,'-50");
});

test('buildSaleJournalLines handles 100%-discounted complimentary sales gracefully', () => {
  assert.deepEqual(
    buildSaleJournalLines({
      payments: [{ method: 'CASH', amountMinor: 0 }],
      netSalesMinor: 0,
      vatMinor: 0,
      cogsMinor: 0,
    }),
    []
  );
  assert.deepEqual(
    buildSaleJournalLines({
      payments: [],
      netSalesMinor: 0,
      vatMinor: 0,
      cogsMinor: 0,
    }),
    []
  );

  // 100%-discounted complimentary sale WITH positive COGS -> posts balanced COGS/Inventory only
  const compWithCogs = buildSaleJournalLines({
    payments: [],
    netSalesMinor: 0,
    vatMinor: 0,
    cogsMinor: 1850,
  });
  assert.deepEqual(compWithCogs, [
    { accountCode: '5010', debitMinor: 1850, creditMinor: 0 },
    { accountCode: '1200', debitMinor: 0, creditMinor: 1850 },
  ]);

  assert.throws(
    () =>
      buildSaleJournalLines({
        payments: [{ method: 'CASH', amountMinor: 500 }],
        netSalesMinor: 0,
        vatMinor: 0,
        cogsMinor: 0,
      }),
    /UNBALANCED_JOURNAL_ENTRY/
  );

  assert.throws(() => validateJournalLines([]), /UNBALANCED_JOURNAL_ENTRY:dr=0,cr=0/);
});

test('High-volume computeTrialBalance (5k JE) and computeFinancialSummary (5k JE, 2k INV) stay accurate and fast', () => {
  const entries: JournalEntry[] = Array.from({ length: 5000 }, (_, i) => ({
    id: `je-${i}`,
    entryNumber: `JE-${i}`,
    refType: i % 10 === 0 ? 'POS_CREDIT_NOTE' : 'POS_SALE',
    refId: `ref-${i}`,
    memo: `Entry ${i}`,
    createdAt: '2026-12-01T00:00:00Z',
    lines:
      i % 10 === 0
        ? [
            { accountCode: '4020', debitMinor: 10000, creditMinor: 0 },
            { accountCode: '2100', debitMinor: 1500, creditMinor: 0 },
            { accountCode: '1010', debitMinor: 0, creditMinor: 11500 },
            { accountCode: '1200', debitMinor: 4000, creditMinor: 0 },
            { accountCode: '5010', debitMinor: 0, creditMinor: 4000 },
          ]
        : [
            { accountCode: '1010', debitMinor: 11500, creditMinor: 0 },
            { accountCode: '4010', debitMinor: 0, creditMinor: 10000 },
            { accountCode: '2100', debitMinor: 0, creditMinor: 1500 },
            { accountCode: '5010', debitMinor: 4000, creditMinor: 0 },
            { accountCode: '1200', debitMinor: 0, creditMinor: 4000 },
          ],
  }));

  const seed = createInitialSeedState();
  const baseInv = seed.invoices[0];
  const invoices: Invoice[] = Array.from({ length: 2000 }, (_, i) => ({
    ...baseInv,
    id: `inv-${i}`,
    icv: i + 1,
    invoiceNumber: `INV-${i + 1}`,
    docType: i % 10 === 0 ? 'CREDIT_NOTE' : 'INVOICE',
    totalMinor: 11500,
  }));

  const t0 = performance.now();
  const tb = computeTrialBalance(DEFAULT_CHART_OF_ACCOUNTS, entries);
  const pnl = computeFinancialSummary(entries, invoices);
  const elapsedMs = performance.now() - t0;

  assert.equal(tb.isBalanced, true);
  assert.equal(tb.totalDebitMinor, tb.totalCreditMinor);
  assert.equal(tb.totalDebitMinor, 5000 * 15500);

  assert.equal(pnl.grossSalesMinor, 4500 * 10000);
  assert.equal(pnl.salesReturnsMinor, 500 * 10000);
  assert.equal(pnl.netRevenueMinor, 4000 * 10000);
  assert.equal(pnl.cogsMinor, 4000 * 4000);
  assert.equal(pnl.outputVatMinor, 4000 * 1500);
  assert.equal(pnl.invoicesCount, 1800);
  assert.equal(pnl.returnsCount, 200);
  assert.equal(pnl.avgOrderValueMinor, 11500);
  assert.ok(elapsedMs < 250, `Expected < 250ms, took ${elapsedMs.toFixed(2)}ms`);
});

test('HeldCart preserves SelectedModifier[] typing and modifier delta calculation', () => {
  const held: HeldCart = {
    id: 'hold-1',
    label: 'Table 4',
    orderType: 'DINE_IN',
    tableNo: '4',
    discountMinor: 0,
    items: [
      {
        productId: 'p-latte',
        qty: 2,
        lineDiscountMinor: 0,
        modifiers: [
          { optionId: 'sz-l', nameAr: 'كبير', nameEn: 'Large', priceDeltaMinor: 400 },
          { optionId: 'mk-oat', nameAr: 'شوفان', nameEn: 'Oat', priceDeltaMinor: 300 },
        ],
        notes: 'Extra hot',
      },
    ],
    createdAt: '2026-12-01T12:00:00Z',
  };
  assert.equal(held.items[0].modifiers?.length, 2);
  assert.equal(computeModifierDeltaMinor(held.items[0].modifiers), 700);
});
