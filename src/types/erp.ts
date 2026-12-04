export type CountryCode = 'KSA' | 'EGY';
export type CurrencyCode = 'SAR' | 'EGP';
export type UserRole = 'OWNER' | 'MANAGER' | 'CASHIER';
export type PaymentMethod = 'CASH' | 'CARD_MADA' | 'INSTAPAY' | 'CREDIT';
export type InvoiceDocType = 'INVOICE' | 'CREDIT_NOTE';
export type InvoiceSubtype = 'B2C' | 'B2B';
export type OrderType = 'TAKEAWAY' | 'DINE_IN' | 'DELIVERY';
export type DeliveryChannel = 'DIRECT' | 'HUNGERSTATION' | 'JAHEZ' | 'KEETA';
export type PrinterRoute = 'CASHIER' | 'KITCHEN' | 'BAR';
export type KdsStatus = 'NEW' | 'PREPARING' | 'READY' | 'SERVED';
export type AccountType = 'ASSET' | 'LIABILITY' | 'EQUITY' | 'REVENUE' | 'EXPENSE';

export interface TerminalConfig {
  tenantId: string;
  terminalId: string;
  activeBranchId: string;
  branchName: string;
  sellerName: string;
  sellerNameEn: string;
  vatNumber: string;
  country: CountryCode;
  currency: CurrencyCode;
  vatBps: number; // 1500 = 15% (KSA), 1400 = 14% (EGY)
  loyaltyUnitMinor: number; // earn 1 point per 10.00 (1000 minor)
  loyaltyPointValueMinor: number; // 1 point = 0.50 (50 minor)
  receiptFooter: string;
  printerIp?: string;
  printerPort?: number;
  openDrawerOnCash?: boolean;
}

export interface Branch {
  id: string;
  code: string;
  nameAr: string;
  nameEn: string;
  city: string;
  type: 'STORE' | 'WAREHOUSE';
  phone: string;
  active: boolean;
}

export interface BranchTransfer {
  id: string;
  reference: string;
  fromBranchId: string;
  fromBranchName: string;
  toBranchId: string;
  toBranchName: string;
  productId: string;
  productName: string;
  qty: number;
  status: 'IN_TRANSIT' | 'RECEIVED';
  notes: string;
  createdBy: string;
  createdAt: string;
  receivedAt?: string;
}

export interface StaffUser {
  id: string;
  name: string;
  role: UserRole;
  pin: string;
  active: boolean;
  baseSalaryMinor: number;
  commissionBps: number; // e.g. 200 = 2.00%
  clockedInAt?: string;
}

export interface AttendanceLog {
  id: string;
  userId: string;
  userName: string;
  clockIn: string;
  clockOut?: string;
  durationMinutes?: number;
  branchId: string;
}

export interface PayrollItem {
  userId: string;
  userName: string;
  role: UserRole;
  salesMinor: number;
  baseSalaryMinor: number;
  commissionMinor: number;
  totalMinor: number;
}

export interface PayrollRun {
  id: string;
  periodLabel: string;
  totalBaseMinor: number;
  totalCommissionMinor: number;
  grandTotalMinor: number;
  staffCount: number;
  items: PayrollItem[];
  createdBy: string;
  createdAt: string;
}

export interface AuditLogEntry {
  id: string;
  timestamp: string;
  userId: string;
  userName: string;
  userRole: UserRole;
  branchName: string;
  actionType: string;
  summary: string;
  severity: 'INFO' | 'SENSITIVE';
}

export interface ModifierOption {
  id: string;
  nameAr: string;
  nameEn: string;
  priceDeltaMinor: number;
}

export interface ModifierGroup {
  id: string;
  nameAr: string;
  nameEn: string;
  multiSelect?: boolean;
  options: ModifierOption[];
}

export interface SelectedModifier {
  optionId: string;
  nameAr: string;
  nameEn: string;
  priceDeltaMinor: number;
}

export interface RawMaterial {
  id: string;
  sku: string;
  nameAr: string;
  nameEn: string;
  unit: string;
  stockQty: number;
  minStockQty: number;
  unitCostMinor: number;
}

export interface RecipeIngredient {
  rawMaterialId: string;
  qtyPerUnit: number;
}

export interface WasteLog {
  id: string;
  productId: string;
  productName: string;
  qty: number;
  unitCostMinor: number;
  totalCostMinor: number;
  reason: string;
  userName: string;
  branchId: string;
  createdAt: string;
}

export interface Product {
  id: string;
  sku: string;
  barcode: string;
  nameAr: string;
  nameEn: string;
  category: string;
  priceMinor: number;
  costMinor: number;
  stockQty: number;
  branchStock?: Record<string, number>;
  minStockQty: number;
  printerRoute: PrinterRoute;
  imageKey?: string;
  accentColor?: string;
  modifierGroups?: ModifierGroup[];
  recipe?: RecipeIngredient[];
  active: boolean;
}

export interface Customer {
  id: string;
  name: string;
  phone: string;
  vatNumber: string;
  loyaltyPoints: number;
  creditBalanceMinor: number;
  creditLimitMinor: number;
  totalSpentMinor: number;
  visitsCount: number;
  createdAt: string;
}

export interface Supplier {
  id: string;
  name: string;
  phone: string;
  vatNumber: string;
  balanceMinor: number; // amount we owe supplier
  createdAt: string;
}

export interface PurchaseItem {
  productId: string;
  productName: string;
  qty: number;
  unitCostMinor: number;
  lineTotalMinor: number;
}

export interface PurchaseOrder {
  id: string;
  reference: string;
  supplierId: string;
  supplierName: string;
  items: PurchaseItem[];
  subtotalMinor: number;
  vatMinor: number;
  totalMinor: number;
  notes: string;
  createdAt: string;
}

export interface InvoiceLineItem {
  productId: string;
  sku: string;
  nameAr: string;
  nameEn: string;
  qty: number;
  unitPriceMinor: number;
  unitCostMinor: number;
  lineDiscountMinor: number;
  lineTotalMinor: number;
  printerRoute: PrinterRoute;
  modifiers?: SelectedModifier[];
  notes?: string;
}

export interface TenderPayment {
  method: PaymentMethod;
  amountMinor: number;
  reference?: string;
}

export interface Invoice {
  id: string;
  icv: number;
  invoiceNumber: string;
  docType: InvoiceDocType;
  invoiceSubtype: InvoiceSubtype;
  origInvoiceId?: string;
  reason?: string;
  branchId?: string;
  shiftId?: string;
  userId: string;
  cashierName: string;
  customerId?: string;
  customerName?: string;
  buyerName?: string;
  buyerVat?: string;
  orderType: OrderType;
  deliveryChannel?: DeliveryChannel;
  deliveryRef?: string;
  tableNo?: string;
  items: InvoiceLineItem[];
  payments: TenderPayment[];
  subtotalMinor: number;
  discountMinor: number;
  vatMinor: number;
  totalMinor: number;
  cogsMinor: number;
  pointsEarned: number;
  pointsRedeemed: number;
  couponCode?: string;
  prevHash: string;
  hash: string;
  qrCodeBase64: string;
  taxStatus: 'PENDING' | 'SUBMITTED' | 'FAILED';
  createdAt: string;
}

export interface HeldCart {
  id: string;
  label: string;
  customerId?: string;
  orderType: OrderType;
  deliveryChannel?: DeliveryChannel;
  tableNo?: string;
  discountMinor: number;
  items: Array<{
    productId: string;
    qty: number;
    lineDiscountMinor: number;
    modifiers?: SelectedModifier[];
    notes?: string;
  }>;
  createdAt: string;
}

export interface Quotation {
  id: string;
  quoteNumber: string;
  customerId?: string;
  customerName: string;
  items: InvoiceLineItem[];
  subtotalMinor: number;
  discountMinor: number;
  vatMinor: number;
  totalMinor: number;
  status: 'DRAFT' | 'SENT' | 'CONVERTED';
  convertedInvoiceId?: string;
  validUntil: string;
  notes: string;
  createdAt: string;
}

export interface ShiftCashMovement {
  id: string;
  type: 'IN' | 'OUT';
  amountMinor: number;
  reason: string;
  createdAt: string;
}

export interface Shift {
  id: string;
  userId: string;
  cashierName: string;
  openedAt: string;
  closedAt?: string;
  status: 'OPEN' | 'CLOSED';
  openingCashMinor: number;
  cashMovements: ShiftCashMovement[];
  expectedCashMinor?: number;
  expectedCardMinor?: number;
  expectedInstapayMinor?: number;
  declaredCashMinor?: number;
  declaredCardMinor?: number;
  declaredInstapayMinor?: number;
  cashVarianceMinor?: number;
  cardVarianceMinor?: number;
  instapayVarianceMinor?: number;
  salesCount?: number;
  netSalesMinor?: number;
}

export interface KdsOrderItem {
  nameAr: string;
  nameEn?: string;
  qty: number;
  station: 'KITCHEN' | 'BAR';
  modifiers?: SelectedModifier[];
  notes?: string;
}

export interface KdsOrder {
  id: string;
  invoiceId: string;
  invoiceNumber: string;
  orderType: OrderType;
  deliveryChannel?: DeliveryChannel;
  deliveryRef?: string;
  tableNo?: string;
  customerName?: string;
  items: KdsOrderItem[];
  status: KdsStatus;
  createdAt: string;
  updatedAt: string;
}

export interface Account {
  code: string;
  nameAr: string;
  nameEn: string;
  type: AccountType;
}

export interface JournalLine {
  accountCode: string;
  debitMinor: number;
  creditMinor: number;
}

export interface JournalEntry {
  id: string;
  entryNumber: string;
  refType:
    | 'POS_SALE'
    | 'POS_CREDIT_NOTE'
    | 'PURCHASE_ORDER'
    | 'EXPENSE'
    | 'CUSTOMER_PAYMENT'
    | 'SUPPLIER_PAYMENT'
    | 'WASTE'
    | 'PAYROLL'
    | 'MANUAL';
  refId: string;
  memo: string;
  lines: JournalLine[];
  createdAt: string;
}

export interface StockMovement {
  id: string;
  productId: string;
  productName: string;
  sku: string;
  deltaQty: number;
  balanceAfter: number;
  type: 'SALE' | 'RETURN' | 'PURCHASE' | 'ADJUSTMENT' | 'WASTE' | 'TRANSFER_OUT' | 'TRANSFER_IN';
  branchId?: string;
  reference: string;
  reason: string;
  createdAt: string;
}

export interface Expense {
  id: string;
  category: string;
  description: string;
  amountMinor: number;
  vatMinor: number;
  userId: string;
  createdAt: string;
}

export interface Coupon {
  id: string;
  code: string;
  type: 'PERCENT' | 'FIXED';
  value: number; // percent 1..100 or minor units
  minOrderMinor: number;
  active: boolean;
  usageCount: number;
}

export interface TableSpot {
  id: string;
  number: string;
  zone: string;
  seats: number;
  status: 'AVAILABLE' | 'OCCUPIED' | 'RESERVED';
  activeOrderLabel?: string;
  activeTotalMinor?: number;
}

export interface CustomerDisplayState {
  mode: 'IDLE' | 'CART' | 'RECEIPT';
  items: Array<{ nameAr: string; nameEn?: string; qty: number; lineTotalMinor: number }>;
  subtotalMinor: number;
  discountMinor: number;
  vatMinor: number;
  totalMinor: number;
  lastInvoiceNumber?: string;
  lastQrCodeBase64?: string;
  updatedAt: string;
}

export interface ErpState {
  config: TerminalConfig;
  branches: Branch[];
  branchTransfers: BranchTransfer[];
  users: StaffUser[];
  attendanceLogs: AttendanceLog[];
  payrollRuns: PayrollRun[];
  auditLogs: AuditLogEntry[];
  rawMaterials: RawMaterial[];
  wasteLogs: WasteLog[];
  products: Product[];
  customers: Customer[];
  suppliers: Supplier[];
  purchaseOrders: PurchaseOrder[];
  invoices: Invoice[];
  heldCarts: HeldCart[];
  quotations: Quotation[];
  shifts: Shift[];
  kdsOrders: KdsOrder[];
  accounts: Account[];
  journalEntries: JournalEntry[];
  stockMovements: StockMovement[];
  expenses: Expense[];
  coupons: Coupon[];
  tables: TableSpot[];
  customerDisplay: CustomerDisplayState;
}
