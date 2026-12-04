/**
 * Fills the persisted store with portfolio-friendly demo data.
 *
 *   npm run seed:demo
 *
 * Rebuilds the store from the built-in seed, then adds extra products, customers,
 * ~5 weeks of sales, expenses, purchases, payroll, shifts and KDS tickets.
 * The previous store file is copied next to it before it is replaced.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createInitialSeedState } from '../src/lib/erpStore';
import {
  buildExpenseJournalLines,
  buildPayrollJournalLines,
  buildPurchaseJournalLines,
  buildSaleJournalLines,
  buildWasteJournalLines,
  calcVatMinor,
  computeCartTotals,
  computeStaffCommissions,
  encodeZatcaTlv,
} from '../src/lib/erpEngine';
import type {
  Customer,
  DeliveryChannel,
  Invoice,
  InvoiceLineItem,
  KdsOrder,
  OrderType,
  PaymentMethod,
  Product,
  PurchaseOrder,
  Shift,
  Supplier,
} from '../src/types/erp';

const state = createInitialSeedState();
const dataDir = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(process.cwd(), 'data');
const storePath = path.join(dataDir, 'razd-store.json');

// Deterministic RNG so re-running the seeder gives the same demo.
let seed = 0x9e3779b9;
const rnd = () => {
  seed |= 0;
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const pick = <T>(arr: T[]): T => arr[Math.floor(rnd() * arr.length)];
const randInt = (min: number, max: number) => min + Math.floor(rnd() * (max - min + 1));
const weighted = <T>(entries: Array<[T, number]>): T => {
  const total = entries.reduce((s, [, w]) => s + w, 0);
  let r = rnd() * total;
  for (const [value, w] of entries) {
    r -= w;
    if (r <= 0) return value;
  }
  return entries[entries.length - 1][0];
};
const isoAt = (daysAgo: number, hour: number, minute: number) => {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() - daysAgo);
  d.setUTCHours(hour, minute, 0, 0);
  return d.toISOString();
};
const sha256 = (raw: string) => crypto.createHash('sha256').update(raw, 'utf8').digest('hex');

/* ----------------------------- products ----------------------------- */

const extraProducts: Product[] = [
  {
    id: 'p-13', sku: 'COF-006', barcode: '6281001000137', nameAr: 'كولد برو بالبرتقال',
    nameEn: 'Orange Cold Brew', category: 'القهوة والمشروبات', priceMinor: 2400, costMinor: 780,
    stockQty: 62, minStockQty: 12, printerRoute: 'BAR', imageKey: 'cold_brew', accentColor: '#B45309', active: true,
  },
  {
    id: 'p-14', sku: 'COF-007', barcode: '6281001000144', nameAr: 'شاي ماسالا لاتيه',
    nameEn: 'Masala Chai Latte', category: 'القهوة والمشروبات', priceMinor: 2300, costMinor: 650,
    stockQty: 48, minStockQty: 10, printerRoute: 'BAR', imageKey: 'chai_latte', accentColor: '#92400E', active: true,
  },
  {
    id: 'p-15', sku: 'BAK-004', barcode: '6281001000151', nameAr: 'كرواسون لوز',
    nameEn: 'Almond Croissant', category: 'المخبوزات والحلويات', priceMinor: 1900, costMinor: 600,
    stockQty: 30, minStockQty: 8, printerRoute: 'KITCHEN', imageKey: 'almond_croissant', accentColor: '#A16207', active: true,
  },
  {
    id: 'p-16', sku: 'BAK-005', barcode: '6281001000168', nameAr: 'براوني فادج',
    nameEn: 'Fudge Brownie', category: 'المخبوزات والحلويات', priceMinor: 1600, costMinor: 450,
    stockQty: 38, minStockQty: 10, printerRoute: 'KITCHEN', imageKey: 'fudge_brownie', accentColor: '#78350F', active: true,
  },
  {
    id: 'p-17', sku: 'FOD-003', barcode: '6281001000175', nameAr: 'توست أفوكادو',
    nameEn: 'Avocado Toast', category: 'الساندويتشات', priceMinor: 2900, costMinor: 1150,
    stockQty: 22, minStockQty: 6, printerRoute: 'KITCHEN', imageKey: 'avocado_toast', accentColor: '#4D7C0F', active: true,
  },
  {
    id: 'p-18', sku: 'RET-003', barcode: '6281001000182', nameAr: 'حقيبة قماشية بشعار رَزْد',
    nameEn: 'RAZD Canvas Tote Bag', category: 'منتجات التجزئة', priceMinor: 4900, costMinor: 1900,
    stockQty: 26, minStockQty: 5, printerRoute: 'CASHIER', imageKey: 'tote_bag', accentColor: '#1F2937', active: true,
  },
];

state.products.push(...extraProducts);

const renameProduct = (id: string, patch: Partial<Product>) => {
  const product = state.products.find((p) => p.id === id);
  if (product) Object.assign(product, patch);
};
renameProduct('p-7', { imageKey: 'flat_white' });
renameProduct('p-8', { imageKey: 'cortado' });
renameProduct('p-9', { nameAr: 'برغر حلوم مشوي', nameEn: 'Grilled Halloumi Burger', imageKey: 'halloumi_burger' });
renameProduct('p-10', { imageKey: 'chocolate_cookie' });
renameProduct('p-11', {
  nameAr: 'ترمس قهوة زجاجي معزول',
  nameEn: 'Insulated Glass Travel Mug',
  imageKey: 'keepcup',
});
renameProduct('p-12', { imageKey: 'matcha_latte' });

const coffeeProducts = state.products.filter((p) => p.category === 'القهوة والمشروبات');
const foodProducts = state.products.filter(
  (p) => p.category === 'المخبوزات والحلويات' || p.category === 'الساندويتشات'
);
const retailProducts = state.products.filter((p) => p.category === 'منتجات التجزئة');

for (const [idx, p] of extraProducts.entries()) {
  p.branchStock = {
    'br-riyadh': p.stockQty,
    'br-jeddah': Math.max(8, Math.round(p.stockQty * 0.6)),
    'br-warehouse': Math.max(30, p.stockQty * 2 + (idx % 3) * 8),
  };
  if (coffeeProducts.includes(p)) {
    p.modifierGroups = state.products.find((x) => x.id === 'p-1')!.modifierGroups;
    p.recipe = [
      { rawMaterialId: 'rm-beans', qtyPerUnit: 0.022 },
      { rawMaterialId: 'rm-cups', qtyPerUnit: 1 },
      ...(p.id === 'p-14' ? [{ rawMaterialId: 'rm-milk', qtyPerUnit: 0.2 }] : []),
    ];
  } else if (foodProducts.includes(p)) {
    p.modifierGroups = state.products.find((x) => x.id === 'p-3')!.modifierGroups;
    p.recipe = [{ rawMaterialId: p.id === 'p-17' ? 'rm-bread' : 'rm-butter', qtyPerUnit: p.id === 'p-17' ? 1 : 0.05 }];
  }
}

/* ----------------------------- customers ----------------------------- */

const extraCustomers: Customer[] = [
  { id: 'c-5', name: 'عبدالله الحربي', phone: '0554443322', vatNumber: '', loyaltyPoints: 0, creditBalanceMinor: 0, creditLimitMinor: 50000, totalSpentMinor: 0, visitsCount: 0, createdAt: isoAt(60, 9, 0) },
  { id: 'c-6', name: 'ريم العنزي', phone: '0501112233', vatNumber: '', loyaltyPoints: 0, creditBalanceMinor: 0, creditLimitMinor: 50000, totalSpentMinor: 0, visitsCount: 0, createdAt: isoAt(52, 9, 0) },
  { id: 'c-7', name: 'محمد الشمري', phone: '0532221100', vatNumber: '', loyaltyPoints: 0, creditBalanceMinor: 0, creditLimitMinor: 50000, totalSpentMinor: 0, visitsCount: 0, createdAt: isoAt(48, 9, 0) },
  { id: 'c-8', name: 'لطيفة المطيري', phone: '0563334455', vatNumber: '', loyaltyPoints: 0, creditBalanceMinor: 0, creditLimitMinor: 50000, totalSpentMinor: 0, visitsCount: 0, createdAt: isoAt(44, 9, 0) },
  { id: 'c-9', name: 'شركة نواة للاستثمار (B2B)', phone: '0114455667', vatNumber: '310443322100003', loyaltyPoints: 0, creditBalanceMinor: 0, creditLimitMinor: 300000, totalSpentMinor: 0, visitsCount: 0, createdAt: isoAt(38, 9, 0) },
  { id: 'c-10', name: 'عمر الغامدي', phone: '0545556677', vatNumber: '', loyaltyPoints: 0, creditBalanceMinor: 0, creditLimitMinor: 50000, totalSpentMinor: 0, visitsCount: 0, createdAt: isoAt(30, 9, 0) },
  { id: 'c-11', name: 'هدى الزهراني', phone: '0526667788', vatNumber: '', loyaltyPoints: 0, creditBalanceMinor: 0, creditLimitMinor: 50000, totalSpentMinor: 0, visitsCount: 0, createdAt: isoAt(22, 9, 0) },
  { id: 'c-12', name: 'مجموعة أفق التعليمية (B2B)', phone: '0128899001', vatNumber: '310556677800003', loyaltyPoints: 0, creditBalanceMinor: 0, creditLimitMinor: 200000, totalSpentMinor: 0, visitsCount: 0, createdAt: isoAt(15, 9, 0) },
];
state.customers.push(...extraCustomers);

const extraSuppliers: Supplier[] = [
  { id: 'sup-4', name: 'مزرعة الروابي للألبان', phone: '0113344556', vatNumber: '310111222300003', balanceMinor: 38500, createdAt: isoAt(55, 9, 0) },
  { id: 'sup-5', name: 'شركة التغليف الأخضر', phone: '0116677889', vatNumber: '310888999000003', balanceMinor: 21400, createdAt: isoAt(33, 9, 0) },
];
state.suppliers.push(...extraSuppliers);

/* ------------------------------ invoices ----------------------------- */

const b2bCustomers = state.customers.filter((c) => c.vatNumber);
const consumerCustomers = state.customers.filter((c) => !c.vatNumber);
const cashiers = state.users.filter((u) => u.active);

let icv = Math.max(...state.invoices.map((i) => i.icv));
let prevHash = state.invoices[0].hash;

const deliveryChannels: DeliveryChannel[] = ['KEETA', 'JAHEZ', 'HUNGERSTATION', 'DIRECT'];

function makeInvoice(daysAgo: number, hour: number, minute: number) {
  const lineItems: InvoiceLineItem[] = [];
  const itemCount = weighted([
    [1, 1],
    [2, 3],
    [3, 4],
    [4, 2],
  ]);
  const used = new Set<string>();
  for (let i = 0; i < itemCount; i++) {
    const product = weighted([
      [pick(coffeeProducts), 6],
      [pick(foodProducts), 3],
      [pick(retailProducts), 1],
    ]);
    if (used.has(product.id)) continue;
    used.add(product.id);
    const qty = product.category === 'منتجات التجزئة' ? 1 : weighted([[1, 6], [2, 3], [3, 1]]);
    lineItems.push({
      productId: product.id,
      sku: product.sku,
      nameAr: product.nameAr,
      nameEn: product.nameEn,
      qty,
      unitPriceMinor: product.priceMinor,
      unitCostMinor: product.costMinor,
      lineDiscountMinor: 0,
      lineTotalMinor: product.priceMinor * qty,
      printerRoute: product.printerRoute,
      modifiers:
        product.category === 'القهوة والمشروبات' && rnd() > 0.55
          ? [{ optionId: 'opt-lrg', nameAr: 'حجم كبير', nameEn: 'Large', priceDeltaMinor: 400 }]
          : undefined,
    });
  }
  if (lineItems.length === 0) {
    const p = coffeeProducts[0];
    lineItems.push({
      productId: p.id, sku: p.sku, nameAr: p.nameAr, nameEn: p.nameEn, qty: 1,
      unitPriceMinor: p.priceMinor, unitCostMinor: p.costMinor, lineDiscountMinor: 0,
      lineTotalMinor: p.priceMinor, printerRoute: p.printerRoute,
    });
  }

  const isCompany = rnd() < 0.16;
  const customer = isCompany ? pick(b2bCustomers) : rnd() < 0.55 ? pick(consumerCustomers) : undefined;
  const subtotal = lineItems.reduce((s, i) => s + i.lineTotalMinor, 0);
  const couponCode = !isCompany && subtotal >= 3000 && rnd() < 0.18 ? 'RAZD10' : undefined;
  const cartDiscountMinor = couponCode ? Math.round(subtotal * 0.1) : 0;
  const totals = computeCartTotals({ items: lineItems, cartDiscountMinor, vatBps: state.config.vatBps });
  const cogsMinor = lineItems.reduce((s, i) => s + i.unitCostMinor * i.qty, 0);

  const orderType: OrderType = weighted<OrderType>([
    ['TAKEAWAY', 5],
    ['DINE_IN', 3],
    ['DELIVERY', 2],
  ]);
  const method: PaymentMethod = isCompany
    ? weighted<PaymentMethod>([['CREDIT', 6], ['CARD_MADA', 3], ['INSTAPAY', 1]])
    : weighted<PaymentMethod>([['CARD_MADA', 5], ['CASH', 3], ['INSTAPAY', 1]]);

  const cashier = pick(cashiers);
  const ts = isoAt(daysAgo, hour, minute);
  icv += 1;
  const invoiceNumber = `INV-${String(icv).padStart(4, '0')}`;
  const hash = sha256(`${prevHash}|${icv}|INVOICE|${totals.grandTotalMinor}|${totals.vatMinor}|${ts}`);
  const qrCodeBase64 = encodeZatcaTlv({
    sellerName: state.config.sellerName,
    vatNumber: state.config.vatNumber,
    timestampIso: ts,
    totalMinor: totals.grandTotalMinor,
    vatMinor: totals.vatMinor,
  });

  const invoice: Invoice = {
    id: `inv-${crypto.randomUUID().slice(0, 8)}`,
    icv,
    invoiceNumber,
    docType: 'INVOICE',
    invoiceSubtype: isCompany ? 'B2B' : 'B2C',
    branchId: rnd() < 0.78 ? 'br-riyadh' : 'br-jeddah',
    userId: cashier.id,
    cashierName: cashier.name,
    customerId: customer?.id,
    customerName: customer?.name,
    buyerName: isCompany ? customer?.name : undefined,
    buyerVat: isCompany ? customer?.vatNumber : undefined,
    orderType,
    deliveryChannel: orderType === 'DELIVERY' ? pick(deliveryChannels) : undefined,
    deliveryRef: orderType === 'DELIVERY' ? `DLV-${randInt(1000, 9999)}` : undefined,
    tableNo: orderType === 'DINE_IN' ? `T${randInt(1, 6)}` : undefined,
    items: lineItems,
    payments: [{ method, amountMinor: totals.grandTotalMinor }],
    subtotalMinor: totals.grossSubtotalMinor,
    discountMinor: totals.totalDiscountMinor,
    vatMinor: totals.vatMinor,
    totalMinor: totals.grandTotalMinor,
    cogsMinor,
    pointsEarned: Math.floor(totals.grandTotalMinor / state.config.loyaltyUnitMinor),
    pointsRedeemed: 0,
    couponCode,
    prevHash,
    hash,
    qrCodeBase64,
    taxStatus: rnd() < 0.04 ? (rnd() < 0.5 ? 'PENDING' : 'FAILED') : 'SUBMITTED',
    createdAt: ts,
  };
  prevHash = hash;
  state.invoices.unshift(invoice);

  state.journalEntries.unshift({
    id: `je-${invoice.id}`,
    entryNumber: `JE-${String(state.journalEntries.length + 1).padStart(4, '0')}`,
    refType: 'POS_SALE',
    refId: invoice.id,
    memo: `مبيعات نقطة البيع ${invoiceNumber}`,
    lines: buildSaleJournalLines({
      payments: invoice.payments,
      netSalesMinor: totals.taxableMinor,
      vatMinor: totals.vatMinor,
      cogsMinor,
    }),
    createdAt: ts,
  });

  for (const item of lineItems) {
    const product = state.products.find((p) => p.id === item.productId)!;
    state.stockMovements.push({
      id: `sm-${invoice.id}-${product.id}`,
      productId: product.id,
      productName: product.nameAr,
      sku: product.sku,
      deltaQty: -item.qty,
      balanceAfter: Math.max(0, (product.branchStock?.[invoice.branchId ?? 'br-riyadh'] ?? product.stockQty) - item.qty),
      type: 'SALE',
      branchId: invoice.branchId,
      reference: invoiceNumber,
      reason: 'بيع نقطة بيع',
      createdAt: ts,
    });
  }

  return invoice;
}

for (let daysAgo = 34; daysAgo >= 1; daysAgo--) {
  const weekend = [4, 5].includes(new Date(isoAt(daysAgo, 12, 0)).getUTCDay()) ? 1 : 0;
  const count = randInt(15, 22) + weekend;
  for (let i = 0; i < count; i++) {
    makeInvoice(daysAgo, randInt(7, 21), randInt(0, 59));
  }
}
for (let i = 0; i < 26; i++) {
  makeInvoice(0, randInt(8, 15), randInt(0, 59));
}

/* --------------------------- expenses & payroll --------------------------- */

const expenseSeeds: Array<[string, string, number, number]> = [
  ['إيجار', 'إيجار الفرع الرئيسي — الرياض (شهري)', 850000, 30],
  ['مرافق وتشغيل', 'فاتورة الكهرباء والمياه', 143000, 27],
  ['مرافق وتشغيل', 'اشتراك الإنترنت ونظام نقاط البيع', 45000, 24],
  ['صيانة', 'صيانة دورية لماكينة الإسبريسو والمطحنة', 68000, 20],
  ['تسويق', 'حملة إعلانات رقمية — إنستقرام وسناب', 220000, 16],
  ['مستلزمات', 'أكواب وتغليف ومستلزمات تشغيل', 32000, 12],
  ['تأمين', 'تأمين الأصول والمخزون السنوي', 120000, 9],
  ['تسويق', 'تصوير منتجات وتحديث قائمة المشروبات', 75000, 5],
];

for (const [category, description, netMinor, daysAgo] of expenseSeeds) {
  const vatMinor = calcVatMinor(netMinor, state.config.vatBps);
  const expense = {
    id: `exp-${crypto.randomUUID().slice(0, 8)}`,
    category,
    description,
    amountMinor: netMinor,
    vatMinor,
    userId: pick(cashiers).id,
    createdAt: isoAt(daysAgo, 11, 30),
  };
  state.expenses.push(expense);
  state.journalEntries.unshift({
    id: `je-${expense.id}`,
    entryNumber: `JE-${String(state.journalEntries.length + 1).padStart(4, '0')}`,
    refType: 'EXPENSE',
    refId: expense.id,
    memo: `مصروف تشغيلي: ${description}`,
    lines: buildExpenseJournalLines(netMinor, vatMinor),
    createdAt: expense.createdAt,
  });
}

const payrollItems = computeStaffCommissions(state.users, state.invoices);
const payroll = {
  id: 'pay-seed-1',
  periodLabel: 'نوفمبر 2026',
  totalBaseMinor: payrollItems.reduce((s, i) => s + i.baseSalaryMinor, 0),
  totalCommissionMinor: payrollItems.reduce((s, i) => s + i.commissionMinor, 0),
  grandTotalMinor: payrollItems.reduce((s, i) => s + i.totalMinor, 0),
  staffCount: payrollItems.length,
  items: payrollItems,
  createdBy: 'أحمد العتيبي',
  createdAt: isoAt(2, 18, 0),
};
state.payrollRuns.push(payroll);
state.journalEntries.unshift({
  id: 'je-pay-seed-1',
  entryNumber: `JE-${String(state.journalEntries.length + 1).padStart(4, '0')}`,
  refType: 'PAYROLL',
  refId: payroll.id,
  memo: `رواتب ومستحقات ${payroll.periodLabel}`,
  lines: buildPayrollJournalLines(payroll.grandTotalMinor),
  createdAt: payroll.createdAt,
});

/* ---------------------------- purchase orders ---------------------------- */

const purchaseSeeds: Array<{ supplier: Supplier; items: Array<[Product, number, number]>; daysAgo: number }> = [
  {
    supplier: state.suppliers[0],
    items: [[state.products.find((p) => p.id === 'p-5')!, 24, 3100]],
    daysAgo: 21,
  },
  {
    supplier: state.suppliers[1],
    items: [
      [state.products.find((p) => p.id === 'p-3')!, 40, 520],
      [state.products.find((p) => p.id === 'p-15')!, 30, 600],
    ],
    daysAgo: 10,
  },
  {
    supplier: extraSuppliers[1],
    items: [
      [state.products.find((p) => p.id === 'p-18')!, 20, 1900],
      [state.products.find((p) => p.id === 'p-11')!, 12, 4100],
    ],
    daysAgo: 4,
  },
];

purchaseSeeds.forEach((po, index) => {
  const items = po.items.map(([product, qty, unitCostMinor]) => ({
    productId: product.id,
    productName: product.nameAr,
    qty,
    unitCostMinor,
    lineTotalMinor: qty * unitCostMinor,
  }));
  const netMinor = items.reduce((s, i) => s + i.lineTotalMinor, 0);
  const vatMinor = calcVatMinor(netMinor, state.config.vatBps);
  const order: PurchaseOrder = {
    id: `po-${crypto.randomUUID().slice(0, 8)}`,
    reference: `PO-${String(index + 1).padStart(4, '0')}`,
    supplierId: po.supplier.id,
    supplierName: po.supplier.name,
    items,
    subtotalMinor: netMinor,
    vatMinor,
    totalMinor: netMinor + vatMinor,
    notes: 'أمر توريد دوري — استلام جزئي',
    createdAt: isoAt(po.daysAgo, 10, 15),
  };
  state.purchaseOrders.push(order);
  state.journalEntries.unshift({
    id: `je-${order.id}`,
    entryNumber: `JE-${String(state.journalEntries.length + 1).padStart(4, '0')}`,
    refType: 'PURCHASE_ORDER',
    refId: order.id,
    memo: `أمر شراء ${order.reference} — ${po.supplier.name}`,
    lines: buildPurchaseJournalLines(netMinor, vatMinor),
    createdAt: order.createdAt,
  });
});

/* ------------------------------- shifts ------------------------------- */

const openShift = state.shifts.find((s) => s.status === 'OPEN')!;
const closedShifts: Shift[] = [];
for (let d = 1; d <= 9; d++) {
  const dayInvoices = state.invoices.filter((i) => new Date(i.createdAt).toISOString().slice(0, 10) === isoAt(d, 0, 0).slice(0, 10));
  if (dayInvoices.length === 0) continue;
  const expectedCash = dayInvoices
    .filter((i) => i.payments[0].method === 'CASH')
    .reduce((s, i) => s + i.totalMinor, 0);
  const expectedCard = dayInvoices
    .filter((i) => i.payments[0].method === 'CARD_MADA')
    .reduce((s, i) => s + i.totalMinor, 0);
  const expectedInstapay = dayInvoices
    .filter((i) => i.payments[0].method === 'INSTAPAY')
    .reduce((s, i) => s + i.totalMinor, 0);
  const variance = randInt(-900, 350);
  closedShifts.push({
    id: `sh-seed-${d}`,
    userId: 'u-owner',
    cashierName: 'أحمد العتيبي',
    openedAt: isoAt(d, 7, 30),
    closedAt: isoAt(d, 23, 5),
    status: 'CLOSED',
    openingCashMinor: 100000,
    cashMovements: [],
    expectedCashMinor: expectedCash + 100000,
    expectedCardMinor: expectedCard,
    expectedInstapayMinor: expectedInstapay,
    declaredCashMinor: expectedCash + 100000 + variance,
    declaredCardMinor: expectedCard,
    declaredInstapayMinor: expectedInstapay,
    cashVarianceMinor: variance,
    cardVarianceMinor: 0,
    instapayVarianceMinor: 0,
    salesCount: dayInvoices.length,
    netSalesMinor: dayInvoices.reduce((s, i) => s + i.subtotalMinor - i.discountMinor, 0),
  });
}
state.shifts = [openShift, ...closedShifts];

openShift.expectedCashMinor = state.invoices
  .filter((i) => new Date(i.createdAt).toISOString().slice(0, 10) === new Date().toISOString().slice(0, 10))
  .filter((i) => i.payments[0].method === 'CASH')
  .reduce((s, i) => s + i.totalMinor, 0) + openShift.openingCashMinor;
openShift.expectedCardMinor = state.invoices
  .filter((i) => new Date(i.createdAt).toISOString().slice(0, 10) === new Date().toISOString().slice(0, 10))
  .filter((i) => i.payments[0].method === 'CARD_MADA')
  .reduce((s, i) => s + i.totalMinor, 0);
openShift.salesCount = state.invoices.filter(
  (i) => new Date(i.createdAt).toISOString().slice(0, 10) === new Date().toISOString().slice(0, 10)
).length;

/* --------------------------------- KDS --------------------------------- */

const kdsStatuses = ['NEW', 'PREPARING', 'READY', 'SERVED'] as const;
const recentInvoices = state.invoices.slice(0, 10);
const kdsTickets: KdsOrder[] = [];
recentInvoices.forEach((invoice, index) => {
  const items = invoice.items
    .filter((i) => i.printerRoute === 'KITCHEN' || i.printerRoute === 'BAR')
    .map((i) => ({
      nameAr: i.nameAr,
      nameEn: i.nameEn,
      qty: i.qty,
      station: i.printerRoute as 'KITCHEN' | 'BAR',
      modifiers: i.modifiers,
    }));
  if (items.length === 0) return;
  const status = kdsStatuses[index % kdsStatuses.length];
  kdsTickets.push({
    id: `kds-seed-${invoice.id}`,
    invoiceId: invoice.id,
    invoiceNumber: invoice.invoiceNumber,
    orderType: invoice.orderType,
    deliveryChannel: invoice.deliveryChannel,
    tableNo: invoice.tableNo,
    customerName: invoice.customerName,
    items,
    status,
    createdAt: invoice.createdAt,
    updatedAt: invoice.createdAt,
  });
});
state.kdsOrders = kdsTickets;

/* --------------------- attendance, waste, audit logs --------------------- */

const closedFromAttendance = [1, 2, 3, 4, 5].map((d, i) => ({
  id: `att-seed-${i + 10}`,
  userId: ['u-owner', 'u-mgr', 'u-cashier'][i % 3],
  userName: ['أحمد العتيبي', 'سارة القحطاني', 'خالد الشهري'][i % 3],
  clockIn: isoAt(d, 8, 0),
  clockOut: isoAt(d, 16, 10),
  durationMinutes: 490,
  branchId: 'br-riyadh',
}));
state.attendanceLogs.push(...closedFromAttendance);

const wasteSeeds = [
  { productId: 'p-6', reason: 'انتهاء صلاحية — تحضير يوم أمس', qty: 2 },
  { productId: 'p-3', reason: 'تلف أثناء النقل', qty: 3 },
  { productId: 'p-12', reason: 'خطأ تحضير من الباريستا', qty: 1 },
];
for (const w of wasteSeeds) {
  const product = state.products.find((p) => p.id === w.productId)!;
  const totalCostMinor = product.costMinor * w.qty;
  const waste = {
    id: `waste-${crypto.randomUUID().slice(0, 8)}`,
    productId: product.id,
    productName: product.nameAr,
    qty: w.qty,
    unitCostMinor: product.costMinor,
    totalCostMinor,
    reason: w.reason,
    userName: 'سارة القحطاني',
    branchId: 'br-riyadh',
    createdAt: isoAt(randInt(1, 6), 18, 0),
  };
  state.wasteLogs.push(waste);
  state.journalEntries.unshift({
    id: `je-${waste.id}`,
    entryNumber: `JE-${String(state.journalEntries.length + 1).padStart(4, '0')}`,
    refType: 'WASTE',
    refId: waste.id,
    memo: `هدر مخزون: ${product.nameAr} (${w.qty})`,
    lines: buildWasteJournalLines(totalCostMinor),
    createdAt: waste.createdAt,
  });
}

const auditExtras = [
  ['PRICE_UPDATE', 'تحديث أسعار منتجات المخبوزات بنسبة 5%', 'SENSITIVE', 6],
  ['STOCK_ADJUSTMENT', 'جرد يدوي لمخزون الفرع الرئيسي — تسوية 3 أصناف', 'SENSITIVE', 8],
  ['COUPON_CREATE', 'إنشاء كوبون حملة الصباح MORNING15', 'INFO', 11],
  ['USER_UPDATE', 'تحديث صلاحيات الكاشير خالد الشهري', 'SENSITIVE', 13],
  ['SUPPLIER_PAYMENT', 'سداد دفعة 2,500 ر.س لشركة سلالة للبن المختص', 'INFO', 15],
  ['EXPORT_CSV', 'تصدير تقرير المبيعات الشهري', 'INFO', 17],
  ['BRANCH_TRANSFER', 'استلام تحويل TRF-0001 في فرع الرياض', 'INFO', 2],
  ['TAX_SUBMIT', 'إرسال الفواتير الضريبية لمنصة فاتورة', 'INFO', 3],
];
for (const [actionType, summary, severity, daysAgo] of auditExtras) {
  state.auditLogs.push({
    id: `aud-${crypto.randomUUID().slice(0, 8)}`,
    timestamp: isoAt(daysAgo, randInt(9, 19), randInt(0, 59)),
    userId: 'u-owner',
    userName: 'أحمد العتيبي',
    userRole: 'OWNER',
    branchName: state.config.branchName,
    actionType: actionType as string,
    summary: summary as string,
    severity: severity as 'INFO' | 'SENSITIVE',
  });
}

/* --------------------------- carts, quotes, misc --------------------------- */

state.heldCarts.push(
  {
    id: 'held-1',
    label: 'طلب مكتب المدار — ضيافة اجتماع',
    customerId: 'c-2',
    orderType: 'TAKEAWAY',
    discountMinor: 0,
    items: [
      { productId: 'p-1', qty: 6, lineDiscountMinor: 0 },
      { productId: 'p-15', qty: 6, lineDiscountMinor: 0 },
    ],
    createdAt: isoAt(0, 9, 40),
  },
  {
    id: 'held-2',
    label: 'طاولة T5 — حجز 6 أشخاص',
    orderType: 'DINE_IN',
    tableNo: 'T5',
    discountMinor: 0,
    items: [
      { productId: 'p-14', qty: 2, lineDiscountMinor: 0 },
      { productId: 'p-16', qty: 3, lineDiscountMinor: 0 },
    ],
    createdAt: isoAt(0, 10, 5),
  }
);

state.tables = state.tables.map((t) =>
  t.number === 'T5'
    ? { ...t, status: 'OCCUPIED' as const, activeOrderLabel: 'طلب محفوظ — حجز 6 أشخاص', activeTotalMinor: 9400 }
    : t.number === 'T6'
      ? { ...t, status: 'OCCUPIED' as const, activeOrderLabel: 'اجتماع فريق نواة', activeTotalMinor: 18600 }
      : t
);

state.customerDisplay = {
  mode: 'CART',
  items: [
    { nameAr: 'سبانش لاتيه مثلج', nameEn: 'Iced Spanish Latte', qty: 2, lineTotalMinor: 4800 },
    { nameAr: 'كرواسون لوز', nameEn: 'Almond Croissant', qty: 2, lineTotalMinor: 3800 },
    { nameAr: 'براوني فادج', nameEn: 'Fudge Brownie', qty: 1, lineTotalMinor: 1600 },
  ],
  subtotalMinor: 10200,
  discountMinor: 0,
  vatMinor: calcVatMinor(10200, state.config.vatBps),
  totalMinor: 10200 + calcVatMinor(10200, state.config.vatBps),
  updatedAt: new Date().toISOString(),
};

state.branchTransfers.push(
  {
    id: 'tr-seed-2',
    reference: 'TRF-0002',
    fromBranchId: 'br-riyadh',
    fromBranchName: 'الفرع الرئيسي — الرياض',
    toBranchId: 'br-jeddah',
    toBranchName: 'فرع جدة — التحلية',
    productId: 'p-18',
    productName: 'حقيبة قماشية بشعار رَزْد',
    qty: 8,
    status: 'RECEIVED',
    notes: 'تزويد فرع جدة لإطلاق مجموعة الهدايا',
    createdBy: 'سارة القحطاني',
    createdAt: isoAt(5, 9, 0),
    receivedAt: isoAt(4, 12, 30),
  },
  {
    id: 'tr-seed-3',
    reference: 'TRF-0003',
    fromBranchId: 'br-warehouse',
    fromBranchName: 'المستودع المركزي — الرياض',
    toBranchId: 'br-riyadh',
    toBranchName: 'الفرع الرئيسي — الرياض',
    productId: 'p-13',
    productName: 'كولد برو بالبرتقال',
    qty: 24,
    status: 'IN_TRANSIT',
    notes: 'تعزيز مخزون الواجهة قبل نهاية الأسبوع',
    createdBy: 'أحمد العتيبي',
    createdAt: isoAt(0, 8, 10),
  }
);

/* --------------------- rebuild customer aggregates --------------------- */

for (const customer of state.customers) {
  const own = state.invoices.filter((i) => i.customerId === customer.id);
  const spent = own.reduce((s, i) => s + i.totalMinor, 0);
  customer.visitsCount = Math.round(customer.visitsCount + own.length);
  customer.totalSpentMinor = customer.totalSpentMinor + spent;
  customer.loyaltyPoints += own.reduce((s, i) => s + i.pointsEarned - i.pointsRedeemed, 0);
  if (customer.vatNumber) {
    customer.creditBalanceMinor =
      own.filter((i) => i.payments[0].method === 'CREDIT').reduce((s, i) => s + i.totalMinor, 0) + customer.creditBalanceMinor;
  }
}

/* ------------------------------ write store ------------------------------ */

fs.mkdirSync(dataDir, { recursive: true });
if (fs.existsSync(storePath)) {
  const backupPath = path.join(
    dataDir,
    `razd-store.backup-${new Date().toISOString().replace(/[:.]/g, '-')}.json`
  );
  fs.copyFileSync(storePath, backupPath);
  console.log(`backup: ${backupPath}`);
}
fs.writeFileSync(storePath, JSON.stringify(state, null, 2), 'utf8');
for (const suffix of ['', '-wal', '-shm']) {
  const dbFile = path.join(dataDir, `razd.db${suffix}`);
  if (fs.existsSync(dbFile)) fs.unlinkSync(dbFile);
}

const revenue = state.invoices.reduce((s, i) => s + i.totalMinor, 0);
console.log(
  JSON.stringify(
    {
      store: storePath,
      products: state.products.length,
      customers: state.customers.length,
      invoices: state.invoices.length,
      revenueSar: Math.round(revenue / 100),
      journalEntries: state.journalEntries.length,
      shifts: state.shifts.length,
      kdsOrders: state.kdsOrders.length,
      expenses: state.expenses.length,
      purchaseOrders: state.purchaseOrders.length,
      payrollRuns: state.payrollRuns.length,
    },
    null,
    2
  )
);
