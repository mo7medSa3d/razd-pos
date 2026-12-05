import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { gunzipSync, gzipSync } from 'node:zlib';
import type {
  AttendanceLog,
  AuditLogEntry,
  Branch,
  BranchTransfer,
  Coupon,
  CountryCode,
  Customer,
  CustomerDisplayState,
  DeliveryChannel,
  ErpState,
  Invoice,
  InvoiceLineItem,
  InvoiceSubtype,
  JournalEntry,
  JournalLine,
  KdsOrder,
  KdsStatus,
  ModifierGroup,
  OrderType,
  PaymentMethod,
  PayrollRun,
  Product,
  PurchaseOrder,
  Quotation,
  RawMaterial,
  RecipeIngredient,
  SelectedModifier,
  Shift,
  StaffUser,
  Supplier,
  TenderPayment,
  TerminalConfig,
  WasteLog,
} from '../types/erp';
import {
  buildCreditNoteJournalLines,
  buildExpenseJournalLines,
  buildPayrollJournalLines,
  buildPurchaseJournalLines,
  buildSaleJournalLines,
  buildWasteJournalLines,
  calcVatMinor,
  calcWeightedAverageCost,
  computeCartTotals,
  computeModifierDeltaMinor,
  computeStaffCommissions,
  DEFAULT_CHART_OF_ACCOUNTS,
  encodeZatcaTlv,
  validateJournalLines,
} from './erpEngine';

function getDataDir(): string {
  return process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(process.cwd(), 'data');
}

function getStorePath(): string {
  return path.join(getDataDir(), 'razd-store.json');
}

function getDbPath(): string {
  return path.join(getDataDir(), 'razd.db');
}

function getBackupDir(backupDir?: string): string {
  if (backupDir) return path.resolve(backupDir);
  if (process.env.BACKUP_DIR) return path.resolve(process.env.BACKUP_DIR);
  return path.join(process.cwd(), 'backups');
}

const MAX_SQLITE_BACKUPS = 15;
const SAFE_BACKUP_FILENAME_RE = /^razd-backup-[a-zA-Z0-9._-]+\.db\.gz$/;
const SQLITE_MAGIC = Buffer.from('SQLite format 3\0', 'ascii');

export interface BackupEntry {
  filename: string;
  bytes: number;
  createdAt: string;
}

export interface StorageInfo {
  engine: 'sqlite-wal';
  dbBytes: number;
  invoiceCount: number;
  backupCount: number;
  lastBackupAt: string | null;
}

function openSqliteDb(dbPath: string): DatabaseSync {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA busy_timeout = 5000;
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    CREATE TABLE IF NOT EXISTS erp_store (
      id TEXT PRIMARY KEY,
      state_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS invoices_index (
      id TEXT PRIMARY KEY,
      invoice_number TEXT NOT NULL,
      created_at TEXT NOT NULL,
      branch_id TEXT,
      total_minor INTEGER NOT NULL,
      vat_minor INTEGER NOT NULL,
      doc_type TEXT NOT NULL,
      tax_status TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_invoices_created ON invoices_index (created_at DESC);
  `);
  return db;
}

function readStateFromSqliteFile(filePath: string, verifyIntegrity = false): ErpState | null {
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(filePath);
    if (verifyIntegrity) {
      const chk = db.prepare('PRAGMA quick_check').get() as { quick_check?: string } | undefined;
      if (chk?.quick_check !== 'ok') return null;
    }
    const row = db
      .prepare('SELECT state_json FROM erp_store WHERE id = ?')
      .get('main') as { state_json?: string } | undefined;
    if (!row?.state_json) return null;
    const parsed = JSON.parse(row.state_json) as unknown;
    return isValidErpState(parsed) ? parsed : null;
  } catch {
    return null;
  } finally {
    db?.close();
  }
}

function isValidErpState(parsed: unknown): parsed is ErpState {
  const p = parsed as ErpState | null;
  return Boolean(
    p &&
      p.config &&
      Array.isArray(p.products) &&
      Array.isArray(p.branches) &&
      Array.isArray(p.rawMaterials) &&
      Array.isArray(p.auditLogs)
  );
}

function uid(prefix: string): string {
  return `${prefix}-${crypto.randomUUID().slice(0, 8)}`;
}

function sha256(raw: string): string {
  return crypto.createHash('sha256').update(raw, 'utf8').digest('hex');
}

const PIN_HASH_PREFIX = 'scrypt$';
const PIN_SCRYPT_KEYLEN = 32;

function isHashedPin(stored: string): boolean {
  return typeof stored === 'string' && stored.startsWith(PIN_HASH_PREFIX) && stored.split('$').length === 3;
}

function hashPin(pin: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(pin, salt, PIN_SCRYPT_KEYLEN).toString('hex');
  return `${PIN_HASH_PREFIX}${salt}$${derived}`;
}

function verifyPinAgainstStored(pin: string, stored: string): boolean {
  if (typeof pin !== 'string' || typeof stored !== 'string' || !pin || !stored) return false;
  if (isHashedPin(stored)) {
    const [, salt, hashHex] = stored.split('$');
    if (!salt || !hashHex) return false;
    const expected = Buffer.from(hashHex, 'hex');
    const actual = crypto.scryptSync(pin, salt, expected.length);
    return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
  }
  const a = crypto.createHash('sha256').update(pin, 'utf8').digest();
  const b = crypto.createHash('sha256').update(stored, 'utf8').digest();
  return crypto.timingSafeEqual(a, b);
}

function isoDaysAgo(daysAgo: number, hours = 11, mins = 20): string {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() - daysAgo);
  d.setUTCHours(hours, mins, 0, 0);
  return d.toISOString();
}

export function createInitialSeedState(): ErpState {
  const config: TerminalConfig = {
    tenantId: process.env.TENANT_ID?.trim() || 'razd-tenant-01',
    terminalId: 'POS-01',
    activeBranchId: 'br-riyadh',
    branchName: 'الفرع الرئيسي — الرياض',
    sellerName: 'محمصة ومقهى رَزْد المختص',
    sellerNameEn: 'RAZD Specialty Coffee & Bistro',
    vatNumber: '310482917400003',
    country: 'KSA',
    currency: 'SAR',
    vatBps: 1500,
    loyaltyUnitMinor: 1000,
    loyaltyPointValueMinor: 50,
    receiptFooter: 'شكراً لزيارتكم — فاتورة ضريبية إلكترونية معتمدة',
  };

  const branches: Branch[] = [
    {
      id: 'br-riyadh',
      code: 'RYD-01',
      nameAr: 'الفرع الرئيسي — الرياض',
      nameEn: 'Riyadh Flagship',
      city: 'الرياض',
      type: 'STORE',
      phone: '0114829100',
      active: true,
    },
    {
      id: 'br-jeddah',
      code: 'JED-02',
      nameAr: 'فرع جدة — التحلية',
      nameEn: 'Jeddah Tahlia Branch',
      city: 'جدة',
      type: 'STORE',
      phone: '0126619400',
      active: true,
    },
    {
      id: 'br-warehouse',
      code: 'WH-01',
      nameAr: 'المستودع المركزي — الرياض',
      nameEn: 'Central Roastery Warehouse',
      city: 'الرياض',
      type: 'WAREHOUSE',
      phone: '0114829199',
      active: true,
    },
  ];

  const users: StaffUser[] = [
    {
      id: 'u-owner',
      name: 'أحمد العتيبي',
      role: 'OWNER',
      pin: '1234',
      active: true,
      baseSalaryMinor: 650000,
      commissionBps: 150,
      clockedInAt: new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString(),
    },
    {
      id: 'u-mgr',
      name: 'سارة القحطاني',
      role: 'MANAGER',
      pin: '2580',
      active: true,
      baseSalaryMinor: 520000,
      commissionBps: 200,
      clockedInAt: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(),
    },
    {
      id: 'u-cashier',
      name: 'خالد الشهري',
      role: 'CASHIER',
      pin: '1111',
      active: true,
      baseSalaryMinor: 380000,
      commissionBps: 250,
    },
  ];

  const rawMaterials: RawMaterial[] = [
    { id: 'rm-beans', sku: 'RM-001', nameAr: 'حبوب إسبريسو إثيوبي مختص', nameEn: 'Specialty Espresso Beans', unit: 'كجم', stockQty: 24.5, minStockQty: 6, unitCostMinor: 9500 },
    { id: 'rm-milk', sku: 'RM-002', nameAr: 'حليب طازج كامل الدسم', nameEn: 'Fresh Whole Milk', unit: 'لتر', stockQty: 58, minStockQty: 15, unitCostMinor: 750 },
    { id: 'rm-oat', sku: 'RM-003', nameAr: 'حليب شوفان باريستا', nameEn: 'Barista Oat Milk', unit: 'لتر', stockQty: 18, minStockQty: 8, unitCostMinor: 1650 },
    { id: 'rm-butter', sku: 'RM-004', nameAr: 'زبدة فرنسية فاخرة', nameEn: 'French Butter', unit: 'كجم', stockQty: 11.2, minStockQty: 4, unitCostMinor: 5400 },
    { id: 'rm-bread', sku: 'RM-005', nameAr: 'خبز ساوردو طازج', nameEn: 'Artisan Sourdough Loaf', unit: 'قطعة', stockQty: 42, minStockQty: 12, unitCostMinor: 380 },
    { id: 'rm-cups', sku: 'RM-006', nameAr: 'أكواب ورقية حرارية 12oz', nameEn: '12oz Thermal Cups', unit: 'كوب', stockQty: 420, minStockQty: 100, unitCostMinor: 45 },
  ];

  const coffeeModifiers: ModifierGroup[] = [
    {
      id: 'mg-size',
      nameAr: 'الحجم',
      nameEn: 'Size',
      multiSelect: false,
      options: [
        { id: 'opt-reg', nameAr: 'حجم عادي', nameEn: 'Regular', priceDeltaMinor: 0 },
        { id: 'opt-lrg', nameAr: 'حجم كبير', nameEn: 'Large', priceDeltaMinor: 400 },
      ],
    },
    {
      id: 'mg-milk',
      nameAr: 'خيارات الحليب',
      nameEn: 'Milk Choice',
      multiSelect: false,
      options: [
        { id: 'opt-whole', nameAr: 'حليب كامل', nameEn: 'Whole Milk', priceDeltaMinor: 0 },
        { id: 'opt-oat', nameAr: 'حليب شوفان', nameEn: 'Oat Milk', priceDeltaMinor: 300 },
        { id: 'opt-almond', nameAr: 'حليب لوز', nameEn: 'Almond Milk', priceDeltaMinor: 300 },
      ],
    },
    {
      id: 'mg-extra',
      nameAr: 'إضافات',
      nameEn: 'Add-ons',
      multiSelect: true,
      options: [
        { id: 'opt-shot', nameAr: 'شوت إسبريسو إضافي', nameEn: 'Extra Shot', priceDeltaMinor: 400 },
        { id: 'opt-caramel', nameAr: 'صوص كراميل مملح', nameEn: 'Salted Caramel', priceDeltaMinor: 200 },
        { id: 'opt-less-ice', nameAr: 'ثلج أقل', nameEn: 'Less Ice', priceDeltaMinor: 0 },
      ],
    },
  ];

  const foodModifiers: ModifierGroup[] = [
    {
      id: 'mg-prep',
      nameAr: 'التحضير والإضافات',
      nameEn: 'Prep & Extras',
      multiSelect: true,
      options: [
        { id: 'opt-warm', nameAr: 'تسخين إضافي', nameEn: 'Extra Warm', priceDeltaMinor: 0 },
        { id: 'opt-cheese', nameAr: 'إضافة جبن شيدر', nameEn: 'Extra Cheddar', priceDeltaMinor: 300 },
        { id: 'opt-truffle', nameAr: 'صوص ترافل', nameEn: 'Truffle Sauce', priceDeltaMinor: 350 },
        { id: 'opt-no-sauce', nameAr: 'بدون صوص', nameEn: 'No Sauce', priceDeltaMinor: 0 },
      ],
    },
  ];

  const products: Product[] = [
    {
      id: 'p-1',
      sku: 'COF-001',
      barcode: '6281001000014',
      nameAr: 'سبانش لاتيه مثلج',
      nameEn: 'Iced Spanish Latte',
      category: 'القهوة والمشروبات',
      priceMinor: 2400,
      costMinor: 750,
      stockQty: 84,
      minStockQty: 15,
      printerRoute: 'BAR',
      imageKey: 'espresso_latte',
      active: true,
    },
    {
      id: 'p-2',
      sku: 'COF-002',
      barcode: '6281001000021',
      nameAr: 'قهوة مقطرة V60 إثيوبي',
      nameEn: 'Ethiopian V60 Pour-Over',
      category: 'القهوة والمشروبات',
      priceMinor: 2200,
      costMinor: 680,
      stockQty: 62,
      minStockQty: 12,
      printerRoute: 'BAR',
      imageKey: 'arabic_coffee',
      active: true,
    },
    {
      id: 'p-3',
      sku: 'BAK-001',
      barcode: '6281001000038',
      nameAr: 'كرواسون زبدة فرنسي',
      nameEn: 'French Butter Croissant',
      category: 'المخبوزات والحلويات',
      priceMinor: 1600,
      costMinor: 520,
      stockQty: 28,
      minStockQty: 10,
      printerRoute: 'KITCHEN',
      imageKey: 'butter_croissant',
      active: true,
    },
    {
      id: 'p-4',
      sku: 'FOD-001',
      barcode: '6281001000045',
      nameAr: 'ساندويتش ديك رومي وأفوكادو',
      nameEn: 'Sourdough Turkey Avocado',
      category: 'الساندويتشات',
      priceMinor: 3400,
      costMinor: 1250,
      stockQty: 19,
      minStockQty: 8,
      printerRoute: 'KITCHEN',
      imageKey: 'club_sandwich',
      active: true,
    },
    {
      id: 'p-5',
      sku: 'RET-001',
      barcode: '6281001000052',
      nameAr: 'بن إثيوبي قوجي محمص 250 جم',
      nameEn: 'Ethiopian Guji Beans 250g',
      category: 'منتجات التجزئة',
      priceMinor: 6800,
      costMinor: 3100,
      stockQty: 24,
      minStockQty: 6,
      printerRoute: 'CASHIER',
      imageKey: 'coffee_beans',
      active: true,
    },
    {
      id: 'p-6',
      sku: 'BAK-002',
      barcode: '6281001000069',
      nameAr: 'تشيز كيك فستق وعسل',
      nameEn: 'Pistachio Honey Cheesecake',
      category: 'المخبوزات والحلويات',
      priceMinor: 2800,
      costMinor: 980,
      stockQty: 7,
      minStockQty: 10,
      printerRoute: 'KITCHEN',
      imageKey: 'matcha_cake',
      active: true,
    },
    {
      id: 'p-7',
      sku: 'COF-003',
      barcode: '6281001000076',
      nameAr: 'فلات وايت كلاسيك',
      nameEn: 'Classic Flat White',
      category: 'القهوة والمشروبات',
      priceMinor: 1800,
      costMinor: 550,
      stockQty: 95,
      minStockQty: 20,
      printerRoute: 'BAR',
      accentColor: '#1E3A8A',
      active: true,
    },
    {
      id: 'p-8',
      sku: 'COF-004',
      barcode: '6281001000083',
      nameAr: 'كورتادو دبل شوت',
      nameEn: 'Double Cortado',
      category: 'القهوة والمشروبات',
      priceMinor: 1700,
      costMinor: 490,
      stockQty: 74,
      minStockQty: 15,
      printerRoute: 'BAR',
      accentColor: '#334155',
      active: true,
    },
    {
      id: 'p-9',
      sku: 'FOD-002',
      barcode: '6281001000090',
      nameAr: 'حلوم مشوي بالبيستو',
      nameEn: 'Grilled Halloumi Pesto',
      category: 'الساندويتشات',
      priceMinor: 2900,
      costMinor: 1050,
      stockQty: 5,
      minStockQty: 8,
      printerRoute: 'KITCHEN',
      accentColor: '#0F766E',
      active: true,
    },
    {
      id: 'p-10',
      sku: 'BAK-003',
      barcode: '6281001000106',
      nameAr: 'كوكيز شوكولاتة بلجيكية',
      nameEn: 'Belgian Chocolate Cookie',
      category: 'المخبوزات والحلويات',
      priceMinor: 1400,
      costMinor: 420,
      stockQty: 41,
      minStockQty: 12,
      printerRoute: 'KITCHEN',
      accentColor: '#92400E',
      active: true,
    },
    {
      id: 'p-11',
      sku: 'RET-002',
      barcode: '6281001000113',
      nameAr: 'كوب سيراميك حافظ للحرارة',
      nameEn: 'Thermal Ceramic Tumbler',
      category: 'منتجات التجزئة',
      priceMinor: 8500,
      costMinor: 4200,
      stockQty: 14,
      minStockQty: 5,
      printerRoute: 'CASHIER',
      accentColor: '#475569',
      active: true,
    },
    {
      id: 'p-12',
      sku: 'COF-005',
      barcode: '6281001000120',
      nameAr: 'ماتشا لاتيه بارد عضوي',
      nameEn: 'Organic Iced Matcha Latte',
      category: 'القهوة والمشروبات',
      priceMinor: 2600,
      costMinor: 880,
      stockQty: 36,
      minStockQty: 10,
      printerRoute: 'BAR',
      accentColor: '#15803D',
      active: true,
    },
  ];

  const customers: Customer[] = [
    {
      id: 'c-1',
      name: 'فهد الدوسري',
      phone: '0551234567',
      vatNumber: '',
      loyaltyPoints: 145,
      creditBalanceMinor: 0,
      creditLimitMinor: 100000,
      totalSpentMinor: 145000,
      visitsCount: 18,
      createdAt: isoDaysAgo(40),
    },
    {
      id: 'c-2',
      name: 'شركة المدار للتقنية (B2B)',
      phone: '0509876543',
      vatNumber: '310112233400003',
      loyaltyPoints: 420,
      creditBalanceMinor: 34500,
      creditLimitMinor: 250000,
      totalSpentMinor: 420000,
      visitsCount: 11,
      createdAt: isoDaysAgo(35),
    },
    {
      id: 'c-3',
      name: 'نورة السبيعي',
      phone: '0543322110',
      vatNumber: '',
      loyaltyPoints: 82,
      creditBalanceMinor: 0,
      creditLimitMinor: 50000,
      totalSpentMinor: 82000,
      visitsCount: 9,
      createdAt: isoDaysAgo(21),
    },
    {
      id: 'c-4',
      name: 'مكتب آفاق للاستشارات',
      phone: '0567788990',
      vatNumber: '300998877600003',
      loyaltyPoints: 210,
      creditBalanceMinor: 18400,
      creditLimitMinor: 150000,
      totalSpentMinor: 210000,
      visitsCount: 7,
      createdAt: isoDaysAgo(14),
    },
  ];

  const suppliers: Supplier[] = [
    {
      id: 'sup-1',
      name: 'شركة سلالة للبن المختص',
      phone: '0114567890',
      vatNumber: '310555666700003',
      balanceMinor: 145000,
      createdAt: isoDaysAgo(60),
    },
    {
      id: 'sup-2',
      name: 'مخابز أرتيزان المركزية',
      phone: '0118877665',
      vatNumber: '310222333400003',
      balanceMinor: 62000,
      createdAt: isoDaysAgo(50),
    },
    {
      id: 'sup-3',
      name: 'مؤسسة التوريد الفندقي للألبان',
      phone: '0112233445',
      vatNumber: '310777888900003',
      balanceMinor: 0,
      createdAt: isoDaysAgo(45),
    },
  ];

  const coupons: Coupon[] = [
    { id: 'cp-1', code: 'RAZD10', type: 'PERCENT', value: 10, minOrderMinor: 3000, active: true, usageCount: 14 },
    { id: 'cp-2', code: 'VIP25', type: 'FIXED', value: 2500, minOrderMinor: 10000, active: true, usageCount: 6 },
    { id: 'cp-3', code: 'MORNING15', type: 'PERCENT', value: 15, minOrderMinor: 2000, active: true, usageCount: 9 },
  ];

  const tables = [
    { id: 't-1', number: 'T1', zone: 'الصالة الرئيسية', seats: 2, status: 'AVAILABLE' as const },
    { id: 't-2', number: 'T2', zone: 'الصالة الرئيسية', seats: 4, status: 'OCCUPIED' as const, activeOrderLabel: 'فاتورة #INV-0006', activeTotalMinor: 9660 },
    { id: 't-3', number: 'T3', zone: 'الصالة الرئيسية', seats: 4, status: 'AVAILABLE' as const },
    { id: 't-4', number: 'T4', zone: 'الشرفة', seats: 2, status: 'AVAILABLE' as const },
    { id: 't-5', number: 'T5', zone: 'الشرفة', seats: 6, status: 'RESERVED' as const },
    { id: 't-6', number: 'T6', zone: 'غرفة الاجتماعات', seats: 8, status: 'AVAILABLE' as const },
  ];

  const activeShift: Shift = {
    id: 'sh-active',
    userId: 'u-owner',
    cashierName: 'أحمد العتيبي',
    openedAt: isoDaysAgo(0, 7, 30),
    status: 'OPEN',
    openingCashMinor: 100000, // 1,000 SAR float
    cashMovements: [],
  };

  products.forEach((p, idx) => {
    p.branchStock = {
      'br-riyadh': p.stockQty,
      'br-jeddah': Math.max(8, Math.round(p.stockQty * 0.65)),
      'br-warehouse': Math.max(30, p.stockQty * 2 + (idx % 3) * 10),
    };
    if (p.category === 'القهوة والمشروبات') {
      p.modifierGroups = coffeeModifiers;
      p.recipe = [
        { rawMaterialId: 'rm-beans', qtyPerUnit: 0.02 },
        { rawMaterialId: 'rm-milk', qtyPerUnit: p.id === 'p-2' ? 0 : 0.22 },
        { rawMaterialId: 'rm-cups', qtyPerUnit: 1 },
      ].filter((r) => r.qtyPerUnit > 0);
    } else if (p.category === 'المخبوزات والحلويات') {
      p.modifierGroups = foodModifiers;
      p.recipe = [{ rawMaterialId: 'rm-butter', qtyPerUnit: 0.045 }];
    } else if (p.category === 'الساندويتشات') {
      p.modifierGroups = foodModifiers;
      p.recipe = [{ rawMaterialId: 'rm-bread', qtyPerUnit: 1 }];
    }
  });

  const branchTransfers: BranchTransfer[] = [
    {
      id: 'tr-seed-1',
      reference: 'TRF-0001',
      fromBranchId: 'br-warehouse',
      fromBranchName: 'المستودع المركزي — الرياض',
      toBranchId: 'br-riyadh',
      toBranchName: 'الفرع الرئيسي — الرياض',
      productId: 'p-6',
      productName: 'تشيز كيك فستق وعسل',
      qty: 12,
      status: 'IN_TRANSIT',
      notes: 'تزويد عاجل لنقص مخزون الفرع الرئيسي',
      createdBy: 'أحمد العتيبي',
      createdAt: new Date(Date.now() - 45 * 60 * 1000).toISOString(),
    },
  ];

  const attendanceLogs: AttendanceLog[] = [
    {
      id: 'att-1',
      userId: 'u-owner',
      userName: 'أحمد العتيبي',
      clockIn: new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString(),
      branchId: 'br-riyadh',
    },
    {
      id: 'att-2',
      userId: 'u-mgr',
      userName: 'سارة القحطاني',
      clockIn: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(),
      branchId: 'br-riyadh',
    },
    {
      id: 'att-3',
      userId: 'u-cashier',
      userName: 'خالد الشهري',
      clockIn: isoDaysAgo(1, 8, 0),
      clockOut: isoDaysAgo(1, 16, 15),
      durationMinutes: 495,
      branchId: 'br-riyadh',
    },
  ];

  const auditLogs: AuditLogEntry[] = [
    {
      id: 'aud-1',
      timestamp: new Date(Date.now() - 45 * 60 * 1000).toISOString(),
      userId: 'u-owner',
      userName: 'أحمد العتيبي',
      userRole: 'OWNER',
      branchName: config.branchName,
      actionType: 'BRANCH_TRANSFER',
      summary: 'إنشاء تحويل مخزني TRF-0001 (12× تشيز كيك فستق وعسل) من المستودع المركزي إلى فرع الرياض',
      severity: 'INFO',
    },
    {
      id: 'aud-2',
      timestamp: isoDaysAgo(0, 7, 30),
      userId: 'u-owner',
      userName: 'أحمد العتيبي',
      userRole: 'OWNER',
      branchName: config.branchName,
      actionType: 'SHIFT_OPEN',
      summary: 'فتح الوردية الصباحية بعهدة افتتاحية 1,000.00 ر.س',
      severity: 'INFO',
    },
  ];

  const state: ErpState = {
    config,
    branches,
    branchTransfers,
    users,
    attendanceLogs,
    payrollRuns: [],
    auditLogs,
    rawMaterials,
    wasteLogs: [],
    products,
    customers,
    suppliers,
    purchaseOrders: [],
    invoices: [],
    heldCarts: [],
    quotations: [],
    shifts: [activeShift],
    kdsOrders: [],
    accounts: DEFAULT_CHART_OF_ACCOUNTS,
    journalEntries: [],
    stockMovements: [],
    expenses: [],
    coupons,
    tables,
    customerDisplay: {
      mode: 'IDLE',
      items: [],
      subtotalMinor: 0,
      discountMinor: 0,
      vatMinor: 0,
      totalMinor: 0,
      updatedAt: new Date().toISOString(),
    },
  };

  const initialInventoryVal = products.reduce((sum, p) => sum + p.stockQty * p.costMinor, 0);
  const openingCash = 250000; // 2,500 SAR
  const openingBank = 450000; // 4,500 SAR
  const openingAP = suppliers.reduce((sum, s) => sum + s.balanceMinor, 0);
  const openingAR = customers.reduce((sum, c) => sum + c.creditBalanceMinor, 0);
  const openingEquity = openingCash + openingBank + openingAR + initialInventoryVal - openingAP;

  state.journalEntries.push({
    id: 'je-opening',
    entryNumber: 'JE-0001',
    refType: 'MANUAL',
    refId: 'OPENING',
    memo: 'القيد الافتتاحي للأرصدة والمخزون ورأس المال',
    lines: validateJournalLines([
      { accountCode: '1010', debitMinor: openingCash, creditMinor: 0 },
      { accountCode: '1020', debitMinor: openingBank, creditMinor: 0 },
      { accountCode: '1100', debitMinor: openingAR, creditMinor: 0 },
      { accountCode: '1200', debitMinor: initialInventoryVal, creditMinor: 0 },
      { accountCode: '2010', debitMinor: 0, creditMinor: openingAP },
      { accountCode: '3010', debitMinor: 0, creditMinor: openingEquity },
    ]),
    createdAt: isoDaysAgo(7, 8, 0),
  });

  const initialSales: Array<{
    daysAgo: number;
    hour: number;
    items: Array<{ productId: string; qty: number }>;
    method: PaymentMethod;
    customerId?: string;
    orderType: OrderType;
    tableNo?: string;
    subtype?: InvoiceSubtype;
    submitted?: boolean;
  }> = [
    { daysAgo: 5, hour: 9, items: [{ productId: 'p-1', qty: 2 }, { productId: 'p-3', qty: 2 }], method: 'CARD_MADA', customerId: 'c-1', orderType: 'TAKEAWAY', submitted: true },
    { daysAgo: 4, hour: 13, items: [{ productId: 'p-4', qty: 3 }, { productId: 'p-2', qty: 3 }, { productId: 'p-6', qty: 2 }], method: 'CARD_MADA', customerId: 'c-2', orderType: 'DELIVERY', subtype: 'B2B', submitted: true },
    { daysAgo: 3, hour: 10, items: [{ productId: 'p-5', qty: 2 }, { productId: 'p-11', qty: 1 }], method: 'INSTAPAY', customerId: 'c-3', orderType: 'TAKEAWAY', submitted: true },
    { daysAgo: 2, hour: 16, items: [{ productId: 'p-1', qty: 4 }, { productId: 'p-10', qty: 3 }, { productId: 'p-7', qty: 2 }], method: 'CASH', orderType: 'DINE_IN', tableNo: 'T3', submitted: true },
    { daysAgo: 1, hour: 14, items: [{ productId: 'p-4', qty: 2 }, { productId: 'p-12', qty: 2 }, { productId: 'p-6', qty: 1 }], method: 'CARD_MADA', customerId: 'c-1', orderType: 'DINE_IN', tableNo: 'T1', submitted: true },
    { daysAgo: 0, hour: 9, items: [{ productId: 'p-1', qty: 2 }, { productId: 'p-4', qty: 1 }, { productId: 'p-3', qty: 1 }], method: 'CASH', customerId: 'c-3', orderType: 'DINE_IN', tableNo: 'T2', submitted: false },
  ];

  let prevHash = '0'.repeat(64);
  initialSales.forEach((ds, idx) => {
    const icv = idx + 1;
    const ts = isoDaysAgo(ds.daysAgo, ds.hour, 15 + idx * 5);
    const invItems: InvoiceLineItem[] = ds.items.map((it) => {
      const p = state.products.find((pr) => pr.id === it.productId)!;
      return {
        productId: p.id,
        sku: p.sku,
        nameAr: p.nameAr,
        nameEn: p.nameEn,
        qty: it.qty,
        unitPriceMinor: p.priceMinor,
        unitCostMinor: p.costMinor,
        lineDiscountMinor: 0,
        lineTotalMinor: p.priceMinor * it.qty,
        printerRoute: p.printerRoute,
      };
    });
    const totals = computeCartTotals({ items: invItems, vatBps: config.vatBps });
    const cogsMinor = invItems.reduce((s, i) => s + i.unitCostMinor * i.qty, 0);
    const hash = sha256(`${prevHash}|${icv}|INVOICE|${totals.grandTotalMinor}|${totals.vatMinor}|${ts}`);
    const qrCodeBase64 = encodeZatcaTlv({
      sellerName: config.sellerName,
      vatNumber: config.vatNumber,
      timestampIso: ts,
      totalMinor: totals.grandTotalMinor,
      vatMinor: totals.vatMinor,
    });
    const cust = ds.customerId ? state.customers.find((c) => c.id === ds.customerId) : undefined;
    const invId = `inv-seed-${icv}`;
    const invoiceNumber = `INV-${String(icv).padStart(4, '0')}`;
    const invoice: Invoice = {
      id: invId,
      icv,
      invoiceNumber,
      docType: 'INVOICE',
      invoiceSubtype: ds.subtype ?? 'B2C',
      shiftId: ds.daysAgo === 0 ? activeShift.id : undefined,
      userId: 'u-owner',
      cashierName: 'أحمد العتيبي',
      customerId: cust?.id,
      customerName: cust?.name,
      buyerName: ds.subtype === 'B2B' ? cust?.name : undefined,
      buyerVat: ds.subtype === 'B2B' ? cust?.vatNumber : undefined,
      orderType: ds.orderType,
      tableNo: ds.tableNo,
      items: invItems,
      payments: [{ method: ds.method, amountMinor: totals.grandTotalMinor }],
      subtotalMinor: totals.grossSubtotalMinor,
      discountMinor: 0,
      vatMinor: totals.vatMinor,
      totalMinor: totals.grandTotalMinor,
      cogsMinor,
      pointsEarned: Math.floor(totals.grandTotalMinor / config.loyaltyUnitMinor),
      pointsRedeemed: 0,
      prevHash,
      hash,
      qrCodeBase64,
      taxStatus: ds.submitted ? 'SUBMITTED' : 'PENDING',
      createdAt: ts,
    };
    prevHash = hash;
    state.invoices.unshift(invoice);

    state.journalEntries.unshift({
      id: `je-seed-${icv}`,
      entryNumber: `JE-${String(state.journalEntries.length + 1).padStart(4, '0')}`,
      refType: 'POS_SALE',
      refId: invId,
      memo: `مبيعات نقطة البيع ${invoiceNumber}`,
      lines: buildSaleJournalLines({
        payments: invoice.payments,
        netSalesMinor: totals.taxableMinor,
        vatMinor: totals.vatMinor,
        cogsMinor,
      }),
      createdAt: ts,
    });

    for (const it of invItems) {
      const p = state.products.find((pr) => pr.id === it.productId)!;
      state.stockMovements.unshift({
        id: `sm-seed-${icv}-${p.id}`,
        productId: p.id,
        productName: p.nameAr,
        sku: p.sku,
        deltaQty: -it.qty,
        balanceAfter: p.stockQty,
        type: 'SALE',
        reference: invoiceNumber,
        reason: 'بيع نقطة بيع',
        createdAt: ts,
      });
    }

    if (ds.daysAgo === 0) {
      const kitchenItems = invItems
        .filter((i) => i.printerRoute === 'KITCHEN' || i.printerRoute === 'BAR')
        .map((i) => ({
          nameAr: i.nameAr,
          nameEn: i.nameEn,
          qty: i.qty,
          station: i.printerRoute as 'KITCHEN' | 'BAR',
        }));
      if (kitchenItems.length > 0) {
        const kdsTs = new Date(Date.now() - 6 * 60 * 1000).toISOString();
        state.kdsOrders.unshift({
          id: `kds-seed-${icv}`,
          invoiceId: invId,
          invoiceNumber,
          orderType: ds.orderType,
          tableNo: ds.tableNo,
          customerName: cust?.name,
          items: kitchenItems,
          status: 'PREPARING',
          createdAt: kdsTs,
          updatedAt: kdsTs,
        });
      }
    }
  });

  const expTs = isoDaysAgo(2, 12, 0);
  const expNet = 32000;
  const expVat = calcVatMinor(expNet, config.vatBps);
  state.expenses.push({
    id: 'exp-seed-1',
    category: 'مرافق وتشغيل',
    description: 'مستلزمات تغليف وأكواب ورقية للفرع',
    amountMinor: expNet,
    vatMinor: expVat,
    userId: 'u-owner',
    createdAt: expTs,
  });
  state.journalEntries.unshift({
    id: 'je-exp-seed-1',
    entryNumber: `JE-${String(state.journalEntries.length + 1).padStart(4, '0')}`,
    refType: 'EXPENSE',
    refId: 'exp-seed-1',
    memo: 'مصروف تشغيلي: مستلزمات تغليف وأكواب ورقية للفرع',
    lines: buildExpenseJournalLines(expNet, expVat),
    createdAt: expTs,
  });

  const qItems: InvoiceLineItem[] = [
    {
      productId: 'p-5',
      sku: 'RET-001',
      nameAr: 'بن إثيوبي قوجي محمص 250 جم',
      nameEn: 'Ethiopian Guji Beans 250g',
      qty: 10,
      unitPriceMinor: 6800,
      unitCostMinor: 3100,
      lineDiscountMinor: 0,
      lineTotalMinor: 68000,
      printerRoute: 'CASHIER',
    },
    {
      productId: 'p-11',
      sku: 'RET-002',
      nameAr: 'كوب سيراميك حافظ للحرارة',
      nameEn: 'Thermal Ceramic Tumbler',
      qty: 5,
      unitPriceMinor: 8500,
      unitCostMinor: 4200,
      lineDiscountMinor: 0,
      lineTotalMinor: 42500,
      printerRoute: 'CASHIER',
    },
  ];
  const qTotals = computeCartTotals({ items: qItems, vatBps: config.vatBps });
  state.quotations.push({
    id: 'qt-seed-1',
    quoteNumber: 'QT-0001',
    customerId: 'c-2',
    customerName: 'شركة المدار للتقنية (B2B)',
    items: qItems,
    subtotalMinor: qTotals.grossSubtotalMinor,
    discountMinor: 0,
    vatMinor: qTotals.vatMinor,
    totalMinor: qTotals.grandTotalMinor,
    status: 'SENT',
    validUntil: isoDaysAgo(-14).slice(0, 10),
    notes: 'توريد شهري للضيافة المكتبية',
    createdAt: isoDaysAgo(1, 10, 0),
  });

  return state;
}

export function createCleanStoreState(): ErpState {
  const now = new Date().toISOString();
  const config: TerminalConfig = {
    tenantId: process.env.TENANT_ID?.trim() || 'razd-tenant-01',
    terminalId: 'POS-01',
    activeBranchId: 'br-main',
    branchName: 'الفرع الرئيسي',
    sellerName: 'متجري — نقطة البيع',
    sellerNameEn: 'My Store — POS',
    vatNumber: '300000000000003',
    country: 'KSA',
    currency: 'SAR',
    vatBps: 1500,
    loyaltyUnitMinor: 1000,
    loyaltyPointValueMinor: 50,
    receiptFooter: 'شكراً لزيارتكم',
  };

  return {
    config,
    branches: [
      {
        id: 'br-main',
        code: 'MAIN-01',
        nameAr: 'الفرع الرئيسي',
        nameEn: 'Main Branch',
        city: '',
        type: 'STORE',
        phone: '',
        active: true,
      },
    ],
    branchTransfers: [],
    users: [
      {
        id: 'u-owner',
        name: 'المدير العام',
        role: 'OWNER',
        pin: '1234',
        active: true,
        baseSalaryMinor: 0,
        commissionBps: 0,
      },
    ],
    accounts: DEFAULT_CHART_OF_ACCOUNTS.map((a) => ({ ...a })),
    products: [],
    rawMaterials: [],
    wasteLogs: [],
    tables: [
      { id: 'tbl-1', number: 'T-01', seats: 4, zone: 'الصالة', status: 'AVAILABLE' },
      { id: 'tbl-2', number: 'T-02', seats: 4, zone: 'الصالة', status: 'AVAILABLE' },
      { id: 'tbl-3', number: 'T-03', seats: 2, zone: 'الصالة', status: 'AVAILABLE' },
      { id: 'tbl-4', number: 'T-04', seats: 6, zone: 'العائلات', status: 'AVAILABLE' },
    ],
    customers: [],
    suppliers: [],
    invoices: [],
    heldCarts: [],
    journalEntries: [],
    stockMovements: [],
    expenses: [],
    purchaseOrders: [],
    shifts: [],
    kdsOrders: [],
    quotations: [],
    coupons: [],
    attendanceLogs: [],
    payrollRuns: [],
    auditLogs: [],
    customerDisplay: {
      mode: 'IDLE',
      items: [],
      subtotalMinor: 0,
      discountMinor: 0,
      vatMinor: 0,
      totalMinor: 0,
      updatedAt: now,
    },
  };
}

const VALID_PAYMENT_METHODS = new Set<PaymentMethod>(['CASH', 'CARD_MADA', 'INSTAPAY', 'CREDIT']);
const VALID_KDS_STATUSES = new Set<KdsStatus>(['NEW', 'PREPARING', 'READY', 'SERVED']);
const VALID_TABLE_STATUSES = new Set(['AVAILABLE', 'OCCUPIED', 'RESERVED'] as const);
const VALID_ROLES = new Set<StaffUser['role']>(['OWNER', 'MANAGER', 'CASHIER']);

const MAX_AUDIT_LOGS = 200;
const MAX_STOCK_MOVEMENTS = 2000;
const MAX_KDS_ORDERS = 500;
const MAX_ATTENDANCE_LOGS = 1000;

function assertPositiveInt(value: unknown, message: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(value) || value <= 0) {
    throw new Error(message);
  }
  return value;
}

function assertNonNegInt(value: unknown, message: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || Math.trunc(value) < 0) {
    throw new Error(message);
  }
  return Math.trunc(value);
}

function assertPositiveMinor(value: unknown, message: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || Math.trunc(value) <= 0) {
    throw new Error(message);
  }
  return Math.trunc(value);
}

export class ErpStore {
  private state: ErpState;
  private readonly persistEnabled: boolean;

  constructor(options?: { persist?: boolean }) {
    this.persistEnabled = options?.persist ?? true;
    this.state = this.persistEnabled ? this.loadFromDisk() : createInitialSeedState();
  }

  private loadFromDisk(): ErpState {
    const dbPath = getDbPath();
    if (fs.existsSync(dbPath)) {
      const recovered = readStateFromSqliteFile(dbPath, true);
      if (recovered) return recovered;

      // Preserve corrupt DB evidence and attempt automatic recovery from latest compressed backup
      try {
        const quarantine = `${dbPath}.corrupt-${Date.now()}`;
        fs.renameSync(dbPath, quarantine);
      } catch {
        // ignore rename error
      }
      const backupDir = getBackupDir();
      if (fs.existsSync(backupDir)) {
        const backups = this.listBackups(backupDir);
        for (const b of backups) {
          try {
            const gz = fs.readFileSync(path.join(backupDir, b.filename));
            const state = this.decodeBackupBuffer(gz);
            if (state) return state;
          } catch {
            // try next older backup
          }
        }
      }
    }

    const storePath = getStorePath();
    try {
      if (fs.existsSync(storePath)) {
        const raw = fs.readFileSync(storePath, 'utf8');
        const parsed = JSON.parse(raw) as unknown;
        if (isValidErpState(parsed)) return parsed;
      }
    } catch {
      // fallback to clean seed
    }
    // Avoid writing to disk on module import; first mutation will persist to SQLite.
    return process.env.RAZD_CLEAN_BOOT === 'true'
      ? createCleanStoreState()
      : createInitialSeedState();
  }

  private persist(nextState: ErpState = this.state): void {
    if (!this.persistEnabled) return;
    const dataDir = getDataDir();
    const dbPath = getDbPath();
    let db: DatabaseSync | null = null;
    try {
      if (!fs.existsSync(dataDir)) {
        fs.mkdirSync(dataDir, { recursive: true });
      }
      db = openSqliteDb(dbPath);
      db.exec('BEGIN IMMEDIATE');
      try {
        db.prepare('INSERT OR REPLACE INTO erp_store (id, state_json, updated_at) VALUES (?, ?, ?)').run(
          'main',
          JSON.stringify(nextState),
          new Date().toISOString()
        );
        const countRow = db.prepare('SELECT COUNT(*) AS cnt FROM invoices_index').get() as { cnt: number };
        const existingCount = Number(countRow?.cnt ?? 0);
        const invStmt = db.prepare(
          'INSERT OR REPLACE INTO invoices_index (id, invoice_number, created_at, branch_id, total_minor, vat_minor, doc_type, tax_status) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
        );
        const upsertInv = (inv: Invoice) =>
          invStmt.run(
            inv.id,
            inv.invoiceNumber,
            inv.createdAt,
            inv.branchId ?? null,
            inv.totalMinor,
            inv.vatMinor,
            inv.docType,
            inv.taxStatus
          );

        if (nextState.invoices.length === 0) {
          if (existingCount > 0) db.exec('DELETE FROM invoices_index');
        } else if (existingCount === nextState.invoices.length) {
          for (const inv of nextState.invoices.slice(0, 10)) upsertInv(inv);
        } else if (existingCount + 1 === nextState.invoices.length) {
          upsertInv(nextState.invoices[0]);
        } else {
          db.exec('DELETE FROM invoices_index');
          for (const inv of nextState.invoices) upsertInv(inv);
        }
        db.exec('COMMIT');
      } catch (txErr) {
        try {
          db.exec('ROLLBACK');
        } catch {
          // ignore rollback errors
        }
        throw txErr;
      }
    } catch (err) {
      process.stderr.write(
        `${JSON.stringify({
          level: 'error',
          ts: new Date().toISOString(),
          msg: 'erp_store_persist_failed',
          path: dbPath,
          error: err instanceof Error ? err.message : String(err),
        })}\n`
      );
    } finally {
      db?.close();
    }
  }

  getState(): ErpState {
    return structuredClone(this.state);
  }

  private pruneSqliteBackups(targetDir: string, keep = MAX_SQLITE_BACKUPS): void {
    try {
      const files = fs
        .readdirSync(targetDir)
        .filter((f) => SAFE_BACKUP_FILENAME_RE.test(f))
        .sort()
        .reverse();
      for (const stale of files.slice(keep)) {
        try {
          fs.unlinkSync(path.join(targetDir, stale));
        } catch {
          // ignore cleanup failure
        }
      }
    } catch {
      // ignore missing dir
    }
  }

  createSqliteBackup(backupDir?: string): { filename: string; filePath: string; bytes: number; createdAt: string } {
    const targetDir = getBackupDir(backupDir);
    if (!fs.existsSync(targetDir)) {
      fs.mkdirSync(targetDir, { recursive: true });
    }

    const dbPath = getDbPath();
    if (!fs.existsSync(dbPath) && this.persistEnabled) {
      this.persist();
    }

    const createdAt = new Date().toISOString();
    const stamp = createdAt.replace(/[:.]/g, '-');
    const unique = crypto.randomBytes(4).toString('hex');
    const tmpVacuumPath = path.join(os.tmpdir(), `razd-vac-${process.pid}-${unique}.db`);
    const filename = `razd-backup-${stamp}-${unique}.db.gz`;
    const filePath = path.join(targetDir, filename);
    const tmpGzPath = path.join(targetDir, `.${filename}.tmp`);

    try {
      if (fs.existsSync(dbPath)) {
        const db = new DatabaseSync(dbPath);
        try {
          db.exec(`VACUUM INTO '${tmpVacuumPath.replace(/'/g, "''")}'`);
        } finally {
          db.close();
        }
      } else {
        const db = openSqliteDb(tmpVacuumPath);
        try {
          db.prepare('INSERT OR REPLACE INTO erp_store (id, state_json, updated_at) VALUES (?, ?, ?)').run(
            'main',
            JSON.stringify(this.state),
            createdAt
          );
        } finally {
          db.close();
        }
      }

      const rawDb = fs.readFileSync(tmpVacuumPath);
      const gz = gzipSync(rawDb, { level: 6 });
      fs.writeFileSync(tmpGzPath, gz);
      fs.renameSync(tmpGzPath, filePath);
      this.pruneSqliteBackups(targetDir);

      return { filename, filePath, bytes: gz.byteLength, createdAt };
    } finally {
      for (const tmp of [tmpVacuumPath, tmpGzPath]) {
        try {
          if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
        } catch {
          // ignore temp cleanup failure
        }
      }
    }
  }

  listBackups(backupDir?: string): BackupEntry[] {
    const targetDir = getBackupDir(backupDir);
    if (!fs.existsSync(targetDir)) return [];
    const entries: BackupEntry[] = [];
    for (const filename of fs.readdirSync(targetDir)) {
      if (!SAFE_BACKUP_FILENAME_RE.test(filename)) continue;
      try {
        const st = fs.statSync(path.join(targetDir, filename));
        if (!st.isFile()) continue;
        entries.push({
          filename,
          bytes: st.size,
          createdAt: st.mtime.toISOString(),
        });
      } catch {
        // ignore unreadable entry
      }
    }
    return entries.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  readBackupBuffer(filename: string, backupDir?: string): Buffer {
    if (!SAFE_BACKUP_FILENAME_RE.test(filename)) {
      throw new Error('اسم ملف النسخة الاحتياطية غير صالح');
    }
    const targetDir = getBackupDir(backupDir);
    const fullPath = path.join(targetDir, filename);
    if (!fs.existsSync(fullPath)) {
      throw new Error('ملف النسخة الاحتياطية غير موجود');
    }
    return fs.readFileSync(fullPath);
  }

  getStorageInfo(backupDir?: string): StorageInfo {
    const dbPath = getDbPath();
    let dbBytes = 0;
    try {
      if (fs.existsSync(dbPath)) dbBytes = fs.statSync(dbPath).size;
      const walPath = `${dbPath}-wal`;
      if (fs.existsSync(walPath)) dbBytes += fs.statSync(walPath).size;
    } catch {
      dbBytes = 0;
    }
    const backups = this.listBackups(backupDir);
    return {
      engine: 'sqlite-wal',
      dbBytes,
      invoiceCount: this.state.invoices.length,
      backupCount: backups.length,
      lastBackupAt: backups[0]?.createdAt ?? null,
    };
  }

  private decodeBackupBuffer(rawBuffer: Buffer): ErpState | null {
    let payload = rawBuffer;
    if (payload.length >= 2 && payload[0] === 0x1f && payload[1] === 0x8b) {
      payload = gunzipSync(payload);
    }
    if (payload.length >= SQLITE_MAGIC.length && payload.subarray(0, SQLITE_MAGIC.length).equals(SQLITE_MAGIC)) {
      const tmpPath = path.join(os.tmpdir(), `razd-restore-${process.pid}-${crypto.randomBytes(4).toString('hex')}.db`);
      try {
        fs.writeFileSync(tmpPath, payload);
        return readStateFromSqliteFile(tmpPath, true);
      } finally {
        try {
          if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
        } catch {
          // ignore
        }
      }
    }
    try {
      const parsed = JSON.parse(payload.toString('utf8')) as unknown;
      return isValidErpState(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }

  restoreFromBuffer(rawBuffer: Buffer, actorUserId?: string): ErpState {
    const decoded = this.decodeBackupBuffer(rawBuffer);
    if (!decoded) {
      throw new Error('ملف النسخة الاحتياطية تالف أو غير مدعوم (يدعم .db.gz و .db و .json)');
    }
    return this.restoreBackup(decoded, actorUserId);
  }

  createBackup(backupDir?: string): { filePath: string; bytes: number; createdAt: string } {
    const targetDir = getBackupDir(backupDir);

    const snapshot = structuredClone(this.state);
    for (const user of snapshot.users) {
      user.pin = '';
    }

    const createdAt = new Date().toISOString();
    const stamp = createdAt.replace(/[:.]/g, '-');
    const unique = crypto.randomBytes(4).toString('hex');
    const filePath = path.join(targetDir, `razd-backup-${stamp}-${unique}.json`);
    const tmpPath = path.join(
      targetDir,
      `razd-backup.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}.tmp`
    );
    const payload = JSON.stringify(snapshot, null, 2);

    try {
      if (!fs.existsSync(targetDir)) {
        fs.mkdirSync(targetDir, { recursive: true });
      }
      fs.writeFileSync(tmpPath, payload, 'utf8');
      fs.renameSync(tmpPath, filePath);
    } catch (err) {
      try {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      } catch {
        // ignore temp cleanup failure
      }
      throw err;
    }

    return {
      filePath,
      bytes: Buffer.byteLength(payload, 'utf8'),
      createdAt,
    };
  }

  private nextJournalNumber(): string {
    return `JE-${String(this.state.journalEntries.length + 1).padStart(4, '0')}`;
  }

  private validateJournalForStore(lines: JournalLine[]): JournalLine[] {
    if (!Array.isArray(lines) || lines.length === 0) {
      throw new Error('القيد المحاسبي يجب أن يحتوي على سطور صالحة');
    }
    for (const line of lines) {
      if (
        !line ||
        typeof line.accountCode !== 'string' ||
        !Number.isFinite(line.debitMinor) ||
        !Number.isFinite(line.creditMinor)
      ) {
        throw new Error('INVALID_JOURNAL_LINE');
      }
      if (!this.state.accounts.some((a) => a.code === line.accountCode)) {
        throw new Error(`رمز الحساب غير موجود في دليل الحسابات: ${line.accountCode}`);
      }
    }
    return validateJournalLines(lines);
  }

  private pushJournal(entry: Omit<JournalEntry, 'id' | 'entryNumber'>, prevalidatedLines?: JournalLine[]): JournalEntry {
    const cleanLines = prevalidatedLines ?? this.validateJournalForStore(entry.lines);
    const full: JournalEntry = {
      id: uid('je'),
      entryNumber: this.nextJournalNumber(),
      ...entry,
      lines: cleanLines,
    };
    this.state.journalEntries.unshift(full);
    return full;
  }

  private pushStockMovement(mv: ErpState['stockMovements'][number]): void {
    this.state.stockMovements.unshift(mv);
    if (this.state.stockMovements.length > MAX_STOCK_MOVEMENTS) {
      this.state.stockMovements.length = MAX_STOCK_MOVEMENTS;
    }
  }

  getActiveShift(): Shift | undefined {
    const active = this.state.shifts.find((s) => s.status === 'OPEN');
    return active ? structuredClone(active) : undefined;
  }

  private getActiveShiftMutable(): Shift | undefined {
    return this.state.shifts.find((s) => s.status === 'OPEN');
  }

  private resolveUser(userId?: string, allowDefault = false): StaffUser {
    if (!userId || !userId.trim()) {
      if (allowDefault && this.state.users[0]) return this.state.users[0];
      throw new Error('الموظف غير موجود');
    }
    const user = this.state.users.find((u) => u.id === userId && u.active);
    if (!user) throw new Error(`الموظف غير موجود أو غير نشط: ${userId}`);
    return user;
  }

  private recordAudit(
    userId: string,
    actionType: string,
    summary: string,
    severity: 'INFO' | 'SENSITIVE' = 'INFO'
  ): void {
    const user = this.state.users.find((u) => u.id === userId) ?? this.state.users[0];
    this.state.auditLogs.unshift({
      id: uid('aud'),
      timestamp: new Date().toISOString(),
      userId: user.id,
      userName: user.name,
      userRole: user.role,
      branchName: this.state.config.branchName,
      actionType,
      summary,
      severity,
    });
    if (this.state.auditLogs.length > MAX_AUDIT_LOGS) {
      this.state.auditLogs.length = MAX_AUDIT_LOGS;
    }
  }

  private assertManagerOrOwner(userId?: string, allowDefault = false): StaffUser {
    const user = this.resolveUser(userId, allowDefault);
    if (user.role === 'CASHIER') {
      throw new Error('هذه العملية تتطلب صلاحية مدير فرع (MANAGER) أو مالك (OWNER)');
    }
    return user;
  }

  finalizeSale(payload: {
    userId: string;
    items: Array<{
      productId: string;
      qty: number;
      lineDiscountMinor?: number;
      modifiers?: SelectedModifier[];
      notes?: string;
    }>;
    payments: TenderPayment[];
    cartDiscountMinor?: number;
    couponCode?: string;
    redeemPoints?: number;
    customerId?: string;
    invoiceSubtype?: InvoiceSubtype;
    buyerName?: string;
    buyerVat?: string;
    orderType?: OrderType;
    deliveryChannel?: DeliveryChannel;
    deliveryRef?: string;
    tableNo?: string;
  }): Invoice {
    if (!payload || !Array.isArray(payload.items) || payload.items.length === 0) {
      throw new Error('السلة فارغة — أضف منتجاً واحداً على الأقل');
    }

    const user = this.resolveUser(payload.userId, false);
    let customer: Customer | undefined;
    if (payload.customerId && payload.customerId.trim()) {
      customer = this.state.customers.find((c) => c.id === payload.customerId);
      if (!customer) throw new Error(`العميل غير موجود: ${payload.customerId}`);
    }

    // Aggregate quantities per productId so duplicate cart lines cannot bypass stock limits
    const requestedByProduct = new Map<string, number>();
    const lineItems: InvoiceLineItem[] = [];
    for (const rawItem of payload.items) {
      const product = this.state.products.find((p) => p.id === rawItem.productId);
      if (!product || !product.active) throw new Error(`المنتج غير موجود: ${rawItem.productId}`);
      const qty = assertPositiveInt(rawItem.qty, `كمية غير صالحة للمنتج "${product.nameAr}"`);
      const nextRequested = (requestedByProduct.get(product.id) ?? 0) + qty;
      if (product.stockQty < nextRequested) {
        throw new Error(`الكمية المطلوبة من "${product.nameAr}" تتجاوز المخزون المتاح (${product.stockQty})`);
      }
      requestedByProduct.set(product.id, nextRequested);

      const modDelta = computeModifierDeltaMinor(rawItem.modifiers);
      const effectiveUnitPrice = product.priceMinor + modDelta;
      if (effectiveUnitPrice < 0) {
        throw new Error(`سعر غير صالح للمنتج "${product.nameAr}"`);
      }
      const rawLineDisc = rawItem.lineDiscountMinor === undefined
        ? 0
        : assertNonNegInt(rawItem.lineDiscountMinor, 'قيمة خصم الصنف غير صالحة');
      const lineDisc = Math.min(effectiveUnitPrice * qty, rawLineDisc);
      lineItems.push({
        productId: product.id,
        sku: product.sku,
        nameAr: product.nameAr,
        nameEn: product.nameEn,
        qty,
        unitPriceMinor: effectiveUnitPrice,
        unitCostMinor: product.costMinor,
        lineDiscountMinor: lineDisc,
        lineTotalMinor: effectiveUnitPrice * qty - lineDisc,
        printerRoute: product.printerRoute,
        modifiers: rawItem.modifiers && rawItem.modifiers.length > 0 ? rawItem.modifiers : undefined,
        notes: rawItem.notes?.trim() || undefined,
      });
    }

    const grossAfterLine = lineItems.reduce((s, i) => s + i.lineTotalMinor, 0);

    let couponDiscountMinor = 0;
    let appliedCoupon: Coupon | undefined;
    if (payload.couponCode?.trim()) {
      const code = payload.couponCode.trim().toUpperCase();
      appliedCoupon = this.state.coupons.find((c) => c.code === code && c.active);
      if (!appliedCoupon) throw new Error('كود الكوبون غير صالح أو منتهي الصلاحية');
      if (grossAfterLine < appliedCoupon.minOrderMinor) {
        throw new Error('قيمة الطلب أقل من الحد الأدنى لتطبيق هذا الكوبون');
      }
      couponDiscountMinor =
        appliedCoupon.type === 'PERCENT'
          ? Math.round((grossAfterLine * appliedCoupon.value) / 100)
          : Math.min(grossAfterLine, appliedCoupon.value);
    }

    const redeemPoints =
      payload.redeemPoints === undefined
        ? 0
        : assertNonNegInt(payload.redeemPoints, 'عدد نقاط الولاء غير صالح');
    let loyaltyDiscountMinor = 0;
    if (redeemPoints > 0) {
      if (!customer) throw new Error('يجب اختيار عميل لاستبدال نقاط الولاء');
      if (customer.loyaltyPoints < redeemPoints) {
        throw new Error(`نقاط العميل المتاحة (${customer.loyaltyPoints}) غير كافية`);
      }
      loyaltyDiscountMinor = redeemPoints * this.state.config.loyaltyPointValueMinor;
    }

    const manualCartDiscount =
      payload.cartDiscountMinor === undefined
        ? 0
        : assertNonNegInt(payload.cartDiscountMinor, 'قيمة خصم السلة غير صالحة');
    const totalCartDiscount = manualCartDiscount + couponDiscountMinor + loyaltyDiscountMinor;

    const totals = computeCartTotals({
      items: lineItems.map((i) => ({
        qty: i.qty,
        unitPriceMinor: i.unitPriceMinor,
        lineDiscountMinor: i.lineDiscountMinor,
      })),
      cartDiscountMinor: totalCartDiscount,
      vatBps: this.state.config.vatBps,
    });

    if (payload.invoiceSubtype === 'B2B' && (!payload.buyerName?.trim() || !payload.buyerVat?.trim())) {
      throw new Error('الفاتورة الضريبية (B2B) تتطلب اسم المنشأة والرقم الضريبي للمشتري');
    }

    if (!Array.isArray(payload.payments)) {
      throw new Error('بيانات الدفع غير صالحة');
    }
    const validPayments: TenderPayment[] = [];
    for (const p of payload.payments) {
      if (!p || !VALID_PAYMENT_METHODS.has(p.method)) {
        throw new Error(`طريقة الدفع غير صالحة: ${String(p?.method)}`);
      }
      const amt = assertNonNegInt(p.amountMinor, 'مبلغ الدفع غير صالح');
      if (amt > 0) {
        validPayments.push({ method: p.method, amountMinor: amt, reference: p.reference });
      }
    }

    const totalPaid = validPayments.reduce((s, p) => s + p.amountMinor, 0);
    if (totalPaid < totals.grandTotalMinor) {
      throw new Error('المبلغ المدفوع أقل من إجمالي الفاتورة');
    }

    // Only CASH tenders may exceed grandTotalMinor (excess is returned as cash change)
    const nonCashPayments = validPayments.filter((p) => p.method !== 'CASH');
    const cashPayments = validPayments.filter((p) => p.method === 'CASH');
    const nonCashTotal = nonCashPayments.reduce((s, p) => s + p.amountMinor, 0);
    if (nonCashTotal > totals.grandTotalMinor) {
      throw new Error('مجموع المدفوعات غير النقدية يتجاوز إجمالي الفاتورة');
    }

    // Allocate non-cash tenders verbatim, then cash up to exact remaining total
    const normalizedPayments: TenderPayment[] = [...nonCashPayments];
    let remaining = totals.grandTotalMinor - nonCashTotal;
    for (const p of cashPayments) {
      if (remaining <= 0) break;
      const take = Math.min(remaining, p.amountMinor);
      normalizedPayments.push({ method: p.method, amountMinor: take, reference: p.reference });
      remaining -= take;
    }

    const creditPortion = normalizedPayments
      .filter((p) => p.method === 'CREDIT')
      .reduce((s, p) => s + p.amountMinor, 0);
    if (creditPortion > 0) {
      if (!customer) throw new Error('البيع الآجل يتطلب تحديد عميل مسجل');
      if (customer.creditLimitMinor > 0 && customer.creditBalanceMinor + creditPortion > customer.creditLimitMinor) {
        throw new Error('تجاوز العميل الحد الائتماني المسموح به');
      }
    }

    const cogsMinor = lineItems.reduce((s, i) => s + i.unitCostMinor * i.qty, 0);

    // Pre-validate journal entry BEFORE mutating any state (guarantees atomicity)
    const shouldPostJournal = totals.grandTotalMinor > 0 || cogsMinor > 0;
    const validatedSaleLines = shouldPostJournal
      ? this.validateJournalForStore(
          buildSaleJournalLines({
            payments: normalizedPayments,
            netSalesMinor: totals.taxableMinor,
            vatMinor: totals.vatMinor,
            cogsMinor,
          })
        )
      : undefined;

    const now = new Date().toISOString();
    const lastInv = this.state.invoices[0];
    const icv = (lastInv?.icv ?? 0) + 1;
    const prevHash = lastInv?.hash ?? '0'.repeat(64);
    const invoiceNumber = `INV-${String(icv).padStart(4, '0')}`;
    const hash = sha256(`${prevHash}|${icv}|INVOICE|${totals.grandTotalMinor}|${totals.vatMinor}|${now}`);
    const qrCodeBase64 = encodeZatcaTlv({
      sellerName: this.state.config.sellerName,
      vatNumber: this.state.config.vatNumber,
      timestampIso: now,
      totalMinor: totals.grandTotalMinor,
      vatMinor: totals.vatMinor,
    });

    const pointsEarned = customer
      ? Math.floor(totals.grandTotalMinor / Math.max(1, this.state.config.loyaltyUnitMinor))
      : 0;

    const activeShift = this.getActiveShiftMutable();
    const activeBranchId = this.state.config.activeBranchId || 'br-riyadh';
    const invoice: Invoice = {
      id: uid('inv'),
      icv,
      invoiceNumber,
      docType: 'INVOICE',
      invoiceSubtype: payload.invoiceSubtype ?? 'B2C',
      branchId: activeBranchId,
      shiftId: activeShift?.id,
      userId: user.id,
      cashierName: user.name,
      customerId: customer?.id,
      customerName: customer?.name,
      buyerName: payload.buyerName?.trim() || (payload.invoiceSubtype === 'B2B' ? customer?.name : undefined),
      buyerVat: payload.buyerVat?.trim() || (payload.invoiceSubtype === 'B2B' ? customer?.vatNumber : undefined),
      orderType: payload.orderType ?? 'TAKEAWAY',
      deliveryChannel: payload.orderType === 'DELIVERY' ? (payload.deliveryChannel ?? 'DIRECT') : undefined,
      deliveryRef: payload.orderType === 'DELIVERY' ? payload.deliveryRef?.trim() || undefined : undefined,
      tableNo: payload.tableNo?.trim() || undefined,
      items: lineItems,
      payments: normalizedPayments,
      subtotalMinor: totals.grossSubtotalMinor,
      discountMinor: totals.totalDiscountMinor,
      vatMinor: totals.vatMinor,
      totalMinor: totals.grandTotalMinor,
      cogsMinor,
      pointsEarned,
      pointsRedeemed: redeemPoints,
      couponCode: appliedCoupon?.code,
      prevHash,
      hash,
      qrCodeBase64,
      taxStatus: 'PENDING',
      createdAt: now,
    };

    for (const item of lineItems) {
      const prod = this.state.products.find((p) => p.id === item.productId)!;
      prod.stockQty -= item.qty;
      if (prod.branchStock) {
        prod.branchStock[activeBranchId] = prod.stockQty;
      }
      if (prod.recipe && prod.recipe.length > 0) {
        for (const ing of prod.recipe) {
          const mat = this.state.rawMaterials.find((r) => r.id === ing.rawMaterialId);
          if (mat) {
            mat.stockQty = Math.max(0, Math.round((mat.stockQty - ing.qtyPerUnit * item.qty) * 1000) / 1000);
          }
        }
      }
      this.pushStockMovement({
        id: uid('sm'),
        productId: prod.id,
        productName: prod.nameAr,
        sku: prod.sku,
        deltaQty: -item.qty,
        balanceAfter: prod.stockQty,
        type: 'SALE',
        branchId: activeBranchId,
        reference: invoiceNumber,
        reason: `بيع نقطة بيع (${invoice.orderType})`,
        createdAt: now,
      });
    }

    if (customer) {
      customer.loyaltyPoints = Math.max(0, customer.loyaltyPoints - redeemPoints + pointsEarned);
      customer.creditBalanceMinor += creditPortion;
      customer.totalSpentMinor += totals.grandTotalMinor;
      customer.visitsCount += 1;
    }

    if (appliedCoupon) {
      appliedCoupon.usageCount += 1;
    }

    this.state.invoices.unshift(invoice);

    if (validatedSaleLines) {
      this.pushJournal(
        {
          refType: 'POS_SALE',
          refId: invoice.id,
          memo: `مبيعات نقطة البيع ${invoiceNumber}`,
          lines: validatedSaleLines,
          createdAt: now,
        },
        validatedSaleLines
      );
    }

    const kdsItems = lineItems
      .filter((i) => i.printerRoute === 'KITCHEN' || i.printerRoute === 'BAR')
      .map((i) => ({
        nameAr: i.nameAr,
        nameEn: i.nameEn,
        qty: i.qty,
        station: i.printerRoute as 'KITCHEN' | 'BAR',
        modifiers: i.modifiers,
        notes: i.notes,
      }));
    if (kdsItems.length > 0) {
      this.state.kdsOrders.unshift({
        id: uid('kds'),
        invoiceId: invoice.id,
        invoiceNumber,
        orderType: invoice.orderType,
        deliveryChannel: invoice.deliveryChannel,
        deliveryRef: invoice.deliveryRef,
        tableNo: invoice.tableNo,
        customerName: customer?.name,
        items: kdsItems,
        status: 'NEW',
        createdAt: now,
        updatedAt: now,
      });
      if (this.state.kdsOrders.length > MAX_KDS_ORDERS) {
        this.state.kdsOrders.length = MAX_KDS_ORDERS;
      }
    }

    if (invoice.orderType === 'DINE_IN' && invoice.tableNo) {
      const table = this.state.tables.find((t) => t.number === invoice.tableNo);
      if (table) {
        table.status = 'OCCUPIED';
        table.activeOrderLabel = `فاتورة #${invoiceNumber}`;
        table.activeTotalMinor = invoice.totalMinor;
      }
    }

    this.state.customerDisplay = {
      mode: 'RECEIPT',
      items: lineItems.map((i) => ({
        nameAr: i.nameAr,
        nameEn: i.nameEn,
        qty: i.qty,
        lineTotalMinor: i.lineTotalMinor,
      })),
      subtotalMinor: invoice.subtotalMinor,
      discountMinor: invoice.discountMinor,
      vatMinor: invoice.vatMinor,
      totalMinor: invoice.totalMinor,
      lastInvoiceNumber: invoiceNumber,
      lastQrCodeBase64: qrCodeBase64,
      updatedAt: now,
    };

    this.recordAudit(
      user.id,
      'POS_SALE',
      `إصدار فاتورة ${invoiceNumber} بقيمة ${(invoice.totalMinor / 100).toFixed(2)} (${invoice.orderType}${invoice.deliveryChannel ? ` · ${invoice.deliveryChannel}` : ''})`,
      'INFO'
    );
    this.persist();
    return structuredClone(invoice);
  }

  issueCreditNote(payload: {
    origInvoiceId: string;
    reason: string;
    refundMethod?: PaymentMethod;
    userId: string;
  }): Invoice {
    const orig = this.state.invoices.find((i) => i.id === payload.origInvoiceId && i.docType === 'INVOICE');
    if (!orig) throw new Error('الفاتورة الأصلية غير موجودة');

    const alreadyReturned = this.state.invoices.some(
      (i) => i.docType === 'CREDIT_NOTE' && i.origInvoiceId === orig.id
    );
    if (alreadyReturned) throw new Error('تم إصدار إشعار دائن (مرتجع) لهذه الفاتورة مسبقاً');

    const user = this.resolveUser(payload.userId, false);
    const refundMethod: PaymentMethod = payload.refundMethod ?? orig.payments[0]?.method ?? 'CASH';
    if (!VALID_PAYMENT_METHODS.has(refundMethod)) {
      throw new Error(`طريقة الاسترداد غير صالحة: ${String(refundMethod)}`);
    }

    const netSalesMinor = orig.totalMinor - orig.vatMinor;
    const shouldPostJournal = orig.totalMinor > 0 || orig.cogsMinor > 0;
    const validatedCnLines = shouldPostJournal
      ? this.validateJournalForStore(
          buildCreditNoteJournalLines({
            refundMethod,
            netSalesMinor,
            vatMinor: orig.vatMinor,
            cogsMinor: orig.cogsMinor,
          })
        )
      : undefined;

    const now = new Date().toISOString();
    const lastInv = this.state.invoices[0];
    const icv = (lastInv?.icv ?? 0) + 1;
    const prevHash = lastInv?.hash ?? '0'.repeat(64);
    const invoiceNumber = `CN-${String(icv).padStart(4, '0')}`;
    const hash = sha256(`${prevHash}|${icv}|CREDIT_NOTE|${orig.totalMinor}|${orig.vatMinor}|${now}`);
    const qrCodeBase64 = encodeZatcaTlv({
      sellerName: this.state.config.sellerName,
      vatNumber: this.state.config.vatNumber,
      timestampIso: now,
      totalMinor: orig.totalMinor,
      vatMinor: orig.vatMinor,
    });

    const branchId = orig.branchId || this.state.config.activeBranchId || 'br-riyadh';
    const cn: Invoice = {
      id: uid('cn'),
      icv,
      invoiceNumber,
      docType: 'CREDIT_NOTE',
      invoiceSubtype: orig.invoiceSubtype,
      branchId,
      origInvoiceId: orig.id,
      reason: (payload.reason || '').trim() || 'مرتجع مبيعات بناءً على طلب العميل',
      shiftId: this.getActiveShiftMutable()?.id,
      userId: user.id,
      cashierName: user.name,
      customerId: orig.customerId,
      customerName: orig.customerName,
      buyerName: orig.buyerName,
      buyerVat: orig.buyerVat,
      orderType: orig.orderType,
      items: structuredClone(orig.items),
      payments: [{ method: refundMethod, amountMinor: orig.totalMinor }],
      subtotalMinor: orig.subtotalMinor,
      discountMinor: orig.discountMinor,
      vatMinor: orig.vatMinor,
      totalMinor: orig.totalMinor,
      cogsMinor: orig.cogsMinor,
      pointsEarned: 0,
      pointsRedeemed: 0,
      prevHash,
      hash,
      qrCodeBase64,
      taxStatus: 'PENDING',
      createdAt: now,
    };

    const activeBranchId = this.state.config.activeBranchId || 'br-riyadh';
    for (const item of orig.items) {
      const prod = this.state.products.find((p) => p.id === item.productId);
      if (prod) {
        if (!prod.branchStock) prod.branchStock = { [activeBranchId]: prod.stockQty };
        const currentBranchQty =
          branchId === activeBranchId ? prod.stockQty : (prod.branchStock[branchId] ?? 0);
        prod.branchStock[branchId] = currentBranchQty + item.qty;
        if (branchId === activeBranchId) {
          prod.stockQty = prod.branchStock[branchId];
        }
        if (prod.recipe && prod.recipe.length > 0) {
          for (const ing of prod.recipe) {
            const mat = this.state.rawMaterials.find((r) => r.id === ing.rawMaterialId);
            if (mat) {
              mat.stockQty = Math.round((mat.stockQty + ing.qtyPerUnit * item.qty) * 1000) / 1000;
            }
          }
        }
        this.pushStockMovement({
          id: uid('sm'),
          productId: prod.id,
          productName: prod.nameAr,
          sku: prod.sku,
          deltaQty: item.qty,
          balanceAfter: prod.branchStock[branchId],
          type: 'RETURN',
          branchId,
          reference: invoiceNumber,
          reason: cn.reason ?? 'مرتجع فاتورة',
          createdAt: now,
        });
      }
    }

    if (orig.customerId) {
      const cust = this.state.customers.find((c) => c.id === orig.customerId);
      if (cust) {
        if (refundMethod === 'CREDIT') {
          cust.creditBalanceMinor = Math.max(0, cust.creditBalanceMinor - orig.totalMinor);
        }
        cust.loyaltyPoints = Math.max(0, cust.loyaltyPoints - (orig.pointsEarned ?? 0) + (orig.pointsRedeemed ?? 0));
        cust.totalSpentMinor = Math.max(0, cust.totalSpentMinor - orig.totalMinor);
        cust.visitsCount = Math.max(0, cust.visitsCount - 1);
      }
    }

    // Cancel active kitchen prep ticket & release occupied dine-in table on return
    for (const kds of this.state.kdsOrders) {
      if (kds.invoiceId === orig.id && kds.status !== 'SERVED') {
        kds.status = 'SERVED';
        kds.updatedAt = now;
      }
    }
    if (orig.orderType === 'DINE_IN' && orig.tableNo) {
      const table = this.state.tables.find((t) => t.number === orig.tableNo);
      if (table) {
        table.status = 'AVAILABLE';
        table.activeOrderLabel = undefined;
        table.activeTotalMinor = undefined;
      }
    }

    this.state.invoices.unshift(cn);
    if (validatedCnLines) {
      this.pushJournal(
        {
          refType: 'POS_CREDIT_NOTE',
          refId: cn.id,
          memo: `إشعار دائن ${invoiceNumber} مقابل ${orig.invoiceNumber}`,
          lines: validatedCnLines,
          createdAt: now,
        },
        validatedCnLines
      );
    }

    this.recordAudit(
      user.id,
      'CREDIT_NOTE',
      `إصدار إشعار دائن ${invoiceNumber} مقابل ${orig.invoiceNumber} بقيمة ${(orig.totalMinor / 100).toFixed(2)}`,
      'SENSITIVE'
    );
    this.persist();
    return structuredClone(cn);
  }

  receivePurchaseOrder(payload: {
    supplierId: string;
    reference?: string;
    notes?: string;
    items: Array<{ productId: string; qty: number; unitCostMinor: number }>;
  }): PurchaseOrder {
    const supplier = this.state.suppliers.find((s) => s.id === payload.supplierId);
    if (!supplier) throw new Error('المورد غير موجود');
    if (!Array.isArray(payload.items) || payload.items.length === 0) {
      throw new Error('أضف صنفاً واحداً على الأقل لأمر الشراء');
    }

    const now = new Date().toISOString();
    const ref = payload.reference?.trim() || `PO-${String(this.state.purchaseOrders.length + 1).padStart(4, '0')}`;
    const poItems = payload.items.map((it) => {
      const prod = this.state.products.find((p) => p.id === it.productId);
      if (!prod) throw new Error(`المنتج غير موجود: ${it.productId}`);
      const qty = assertPositiveInt(it.qty, `كمية غير صالحة للمنتج "${prod.nameAr}"`);
      const unitCostMinor = assertNonNegInt(it.unitCostMinor, `تكلفة غير صالحة للمنتج "${prod.nameAr}"`);
      return { prod, qty, unitCostMinor, lineTotalMinor: qty * unitCostMinor };
    });

    const subtotalMinor = poItems.reduce((s, i) => s + i.lineTotalMinor, 0);
    const vatMinor = calcVatMinor(subtotalMinor, this.state.config.vatBps);
    const totalMinor = subtotalMinor + vatMinor;

    const validatedPoLines =
      totalMinor > 0
        ? this.validateJournalForStore(buildPurchaseJournalLines(subtotalMinor, vatMinor))
        : undefined;

    const po: PurchaseOrder = {
      id: uid('po'),
      reference: ref,
      supplierId: supplier.id,
      supplierName: supplier.name,
      items: poItems.map((i) => ({
        productId: i.prod.id,
        productName: i.prod.nameAr,
        qty: i.qty,
        unitCostMinor: i.unitCostMinor,
        lineTotalMinor: i.lineTotalMinor,
      })),
      subtotalMinor,
      vatMinor,
      totalMinor,
      notes: payload.notes?.trim() || '',
      createdAt: now,
    };

    const activeBranchId = this.state.config.activeBranchId || 'br-riyadh';
    for (const i of poItems) {
      i.prod.costMinor = calcWeightedAverageCost(i.prod.stockQty, i.prod.costMinor, i.qty, i.unitCostMinor);
      i.prod.stockQty += i.qty;
      if (i.prod.branchStock) {
        i.prod.branchStock[activeBranchId] = i.prod.stockQty;
      }
      this.pushStockMovement({
        id: uid('sm'),
        productId: i.prod.id,
        productName: i.prod.nameAr,
        sku: i.prod.sku,
        deltaQty: i.qty,
        balanceAfter: i.prod.stockQty,
        type: 'PURCHASE',
        branchId: activeBranchId,
        reference: ref,
        reason: `استلام أمر شراء من ${supplier.name}`,
        createdAt: now,
      });
    }

    supplier.balanceMinor += totalMinor;
    this.state.purchaseOrders.unshift(po);

    if (validatedPoLines) {
      this.pushJournal(
        {
          refType: 'PURCHASE_ORDER',
          refId: po.id,
          memo: `استلام مشتريات ${ref} — ${supplier.name}`,
          lines: validatedPoLines,
          createdAt: now,
        },
        validatedPoLines
      );
    }

    this.persist();
    return structuredClone(po);
  }

  adjustStock(payload: { productId: string; deltaQty: number; reason: string }) {
    const prod = this.state.products.find((p) => p.id === payload.productId);
    if (!prod) throw new Error('المنتج غير موجود');
    if (typeof payload.deltaQty !== 'number' || !Number.isFinite(payload.deltaQty) || !Number.isInteger(payload.deltaQty)) {
      throw new Error('أدخل كمية تسوية صحيحة');
    }
    const delta = payload.deltaQty;
    if (delta === 0) throw new Error('أدخل كمية تسوية غير صفرية');
    if (prod.stockQty + delta < 0) throw new Error('لا يمكن أن يصبح المخزون سالباً');

    const val = Math.abs(delta) * prod.costMinor;
    const validatedAdjLines =
      val > 0
        ? this.validateJournalForStore(
            delta > 0
              ? [
                  { accountCode: '1200', debitMinor: val, creditMinor: 0 },
                  { accountCode: '3010', debitMinor: 0, creditMinor: val },
                ]
              : [
                  { accountCode: '5100', debitMinor: val, creditMinor: 0 },
                  { accountCode: '1200', debitMinor: 0, creditMinor: val },
                ]
          )
        : undefined;

    const now = new Date().toISOString();
    const activeBranchId = this.state.config.activeBranchId || 'br-riyadh';
    prod.stockQty += delta;
    if (prod.branchStock) {
      prod.branchStock[activeBranchId] = prod.stockQty;
    }
    const mv = {
      id: uid('sm'),
      productId: prod.id,
      productName: prod.nameAr,
      sku: prod.sku,
      deltaQty: delta,
      balanceAfter: prod.stockQty,
      type: 'ADJUSTMENT' as const,
      branchId: activeBranchId,
      reference: `ADJ-${Date.now().toString().slice(-4)}`,
      reason: (payload.reason || '').trim() || 'تسوية جرد مخزني',
      createdAt: now,
    };
    this.pushStockMovement(mv);

    if (validatedAdjLines) {
      this.pushJournal(
        {
          refType: 'MANUAL',
          refId: mv.id,
          memo: `تسوية مخزون: ${prod.nameAr} (${delta > 0 ? '+' : ''}${delta})`,
          lines: validatedAdjLines,
          createdAt: now,
        },
        validatedAdjLines
      );
    }

    this.persist();
    return { product: structuredClone(prod), movement: structuredClone(mv) };
  }

  recordExpense(payload: {
    category: string;
    description: string;
    amountMinor: number;
    includeVat?: boolean;
    userId: string;
  }) {
    const user = this.resolveUser(payload.userId, true);
    const amountMinor = assertPositiveMinor(payload.amountMinor, 'أدخل مبلغ مصروف صحيح');
    const vatMinor = payload.includeVat ? calcVatMinor(amountMinor, this.state.config.vatBps) : 0;
    const validatedLines = this.validateJournalForStore(buildExpenseJournalLines(amountMinor, vatMinor));

    const now = new Date().toISOString();
    const exp = {
      id: uid('exp'),
      category: (payload.category || '').trim() || 'مصروفات عامة',
      description: (payload.description || '').trim() || 'مصروف تشغيلي',
      amountMinor,
      vatMinor,
      userId: user.id,
      createdAt: now,
    };
    this.state.expenses.unshift(exp);
    this.pushJournal(
      {
        refType: 'EXPENSE',
        refId: exp.id,
        memo: `مصروف (${exp.category}): ${exp.description}`,
        lines: validatedLines,
        createdAt: now,
      },
      validatedLines
    );
    this.persist();
    return structuredClone(exp);
  }

  recordCustomerDebtPayment(payload: { customerId: string; amountMinor: number }) {
    const customer = this.state.customers.find((c) => c.id === payload.customerId);
    if (!customer) throw new Error('العميل غير موجود');
    const amount = assertPositiveMinor(
      payload.amountMinor,
      'المبلغ يجب أن يكون أكبر من صفر وألا يتجاوز مديونية العميل'
    );
    if (amount > customer.creditBalanceMinor) {
      throw new Error('المبلغ يجب أن يكون أكبر من صفر وألا يتجاوز مديونية العميل');
    }
    const validatedLines = this.validateJournalForStore([
      { accountCode: '1010', debitMinor: amount, creditMinor: 0 },
      { accountCode: '1100', debitMinor: 0, creditMinor: amount },
    ]);
    const now = new Date().toISOString();
    customer.creditBalanceMinor -= amount;
    this.pushJournal(
      {
        refType: 'CUSTOMER_PAYMENT',
        refId: customer.id,
        memo: `تحصيل دفعة عميل — ${customer.name}`,
        lines: validatedLines,
        createdAt: now,
      },
      validatedLines
    );
    this.persist();
    return structuredClone(customer);
  }

  recordSupplierPayment(payload: { supplierId: string; amountMinor: number }) {
    const supplier = this.state.suppliers.find((s) => s.id === payload.supplierId);
    if (!supplier) throw new Error('المورد غير موجود');
    const amount = assertPositiveMinor(
      payload.amountMinor,
      'المبلغ يجب أن يكون أكبر من صفر وألا يتجاوز مستحقات المورد'
    );
    if (amount > supplier.balanceMinor) {
      throw new Error('المبلغ يجب أن يكون أكبر من صفر وألا يتجاوز مستحقات المورد');
    }
    const validatedLines = this.validateJournalForStore([
      { accountCode: '2010', debitMinor: amount, creditMinor: 0 },
      { accountCode: '1010', debitMinor: 0, creditMinor: amount },
    ]);
    const now = new Date().toISOString();
    supplier.balanceMinor -= amount;
    this.pushJournal(
      {
        refType: 'SUPPLIER_PAYMENT',
        refId: supplier.id,
        memo: `سداد دفعة مورد — ${supplier.name}`,
        lines: validatedLines,
        createdAt: now,
      },
      validatedLines
    );
    this.persist();
    return structuredClone(supplier);
  }

  postManualJournal(payload: { memo: string; lines: JournalLine[] }) {
    if (typeof payload?.memo !== 'string' || !payload.memo.trim()) {
      throw new Error('أدخل وصفاً للقيد المحاسبي');
    }
    const validatedLines = this.validateJournalForStore(payload.lines);
    const entry = this.pushJournal(
      {
        refType: 'MANUAL',
        refId: uid('man'),
        memo: payload.memo.trim(),
        lines: validatedLines,
        createdAt: new Date().toISOString(),
      },
      validatedLines
    );
    this.persist();
    return structuredClone(entry);
  }

  upsertProduct(payload: Partial<Product> & { sku: string; nameAr: string; priceMinor: number }): Product {
    const sku = (payload?.sku || '').trim();
    const nameAr = (payload?.nameAr || '').trim();
    if (!sku || !nameAr) {
      throw new Error('رمز الصنف (SKU) واسم المنتج مطلوبان');
    }
    const priceMinor = assertNonNegInt(payload.priceMinor, 'سعر المنتج غير صالح');
    const costMinor =
      payload.costMinor === undefined ? undefined : assertNonNegInt(payload.costMinor, 'تكلفة المنتج غير صالحة');
    const minStockQty =
      payload.minStockQty === undefined ? undefined : assertNonNegInt(payload.minStockQty, 'حد المخزون الأدنى غير صالح');
    const stockQty =
      payload.stockQty === undefined ? undefined : assertNonNegInt(payload.stockQty, 'كمية المخزون غير صالحة');

    const activeBranchId = this.state.config.activeBranchId || 'br-riyadh';
    const existing = payload.id
      ? this.state.products.find((p) => p.id === payload.id)
      : this.state.products.find((p) => p.sku.toLowerCase() === sku.toLowerCase());

    if (payload.id && !existing) {
      throw new Error(`المنتج غير موجود: ${payload.id}`);
    }

    const skuConflict = this.state.products.some(
      (p) => p.id !== existing?.id && p.sku.toLowerCase() === sku.toLowerCase()
    );
    if (skuConflict) {
      throw new Error(`رمز الصنف (SKU) مستخدم لمنتج آخر: ${sku}`);
    }

    if (existing) {
      existing.sku = sku;
      existing.barcode = payload.barcode?.trim() || existing.barcode;
      existing.nameAr = nameAr;
      existing.nameEn = payload.nameEn?.trim() || existing.nameEn;
      existing.category = payload.category?.trim() || existing.category;
      existing.priceMinor = priceMinor;
      existing.costMinor = costMinor ?? existing.costMinor;
      existing.minStockQty = minStockQty ?? existing.minStockQty;
      existing.printerRoute = payload.printerRoute ?? existing.printerRoute;
      if (stockQty !== undefined) {
        existing.stockQty = stockQty;
        if (existing.branchStock) existing.branchStock[activeBranchId] = stockQty;
      }
      this.persist();
      return structuredClone(existing);
    }

    const initialStock = stockQty ?? 10;
    const branchStock: Record<string, number> = {};
    for (const br of this.state.branches) {
      branchStock[br.id] = br.id === activeBranchId ? initialStock : 0;
    }

    const created: Product = {
      id: uid('p'),
      sku: sku.toUpperCase(),
      barcode: payload.barcode?.trim() || `6281${Date.now().toString().slice(-9)}`,
      nameAr,
      nameEn: payload.nameEn?.trim() || nameAr,
      category: payload.category?.trim() || 'عام',
      priceMinor,
      costMinor: costMinor ?? 0,
      stockQty: initialStock,
      minStockQty: minStockQty ?? 5,
      printerRoute: payload.printerRoute ?? 'CASHIER',
      accentColor: '#1D4ED8',
      branchStock,
      active: true,
    };
    this.state.products.unshift(created);
    this.persist();
    return structuredClone(created);
  }

  toggleProductActive(productId: string, userId?: string): Product {
    const actor = this.assertManagerOrOwner(userId, true);
    const prod = this.state.products.find((p) => p.id === productId);
    if (!prod) throw new Error('المنتج غير موجود');
    prod.active = !prod.active;
    this.recordAudit(
      actor.id,
      'PRODUCT_TOGGLED',
      `${prod.active ? 'تفعيل' : 'أرشفة'} المنتج ${prod.nameAr} (${prod.sku})`,
      'INFO'
    );
    this.persist();
    return structuredClone(prod);
  }

  upsertCustomer(payload: {
    id?: string;
    name: string;
    phone: string;
    vatNumber?: string;
    creditLimitMinor?: number;
  }): Customer {
    const name = (payload?.name || '').trim();
    const phone = (payload?.phone || '').trim();
    if (!name || !phone) {
      throw new Error('الاسم ورقم الجوال مطلوبان');
    }
    const creditLimitMinor =
      payload.creditLimitMinor === undefined
        ? undefined
        : assertNonNegInt(payload.creditLimitMinor, 'الحد الائتماني غير صالح');

    const existing = payload.id
      ? this.state.customers.find((c) => c.id === payload.id)
      : this.state.customers.find((c) => c.phone === phone);

    if (payload.id && !existing) {
      throw new Error(`العميل غير موجود: ${payload.id}`);
    }

    const phoneConflict = this.state.customers.some(
      (c) => c.id !== existing?.id && c.phone === phone
    );
    if (phoneConflict) {
      throw new Error(`رقم الجوال مسجل لعميل آخر: ${phone}`);
    }

    if (existing) {
      existing.name = name;
      existing.phone = phone;
      existing.vatNumber = payload.vatNumber?.trim() || '';
      existing.creditLimitMinor = creditLimitMinor ?? existing.creditLimitMinor;
      this.persist();
      return structuredClone(existing);
    }
    const created: Customer = {
      id: uid('c'),
      name,
      phone,
      vatNumber: payload.vatNumber?.trim() || '',
      loyaltyPoints: 0,
      creditBalanceMinor: 0,
      creditLimitMinor: creditLimitMinor ?? 50000,
      totalSpentMinor: 0,
      visitsCount: 0,
      createdAt: new Date().toISOString(),
    };
    this.state.customers.unshift(created);
    this.persist();
    return structuredClone(created);
  }

  upsertSupplier(payload: { name: string; phone?: string; vatNumber?: string }): Supplier {
    const name = (payload?.name || '').trim();
    if (!name) throw new Error('اسم المورد مطلوب');
    const created: Supplier = {
      id: uid('sup'),
      name,
      phone: payload.phone?.trim() || '',
      vatNumber: payload.vatNumber?.trim() || '',
      balanceMinor: 0,
      createdAt: new Date().toISOString(),
    };
    this.state.suppliers.unshift(created);
    this.persist();
    return structuredClone(created);
  }

  holdCart(payload: {
    label: string;
    customerId?: string;
    orderType: OrderType;
    tableNo?: string;
    discountMinor: number;
    items: Array<{
      productId: string;
      qty: number;
      lineDiscountMinor: number;
      modifiers?: SelectedModifier[];
      notes?: string;
    }>;
  }) {
    if (!Array.isArray(payload?.items) || payload.items.length === 0) throw new Error('السلة فارغة');
    const discountMinor = assertNonNegInt(payload.discountMinor ?? 0, 'قيمة الخصم غير صالحة');
    const cleanItems = payload.items.map((it) => {
      const prod = this.state.products.find((p) => p.id === it.productId);
      if (!prod) throw new Error(`المنتج غير موجود: ${it.productId}`);
      const modifiers =
        Array.isArray(it.modifiers) && it.modifiers.length > 0
          ? it.modifiers
              .filter((m) => m && typeof m.optionId === 'string')
              .map((m) => ({
                optionId: m.optionId,
                nameAr: String(m.nameAr ?? ''),
                nameEn: String(m.nameEn ?? ''),
                priceDeltaMinor: assertNonNegInt(m.priceDeltaMinor ?? 0, 'سعر الإضافة غير صالح'),
              }))
          : undefined;
      return {
        productId: prod.id,
        qty: assertPositiveInt(it.qty, 'كمية غير صالحة'),
        lineDiscountMinor: assertNonNegInt(it.lineDiscountMinor ?? 0, 'قيمة خصم الصنف غير صالحة'),
        ...(modifiers && modifiers.length > 0 ? { modifiers } : {}),
        notes: it.notes?.trim() || undefined,
      };
    });
    const held = {
      id: uid('hold'),
      label: (payload.label || '').trim() || `طلب معلق #${this.state.heldCarts.length + 1}`,
      customerId: payload.customerId,
      orderType: payload.orderType,
      tableNo: payload.tableNo,
      discountMinor,
      items: cleanItems,
      createdAt: new Date().toISOString(),
    };
    this.state.heldCarts.unshift(held);
    this.persist();
    return structuredClone(held);
  }

  resumeHeldCart(holdId: string) {
    const idx = this.state.heldCarts.findIndex((h) => h.id === holdId);
    if (idx === -1) throw new Error('الطلب المعلق غير موجود');
    const [held] = this.state.heldCarts.splice(idx, 1);
    this.persist();
    return structuredClone(held);
  }

  createQuotation(payload: {
    customerId?: string;
    customerName?: string;
    items: Array<{ productId: string; qty: number }>;
    discountMinor?: number;
    notes?: string;
  }): Quotation {
    if (!Array.isArray(payload?.items) || payload.items.length === 0) {
      throw new Error('أضف منتجاً واحداً على الأقل');
    }
    let cust: Customer | undefined;
    if (payload.customerId && payload.customerId.trim()) {
      cust = this.state.customers.find((c) => c.id === payload.customerId);
      if (!cust) throw new Error(`العميل غير موجود: ${payload.customerId}`);
    }
    const discountMinor =
      payload.discountMinor === undefined
        ? 0
        : assertNonNegInt(payload.discountMinor, 'قيمة الخصم غير صالحة');

    const lineItems: InvoiceLineItem[] = payload.items.map((it) => {
      const p = this.state.products.find((pr) => pr.id === it.productId);
      if (!p) throw new Error(`المنتج غير موجود: ${it.productId}`);
      const qty = assertPositiveInt(it.qty, `كمية غير صالحة للمنتج "${p.nameAr}"`);
      return {
        productId: p.id,
        sku: p.sku,
        nameAr: p.nameAr,
        nameEn: p.nameEn,
        qty,
        unitPriceMinor: p.priceMinor,
        unitCostMinor: p.costMinor,
        lineDiscountMinor: 0,
        lineTotalMinor: p.priceMinor * qty,
        printerRoute: p.printerRoute,
      };
    });
    const totals = computeCartTotals({
      items: lineItems,
      cartDiscountMinor: discountMinor,
      vatBps: this.state.config.vatBps,
    });
    const quote: Quotation = {
      id: uid('qt'),
      quoteNumber: `QT-${String(this.state.quotations.length + 1).padStart(4, '0')}`,
      customerId: cust?.id,
      customerName: cust?.name || payload.customerName?.trim() || 'عميل نقدي',
      items: lineItems,
      subtotalMinor: totals.grossSubtotalMinor,
      discountMinor: totals.totalDiscountMinor,
      vatMinor: totals.vatMinor,
      totalMinor: totals.grandTotalMinor,
      status: 'SENT',
      validUntil: isoDaysAgo(-14).slice(0, 10),
      notes: payload.notes?.trim() || '',
      createdAt: new Date().toISOString(),
    };
    this.state.quotations.unshift(quote);
    this.persist();
    return structuredClone(quote);
  }

  convertQuotation(quoteId: string, userId: string, method: PaymentMethod = 'CARD_MADA') {
    const quote = this.state.quotations.find((q) => q.id === quoteId);
    if (!quote) throw new Error('عرض السعر غير موجود');
    if (quote.status === 'CONVERTED') throw new Error('تم تحويل عرض السعر مسبقاً');
    const cust = quote.customerId ? this.state.customers.find((c) => c.id === quote.customerId) : undefined;
    const liveTotals = computeCartTotals({
      items: quote.items.map((i) => {
        const prod = this.state.products.find((p) => p.id === i.productId);
        const unitPrice = (prod ? prod.priceMinor : i.unitPriceMinor) + computeModifierDeltaMinor(i.modifiers);
        return { qty: i.qty, unitPriceMinor: unitPrice, lineDiscountMinor: i.lineDiscountMinor ?? 0 };
      }),
      cartDiscountMinor: quote.discountMinor,
      vatBps: this.state.config.vatBps,
    });
    const hasBuyerVat = Boolean(cust?.vatNumber?.trim());
    const invoice = this.finalizeSale({
      userId,
      items: quote.items.map((i) => ({
        productId: i.productId,
        qty: i.qty,
        lineDiscountMinor: i.lineDiscountMinor ?? 0,
        modifiers: i.modifiers,
        notes: i.notes,
      })),
      payments: [{ method, amountMinor: liveTotals.grandTotalMinor }],
      cartDiscountMinor: quote.discountMinor,
      customerId: quote.customerId,
      invoiceSubtype: hasBuyerVat ? 'B2B' : 'B2C',
      buyerName: hasBuyerVat ? (cust?.name || quote.customerName) : undefined,
      buyerVat: hasBuyerVat ? cust!.vatNumber.trim() : undefined,
      orderType: 'DELIVERY',
    });
    quote.status = 'CONVERTED';
    quote.convertedInvoiceId = invoice.id;
    this.persist();
    return { quote: structuredClone(quote), invoice };
  }

  openShift(payload: { userId: string; openingCashMinor: number }): Shift {
    const existing = this.getActiveShiftMutable();
    if (existing) throw new Error('توجد وردية مفتوحة حالياً — أقفلها أولاً');
    const user = this.resolveUser(payload.userId, false);
    const openingCashMinor = assertNonNegInt(payload.openingCashMinor, 'قيمة العهدة الافتتاحية غير صالحة');
    const shift: Shift = {
      id: uid('sh'),
      userId: user.id,
      cashierName: user.name,
      openedAt: new Date().toISOString(),
      status: 'OPEN',
      openingCashMinor,
      cashMovements: [],
    };
    this.state.shifts.unshift(shift);
    this.recordAudit(
      user.id,
      'SHIFT_OPEN',
      `فتح وردية جديدة بعهدة افتتاحية ${(openingCashMinor / 100).toFixed(2)}`,
      'INFO'
    );
    this.persist();
    return structuredClone(shift);
  }

  addShiftCashMovement(payload: { type: 'IN' | 'OUT'; amountMinor: number; reason: string }) {
    const shift = this.getActiveShiftMutable();
    if (!shift) throw new Error('لا توجد وردية مفتوحة');
    if (payload.type !== 'IN' && payload.type !== 'OUT') {
      throw new Error('نوع حركة النقد غير صالح');
    }
    const amountMinor = assertPositiveMinor(payload.amountMinor, 'أدخل مبلغاً صحيحاً');
    shift.cashMovements.unshift({
      id: uid('cm'),
      type: payload.type,
      amountMinor,
      reason: (payload.reason || '').trim() || (payload.type === 'IN' ? 'تغذية درج' : 'سحب من الدرج'),
      createdAt: new Date().toISOString(),
    });
    this.persist();
    return structuredClone(shift);
  }

  closeShiftBlind(payload: {
    declaredCashMinor: number;
    declaredCardMinor: number;
    declaredInstapayMinor: number;
  }): Shift {
    const shift = this.getActiveShiftMutable();
    if (!shift) throw new Error('لا توجد وردية مفتوحة لإقفالها');

    const decCash = assertNonNegInt(payload.declaredCashMinor, 'المبلغ النقدي المصرح به غير صالح');
    const decCard = assertNonNegInt(payload.declaredCardMinor, 'مبلغ البطاقة المصرح به غير صالح');
    const decInstapay = assertNonNegInt(payload.declaredInstapayMinor, 'مبلغ إنستاباي المصرح به غير صالح');

    const shiftInvoices = this.state.invoices.filter((i) => i.shiftId === shift.id);
    let expectedCash = shift.openingCashMinor;
    let expectedCard = 0;
    let expectedInstapay = 0;
    let netSales = 0;
    let salesCount = 0;

    for (const mv of shift.cashMovements) {
      expectedCash += mv.type === 'IN' ? mv.amountMinor : -mv.amountMinor;
    }

    for (const inv of shiftInvoices) {
      const sign = inv.docType === 'INVOICE' ? 1 : -1;
      if (inv.docType === 'INVOICE') salesCount += 1;
      netSales += sign * inv.totalMinor;
      for (const p of inv.payments) {
        if (p.method === 'CASH') expectedCash += sign * p.amountMinor;
        if (p.method === 'CARD_MADA') expectedCard += sign * p.amountMinor;
        if (p.method === 'INSTAPAY') expectedInstapay += sign * p.amountMinor;
      }
    }

    shift.status = 'CLOSED';
    shift.closedAt = new Date().toISOString();
    shift.expectedCashMinor = expectedCash;
    shift.expectedCardMinor = expectedCard;
    shift.expectedInstapayMinor = expectedInstapay;
    shift.declaredCashMinor = decCash;
    shift.declaredCardMinor = decCard;
    shift.declaredInstapayMinor = decInstapay;
    shift.cashVarianceMinor = decCash - expectedCash;
    shift.cardVarianceMinor = decCard - expectedCard;
    shift.instapayVarianceMinor = decInstapay - expectedInstapay;
    shift.salesCount = salesCount;
    shift.netSalesMinor = netSales;

    this.recordAudit(
      shift.userId,
      'SHIFT_CLOSE',
      `إقفال الوردية (${salesCount} فواتير · صافي المبيعات ${(netSales / 100).toFixed(2)})`,
      'INFO'
    );
    this.persist();
    if (this.persistEnabled) {
      try {
        this.createSqliteBackup();
      } catch {
        // best-effort automatic Z-report backup
      }
    }
    return structuredClone(shift);
  }

  updateKdsStatus(orderId: string, status: KdsStatus): KdsOrder {
    if (!VALID_KDS_STATUSES.has(status)) {
      throw new Error(`حالة المطبخ غير صالحة: ${String(status)}`);
    }
    const order = this.state.kdsOrders.find((o) => o.id === orderId);
    if (!order) throw new Error('الطلب غير موجود في شاشة المطبخ');
    order.status = status;
    order.updatedAt = new Date().toISOString();
    this.persist();
    return structuredClone(order);
  }

  setTableStatus(tableId: string, status: 'AVAILABLE' | 'OCCUPIED' | 'RESERVED') {
    if (!VALID_TABLE_STATUSES.has(status)) {
      throw new Error(`حالة الطاولة غير صالحة: ${String(status)}`);
    }
    const t = this.state.tables.find((x) => x.id === tableId);
    if (!t) throw new Error('الطاولة غير موجودة');
    t.status = status;
    if (status === 'AVAILABLE') {
      t.activeOrderLabel = undefined;
      t.activeTotalMinor = undefined;
    }
    this.persist();
    return structuredClone(t);
  }

  syncCustomerDisplay(display: Partial<CustomerDisplayState>) {
    const cur = this.state.customerDisplay;
    const validModes = new Set<CustomerDisplayState['mode']>(['IDLE', 'CART', 'RECEIPT']);
    this.state.customerDisplay = {
      mode: display?.mode && validModes.has(display.mode) ? display.mode : cur.mode,
      items: Array.isArray(display?.items) ? structuredClone(display.items) : cur.items,
      subtotalMinor:
        typeof display?.subtotalMinor === 'number' && Number.isFinite(display.subtotalMinor)
          ? Math.trunc(display.subtotalMinor)
          : cur.subtotalMinor,
      discountMinor:
        typeof display?.discountMinor === 'number' && Number.isFinite(display.discountMinor)
          ? Math.trunc(display.discountMinor)
          : cur.discountMinor,
      vatMinor:
        typeof display?.vatMinor === 'number' && Number.isFinite(display.vatMinor)
          ? Math.trunc(display.vatMinor)
          : cur.vatMinor,
      totalMinor:
        typeof display?.totalMinor === 'number' && Number.isFinite(display.totalMinor)
          ? Math.trunc(display.totalMinor)
          : cur.totalMinor,
      lastInvoiceNumber:
        display?.lastInvoiceNumber !== undefined ? display.lastInvoiceNumber : cur.lastInvoiceNumber,
      lastQrCodeBase64:
        display?.lastQrCodeBase64 !== undefined ? display.lastQrCodeBase64 : cur.lastQrCodeBase64,
      updatedAt: new Date().toISOString(),
    };
    this.persist();
    return structuredClone(this.state.customerDisplay);
  }

  drainTaxOutbox(): { submittedCount: number } {
    let submittedCount = 0;
    for (const inv of this.state.invoices) {
      if (inv.taxStatus !== 'SUBMITTED') {
        inv.taxStatus = 'SUBMITTED';
        submittedCount += 1;
      }
    }
    this.persist();
    return { submittedCount };
  }

  updateConfig(patch: Partial<TerminalConfig> & { country?: CountryCode }): TerminalConfig {
    if (patch.country && (patch.country === 'KSA' || patch.country === 'EGY') && patch.country !== this.state.config.country) {
      this.state.config.country = patch.country;
      this.state.config.currency = patch.country === 'KSA' ? 'SAR' : 'EGP';
      this.state.config.vatBps = patch.country === 'KSA' ? 1500 : 1400;
    }
    if (patch.branchName !== undefined) this.state.config.branchName = patch.branchName.trim() || this.state.config.branchName;
    if (patch.sellerName !== undefined) this.state.config.sellerName = patch.sellerName.trim() || this.state.config.sellerName;
    if (patch.sellerNameEn !== undefined) this.state.config.sellerNameEn = patch.sellerNameEn.trim() || this.state.config.sellerNameEn;
    if (patch.vatNumber !== undefined) this.state.config.vatNumber = patch.vatNumber.trim();
    if (patch.receiptFooter !== undefined) this.state.config.receiptFooter = patch.receiptFooter.trim();
    if (patch.printerIp !== undefined) this.state.config.printerIp = patch.printerIp.trim();
    if (patch.printerPort !== undefined) {
      const port = Number(patch.printerPort);
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new Error('منفذ الطابعة يجب أن يكون بين 1 و 65535');
      }
      this.state.config.printerPort = port;
    }
    if (patch.openDrawerOnCash !== undefined) {
      this.state.config.openDrawerOnCash = Boolean(patch.openDrawerOnCash);
    }
    this.persist();
    return structuredClone(this.state.config);
  }

  upsertCoupon(payload: { code: string; type: 'PERCENT' | 'FIXED'; value: number; minOrderMinor?: number }) {
    const code = (payload?.code || '').trim().toUpperCase();
    if (!code) throw new Error('أدخل كود الكوبون');
    if (payload.type !== 'PERCENT' && payload.type !== 'FIXED') {
      throw new Error('نوع الكوبون غير صالح');
    }
    const value = assertPositiveMinor(payload.value, 'أدخل قيمة خصم صحيحة');
    if (payload.type === 'PERCENT' && value > 100) {
      throw new Error('نسبة الخصم لا يمكن أن تتجاوز 100%');
    }
    const minOrderMinor =
      payload.minOrderMinor === undefined
        ? 0
        : assertNonNegInt(payload.minOrderMinor, 'الحد الأدنى للطلب غير صالح');

    const existing = this.state.coupons.find((c) => c.code === code);
    if (existing) {
      existing.type = payload.type;
      existing.value = value;
      existing.minOrderMinor = minOrderMinor;
      existing.active = true;
      this.persist();
      return structuredClone(existing);
    }
    const created: Coupon = {
      id: uid('cp'),
      code,
      type: payload.type,
      value,
      minOrderMinor,
      active: true,
      usageCount: 0,
    };
    this.state.coupons.unshift(created);
    this.persist();
    return structuredClone(created);
  }

  toggleCoupon(couponId: string) {
    const c = this.state.coupons.find((x) => x.id === couponId);
    if (!c) throw new Error('الكوبون غير موجود');
    c.active = !c.active;
    this.persist();
    return structuredClone(c);
  }

  addStaffUser(payload: {
    name: string;
    role: StaffUser['role'];
    pin: string;
    baseSalaryMinor?: number;
    commissionBps?: number;
    userId?: string;
  }) {
    const actor = this.assertManagerOrOwner(payload.userId, true);
    const name = (payload?.name || '').trim();
    if (!name) throw new Error('اسم الموظف مطلوب');
    if (!VALID_ROLES.has(payload.role)) throw new Error('صلاحية الموظف غير صالحة');
    const pin = (payload?.pin || '').trim();
    if (!/^\d{4,6}$/.test(pin)) throw new Error('رمز PIN يجب أن يكون من 4 إلى 6 أرقام');
    if (this.state.users.some((u) => verifyPinAgainstStored(pin, u.pin))) {
      throw new Error('رمز PIN مستخدم لموظف آخر — اختر رمزاً مختلفاً');
    }
    const baseSalaryMinor =
      payload.baseSalaryMinor === undefined
        ? 350000
        : assertNonNegInt(payload.baseSalaryMinor, 'الراتب الأساسي غير صالح');
    const commissionBps =
      payload.commissionBps === undefined
        ? 200
        : Math.min(2500, assertNonNegInt(payload.commissionBps, 'نسبة العمولة غير صالحة'));

    const user: StaffUser = {
      id: uid('u'),
      name,
      role: payload.role,
      pin: hashPin(pin),
      active: true,
      baseSalaryMinor,
      commissionBps,
    };
    this.state.users.push(user);
    this.recordAudit(actor.id, 'STAFF_ADDED', `إضافة موظف جديد: ${user.name} (${user.role})`, 'SENSITIVE');
    this.persist();
    return structuredClone(user);
  }

  verifyStaffPin(userId: string, pin: string): StaffUser | null {
    const cleanPin = typeof pin === 'string' ? pin.trim() : '';
    if (!userId || !cleanPin) return null;
    const user = this.state.users.find((u) => u.id === userId && u.active);
    if (!user) return null;
    if (!verifyPinAgainstStored(cleanPin, user.pin)) return null;
    if (!isHashedPin(user.pin)) {
      user.pin = hashPin(cleanPin);
      this.persist();
    }
    return structuredClone(user);
  }

  toggleStaffActive(staffId: string, actorUserId?: string): StaffUser {
    const actor = this.assertManagerOrOwner(actorUserId, true);
    const target = this.state.users.find((u) => u.id === staffId);
    if (!target) throw new Error('الموظف غير موجود');
    if (target.active && target.role === 'OWNER') {
      const activeOwners = this.state.users.filter((u) => u.active && u.role === 'OWNER');
      if (activeOwners.length <= 1) {
        throw new Error('لا يمكن تعطيل حساب المالك الوحيد النشط');
      }
    }
    target.active = !target.active;
    if (!target.active) target.clockedInAt = undefined;
    this.recordAudit(
      actor.id,
      'STAFF_TOGGLED',
      `${target.active ? 'تفعيل' : 'تعطيل'} حساب الموظف ${target.name}`,
      'SENSITIVE'
    );
    this.persist();
    return structuredClone(target);
  }

  switchBranch(branchId: string, userId?: string): Branch {
    const actor = this.resolveUser(userId, true);
    const target = this.state.branches.find((b) => b.id === branchId && b.active);
    if (!target) throw new Error('الفرع المطلوب غير موجود');
    const prevBranchId = this.state.config.activeBranchId || 'br-riyadh';
    for (const prod of this.state.products) {
      if (!prod.branchStock) prod.branchStock = {};
      prod.branchStock[prevBranchId] = prod.stockQty;
      prod.stockQty = prod.branchStock[target.id] ?? 0;
    }
    this.state.config.activeBranchId = target.id;
    this.state.config.branchName = target.nameAr;
    this.recordAudit(actor.id, 'BRANCH_SWITCH', `تبديل فرع التشغيل إلى ${target.nameAr}`, 'INFO');
    this.persist();
    return structuredClone(target);
  }

  addBranch(payload: {
    code: string;
    nameAr: string;
    nameEn?: string;
    city: string;
    type: 'STORE' | 'WAREHOUSE';
    phone?: string;
    userId?: string;
  }): Branch {
    const actor = this.assertManagerOrOwner(payload.userId, true);
    const nameAr = (payload?.nameAr || '').trim();
    const code = (payload?.code || '').trim().toUpperCase();
    if (!nameAr || !code) {
      throw new Error('اسم الفرع والرمز مطلوبان');
    }
    if (payload.type !== 'STORE' && payload.type !== 'WAREHOUSE') {
      throw new Error('نوع الفرع غير صالح');
    }
    if (this.state.branches.some((b) => b.code.toUpperCase() === code)) {
      throw new Error(`رمز الفرع مستخدم مسبقاً: ${code}`);
    }
    const br: Branch = {
      id: uid('br'),
      code,
      nameAr,
      nameEn: payload.nameEn?.trim() || nameAr,
      city: (payload.city || '').trim() || 'الرياض',
      type: payload.type,
      phone: payload.phone?.trim() || '',
      active: true,
    };
    this.state.branches.push(br);
    for (const prod of this.state.products) {
      if (!prod.branchStock) prod.branchStock = {};
      prod.branchStock[br.id] = 0;
    }
    this.recordAudit(actor.id, 'BRANCH_CREATED', `إنشاء فرع/مستودع جديد: ${br.nameAr}`, 'SENSITIVE');
    this.persist();
    return structuredClone(br);
  }

  createBranchTransfer(payload: {
    fromBranchId: string;
    toBranchId: string;
    productId: string;
    qty: number;
    notes?: string;
    userId?: string;
  }): BranchTransfer {
    const actor = this.assertManagerOrOwner(payload.userId, true);
    if (payload.fromBranchId === payload.toBranchId) {
      throw new Error('لا يمكن التحويل إلى نفس الفرع');
    }
    const fromBr = this.state.branches.find((b) => b.id === payload.fromBranchId && b.active);
    const toBr = this.state.branches.find((b) => b.id === payload.toBranchId && b.active);
    const prod = this.state.products.find((p) => p.id === payload.productId);
    if (!fromBr || !toBr || !prod) throw new Error('بيانات الفرع أو المنتج غير صالحة');
    const qty = assertPositiveInt(payload.qty, 'كمية التحويل غير صالحة');

    if (!prod.branchStock) prod.branchStock = { [this.state.config.activeBranchId]: prod.stockQty };
    const available =
      fromBr.id === this.state.config.activeBranchId
        ? prod.stockQty
        : (prod.branchStock[fromBr.id] ?? 0);
    if (available < qty) {
      throw new Error(`الرصيد المتاح في ${fromBr.nameAr} هو ${available} فقط`);
    }

    prod.branchStock[fromBr.id] = available - qty;
    if (fromBr.id === this.state.config.activeBranchId) {
      prod.stockQty = prod.branchStock[fromBr.id];
    }

    const now = new Date().toISOString();
    const ref = `TRF-${String(this.state.branchTransfers.length + 1).padStart(4, '0')}`;
    const transfer: BranchTransfer = {
      id: uid('tr'),
      reference: ref,
      fromBranchId: fromBr.id,
      fromBranchName: fromBr.nameAr,
      toBranchId: toBr.id,
      toBranchName: toBr.nameAr,
      productId: prod.id,
      productName: prod.nameAr,
      qty,
      status: 'IN_TRANSIT',
      notes: payload.notes?.trim() || 'تحويل مخزني بين الفروع',
      createdBy: actor.name,
      createdAt: now,
    };
    this.state.branchTransfers.unshift(transfer);
    this.pushStockMovement({
      id: uid('sm'),
      productId: prod.id,
      productName: prod.nameAr,
      sku: prod.sku,
      deltaQty: -qty,
      balanceAfter: prod.branchStock[fromBr.id],
      type: 'TRANSFER_OUT',
      branchId: fromBr.id,
      reference: ref,
      reason: `صرف تحويل إلى ${toBr.nameAr}`,
      createdAt: now,
    });
    this.recordAudit(actor.id, 'BRANCH_TRANSFER', `إرسال تحويل ${ref} (${qty}× ${prod.nameAr}) إلى ${toBr.nameAr}`, 'INFO');
    this.persist();
    return structuredClone(transfer);
  }

  receiveBranchTransfer(transferId: string, userId?: string): BranchTransfer {
    const actor = this.resolveUser(userId, true);
    const tr = this.state.branchTransfers.find((t) => t.id === transferId);
    if (!tr) throw new Error('أمر التحويل غير موجود');
    if (tr.status === 'RECEIVED') throw new Error('تم استلام هذا التحويل مسبقاً');
    const prod = this.state.products.find((p) => p.id === tr.productId);
    if (!prod) throw new Error('المنتج غير موجود');

    if (!prod.branchStock) prod.branchStock = {};
    const currentDest =
      tr.toBranchId === this.state.config.activeBranchId
        ? prod.stockQty
        : (prod.branchStock[tr.toBranchId] ?? 0);
    prod.branchStock[tr.toBranchId] = currentDest + tr.qty;
    if (tr.toBranchId === this.state.config.activeBranchId) {
      prod.stockQty = prod.branchStock[tr.toBranchId];
    }

    const now = new Date().toISOString();
    tr.status = 'RECEIVED';
    tr.receivedAt = now;
    this.pushStockMovement({
      id: uid('sm'),
      productId: prod.id,
      productName: prod.nameAr,
      sku: prod.sku,
      deltaQty: tr.qty,
      balanceAfter: prod.branchStock[tr.toBranchId],
      type: 'TRANSFER_IN',
      branchId: tr.toBranchId,
      reference: tr.reference,
      reason: `استلام تحويل من ${tr.fromBranchName}`,
      createdAt: now,
    });
    this.recordAudit(actor.id, 'TRANSFER_RECEIVED', `استلام التحويل ${tr.reference} (${tr.qty}× ${prod.nameAr}) في ${tr.toBranchName}`, 'INFO');
    this.persist();
    return structuredClone(tr);
  }

  recordWaste(payload: { productId: string; qty: number; reason: string; userId?: string }): WasteLog {
    const actor = this.resolveUser(payload.userId, true);
    const prod = this.state.products.find((p) => p.id === payload.productId);
    if (!prod) throw new Error('المنتج غير موجود');
    const qty = assertPositiveInt(payload.qty, 'كمية الهالك غير صالحة');
    if (prod.stockQty < qty) throw new Error('كمية الهالك أكبر من الرصيد المتاح');
    const reason = (payload.reason || '').trim() || 'تالف / انتهاء صلاحية';
    const totalCostMinor = prod.costMinor * qty;
    const validatedWasteLines =
      totalCostMinor > 0
        ? this.validateJournalForStore(buildWasteJournalLines(totalCostMinor))
        : undefined;

    const now = new Date().toISOString();
    const activeBranchId = this.state.config.activeBranchId || 'br-riyadh';

    prod.stockQty -= qty;
    if (prod.branchStock) prod.branchStock[activeBranchId] = prod.stockQty;

    const waste: WasteLog = {
      id: uid('wst'),
      productId: prod.id,
      productName: prod.nameAr,
      qty,
      unitCostMinor: prod.costMinor,
      totalCostMinor,
      reason,
      userName: actor.name,
      branchId: activeBranchId,
      createdAt: now,
    };
    this.state.wasteLogs.unshift(waste);
    this.pushStockMovement({
      id: uid('sm'),
      productId: prod.id,
      productName: prod.nameAr,
      sku: prod.sku,
      deltaQty: -qty,
      balanceAfter: prod.stockQty,
      type: 'WASTE',
      branchId: activeBranchId,
      reference: waste.id.toUpperCase(),
      reason: `هالك / تالف: ${reason}`,
      createdAt: now,
    });
    if (validatedWasteLines) {
      this.pushJournal(
        {
          refType: 'WASTE',
          refId: waste.id,
          memo: `قيد هالك مخزون: ${qty}× ${prod.nameAr} (${reason})`,
          lines: validatedWasteLines,
          createdAt: now,
        },
        validatedWasteLines
      );
    }
    this.recordAudit(actor.id, 'STOCK_WASTE', `تسجيل هالك ${qty}× ${prod.nameAr} — السبب: ${reason}`, 'SENSITIVE');
    this.persist();
    return structuredClone(waste);
  }

  restockRawMaterial(payload: { rawMaterialId: string; qty: number; userId?: string }): RawMaterial {
    const actor = this.resolveUser(payload.userId, true);
    const mat = this.state.rawMaterials.find((r) => r.id === payload.rawMaterialId);
    if (!mat) throw new Error('المادة الخام غير موجودة');
    const qty = Number(payload.qty);
    if (!Number.isFinite(qty) || qty <= 0) throw new Error('أدخل كمية توريد صالحة');
    mat.stockQty = Math.round((mat.stockQty + qty) * 1000) / 1000;
    this.recordAudit(actor.id, 'RAW_RESTOCK', `توريد مادة خام: +${qty} ${mat.unit} ${mat.nameAr}`, 'INFO');
    this.persist();
    return structuredClone(mat);
  }

  updateProductRecipe(payload: { productId: string; recipe: RecipeIngredient[]; userId?: string }): Product {
    const actor = this.resolveUser(payload.userId, true);
    const prod = this.state.products.find((p) => p.id === payload.productId);
    if (!prod) throw new Error('المنتج غير موجود');
    if (!Array.isArray(payload.recipe)) throw new Error('بيانات الوصفة غير صالحة');
    const cleanRecipe: RecipeIngredient[] = [];
    for (const r of payload.recipe) {
      if (!Number.isFinite(r.qtyPerUnit)) throw new Error('كمية المادة الخام في الوصفة غير صالحة');
      if (r.qtyPerUnit <= 0) continue;
      if (!this.state.rawMaterials.some((m) => m.id === r.rawMaterialId)) {
        throw new Error(`المادة الخام غير موجودة: ${r.rawMaterialId}`);
      }
      cleanRecipe.push({ rawMaterialId: r.rawMaterialId, qtyPerUnit: r.qtyPerUnit });
    }
    prod.recipe = cleanRecipe;
    this.recordAudit(actor.id, 'RECIPE_UPDATED', `تحديث وصفة BOM للمنتج ${prod.nameAr}`, 'INFO');
    this.persist();
    return structuredClone(prod);
  }

  toggleClockInOut(userId: string): { user: StaffUser; action: 'CLOCK_IN' | 'CLOCK_OUT' } {
    const user = this.resolveUser(userId, false);
    const now = new Date().toISOString();
    const activeBranchId = this.state.config.activeBranchId || 'br-riyadh';

    if (!user.clockedInAt) {
      user.clockedInAt = now;
      this.state.attendanceLogs.unshift({
        id: uid('att'),
        userId: user.id,
        userName: user.name,
        clockIn: now,
        branchId: activeBranchId,
      });
      if (this.state.attendanceLogs.length > MAX_ATTENDANCE_LOGS) {
        this.state.attendanceLogs.length = MAX_ATTENDANCE_LOGS;
      }
      this.recordAudit(user.id, 'CLOCK_IN', `تسجيل حضور الموظف ${user.name}`, 'INFO');
      this.persist();
      return { user: structuredClone(user), action: 'CLOCK_IN' };
    } else {
      const openLog = this.state.attendanceLogs.find((a) => a.userId === user.id && !a.clockOut);
      const startMs = new Date(user.clockedInAt).getTime();
      const durationMinutes = Math.max(1, Math.round((Date.now() - startMs) / 60000));
      if (openLog) {
        openLog.clockOut = now;
        openLog.durationMinutes = durationMinutes;
      }
      user.clockedInAt = undefined;
      this.recordAudit(user.id, 'CLOCK_OUT', `تسجيل انصراف الموظف ${user.name} (${durationMinutes} دقيقة)`, 'INFO');
      this.persist();
      return { user: structuredClone(user), action: 'CLOCK_OUT' };
    }
  }

  runPayroll(payload: { periodLabel?: string; userId?: string }): PayrollRun {
    const actor = this.assertManagerOrOwner(payload.userId, true);
    const items = computeStaffCommissions(this.state.users, this.state.invoices);
    const totalBaseMinor = items.reduce((s, i) => s + i.baseSalaryMinor, 0);
    const totalCommissionMinor = items.reduce((s, i) => s + i.commissionMinor, 0);
    const grandTotalMinor = totalBaseMinor + totalCommissionMinor;
    if (grandTotalMinor <= 0) throw new Error('لا توجد مستحقات رواتب لصرفها');

    const validatedPayrollLines = this.validateJournalForStore(buildPayrollJournalLines(grandTotalMinor));

    const now = new Date().toISOString();
    const periodLabel =
      payload.periodLabel?.trim() ||
      new Date().toLocaleDateString('ar-SA', { month: 'long', year: 'numeric' });
    const run: PayrollRun = {
      id: uid('pay'),
      periodLabel,
      totalBaseMinor,
      totalCommissionMinor,
      grandTotalMinor,
      staffCount: items.length,
      items,
      createdBy: actor.name,
      createdAt: now,
    };
    this.state.payrollRuns.unshift(run);
    this.pushJournal(
      {
        refType: 'PAYROLL',
        refId: run.id,
        memo: `مسير الرواتب والعمولات — ${periodLabel} (${items.length} موظفين)`,
        lines: validatedPayrollLines,
        createdAt: now,
      },
      validatedPayrollLines
    );
    this.recordAudit(
      actor.id,
      'PAYROLL_RUN',
      `اعتماد وصرف مسير رواتب وعمولات (${periodLabel}) بقيمة ${(grandTotalMinor / 100).toFixed(2)}`,
      'SENSITIVE'
    );
    this.persist();
    return structuredClone(run);
  }

  importProductsBatch(
    rows: Array<{
      sku: string;
      barcode?: string;
      nameAr: string;
      nameEn?: string;
      category?: string;
      priceMinor: number;
      costMinor?: number;
      stockQty?: number;
      minStockQty?: number;
    }>
  ): { added: number; skipped: number; errors: string[] } {
    let added = 0;
    let skipped = 0;
    const errors: string[] = [];
    for (let i = 0; i < rows.length; i += 1) {
      const r = rows[i];
      try {
        if (!r || !r.sku?.trim() || !r.nameAr?.trim() || !Number.isFinite(r.priceMinor) || r.priceMinor < 0) {
          skipped += 1;
          errors.push(`Row ${i + 1}: invalid sku/nameAr/price`);
          continue;
        }
        this.upsertProduct({
          sku: r.sku.trim(),
          barcode: r.barcode?.trim() || r.sku.trim(),
          nameAr: r.nameAr.trim(),
          nameEn: r.nameEn?.trim() || r.nameAr.trim(),
          category: r.category?.trim() || 'عام',
          priceMinor: Math.round(r.priceMinor),
          costMinor: Number.isFinite(r.costMinor) && (r.costMinor ?? 0) >= 0 ? Math.round(r.costMinor!) : 0,
          stockQty: Number.isFinite(r.stockQty) && (r.stockQty ?? 0) >= 0 ? Math.round(r.stockQty!) : 0,
          minStockQty: Number.isFinite(r.minStockQty) && (r.minStockQty ?? 0) >= 0 ? Math.round(r.minStockQty!) : 5,
        });
        added += 1;
      } catch (err) {
        skipped += 1;
        errors.push(`Row ${i + 1}: ${err instanceof Error ? err.message : 'failed'}`);
      }
    }
    return { added, skipped, errors: errors.slice(0, 10) };
  }

  importCustomersBatch(
    rows: Array<{
      name: string;
      phone: string;
      vatNumber?: string;
      creditLimitMinor?: number;
    }>
  ): { added: number; skipped: number; errors: string[] } {
    let added = 0;
    let skipped = 0;
    const errors: string[] = [];
    for (let i = 0; i < rows.length; i += 1) {
      const r = rows[i];
      try {
        if (!r || !r.name?.trim() || !r.phone?.trim()) {
          skipped += 1;
          errors.push(`Row ${i + 1}: invalid name/phone`);
          continue;
        }
        this.upsertCustomer({
          name: r.name.trim(),
          phone: r.phone.trim(),
          vatNumber: r.vatNumber?.trim() || undefined,
          creditLimitMinor:
            Number.isFinite(r.creditLimitMinor) && (r.creditLimitMinor ?? 0) >= 0
              ? Math.round(r.creditLimitMinor!)
              : 0,
        });
        added += 1;
      } catch (err) {
        skipped += 1;
        errors.push(`Row ${i + 1}: ${err instanceof Error ? err.message : 'failed'}`);
      }
    }
    return { added, skipped, errors: errors.slice(0, 10) };
  }

  restoreBackup(snapshot: unknown, actorUserId?: string): ErpState {
    const actor = this.assertManagerOrOwner(actorUserId, true);
    if (!isValidErpState(snapshot)) {
      throw new Error('ملف النسخة الاحتياطية غير صالح أو غير مكتمل');
    }
    const candidate = snapshot as ErpState;
    if (
      !Array.isArray(candidate.invoices) ||
      !Array.isArray(candidate.customers) ||
      !Array.isArray(candidate.accounts) ||
      !Array.isArray(candidate.users) ||
      !Array.isArray(candidate.tables)
    ) {
      throw new Error('هيكل ملف النسخة الاحتياطية غير صالح');
    }

    const existingPinsById = new Map(this.state.users.map((u) => [u.id, u.pin]));
    const restoredUsers = candidate.users.map((u) => {
      const preserved = existingPinsById.get(u.id);
      const cleanPin = typeof u.pin === 'string' && u.pin.trim() ? u.pin.trim() : preserved || '';
      return { ...u, pin: cleanPin };
    });

    if (!restoredUsers.some((u) => u.active && u.role === 'OWNER' && u.pin)) {
      const currentOwner = this.state.users.find((u) => u.active && u.role === 'OWNER');
      if (currentOwner) {
        const idx = restoredUsers.findIndex((u) => u.id === currentOwner.id);
        if (idx >= 0) {
          restoredUsers[idx] = { ...restoredUsers[idx], active: true, pin: currentOwner.pin };
        } else {
          restoredUsers.unshift(structuredClone(currentOwner));
        }
      }
    }

    if (this.persistEnabled) {
      try {
        this.createSqliteBackup();
      } catch {
        // best-effort pre-restore safety snapshot
      }
    }
    const next = structuredClone(candidate);
    next.users = restoredUsers;
    this.state = next;
    this.recordAudit(actor.id, 'BACKUP_RESTORED', 'استعادة نسخة احتياطية كاملة للنظام', 'SENSITIVE');
    this.persist();
    return this.getState();
  }

  cleanStartStore(patch?: Partial<TerminalConfig> & { country?: CountryCode }): ErpState {
    if (patch) {
      this.updateConfig(patch);
    }
    this.state.products = [];
    this.state.rawMaterials = [];
    this.state.wasteLogs = [];
    this.state.customers = [];
    this.state.suppliers = [];
    this.state.invoices = [];
    this.state.heldCarts = [];
    this.state.journalEntries = [];
    this.state.stockMovements = [];
    this.state.expenses = [];
    this.state.purchaseOrders = [];
    this.state.shifts = [];
    this.state.kdsOrders = [];
    this.state.quotations = [];
    this.state.branchTransfers = [];
    this.state.coupons = [];
    this.state.attendanceLogs = [];
    this.state.payrollRuns = [];
    this.state.auditLogs = [];
    for (const u of this.state.users) {
      u.clockedInAt = undefined;
    }
    for (const t of this.state.tables) {
      t.status = 'AVAILABLE';
      t.activeOrderLabel = undefined;
      t.activeTotalMinor = undefined;
    }
    this.state.customerDisplay = {
      mode: 'IDLE',
      items: [],
      subtotalMinor: 0,
      discountMinor: 0,
      vatMinor: 0,
      totalMinor: 0,
      updatedAt: new Date().toISOString(),
    };
    this.persist();
    return this.getState();
  }

  resetDemo(): ErpState {
    this.state = createInitialSeedState();
    this.persist();
    return this.getState();
  }
}

export const erpStore = new ErpStore();
