import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Search,
  Plus,
  Barcode,
  Truck,
  SlidersHorizontal,
  X,
  Printer,
  Edit3,
  Download,
  Upload,
  ArrowLeftRight,
  FlaskConical,
  Trash2,
  CheckCircle2,
  Zap,
} from 'lucide-react';
import type { ErpState, PrinterRoute, Product } from '../types/erp';
import { computeRecipeCostMinor, formatMoney } from '../lib/erpEngine';
import { downloadCsv, parseCsv } from '../lib/exportCsv';
import { getProductImageUrl } from '../lib/productImages';
import { BarcodeSvg } from './QrCodeSvg';
import { apiPost } from '../lib/api';
import { LifecycleBar } from './LifecycleBar';

interface InventoryViewProps {
  state: ErpState;
  activeUserId?: string;
  lang: 'ar' | 'en';
  onStateRefresh: (nextState: ErpState) => void;
  onNotify: (msg: string, tone?: 'ok' | 'error') => void;
}

export const InventoryView: React.FC<InventoryViewProps> = ({
  state,
  activeUserId = 'u-owner',
  lang,
  onStateRefresh,
  onNotify,
}) => {
  const isAr = lang === 'ar';
  const csvInputRef = useRef<HTMLInputElement>(null);
  const [subTab, setSubTab] = useState<'catalog' | 'purchasing' | 'recipes' | 'transfers' | 'ledger'>('catalog');
  const [search, setSearch] = useState('');
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [failedImgs, setFailedImgs] = useState<Record<string, boolean>>({});

  const [showProdModal, setShowProdModal] = useState(false);
  const [editId, setEditId] = useState<string | undefined>(undefined);
  const [pSku, setPSku] = useState('');
  const [pNameAr, setPNameAr] = useState('');
  const [pNameEn, setPNameEn] = useState('');
  const [pCat, setPCat] = useState('القهوة والمشروبات');
  const [pPrice, setPPrice] = useState('');
  const [pCost, setPCost] = useState('');
  const [pStock, setPStock] = useState('25');
  const [pMinStock, setPMinStock] = useState('10');
  const [pRoute, setPRoute] = useState<PrinterRoute>('BAR');

  const [barcodeProduct, setBarcodeProduct] = useState<Product | null>(null);

  const [poSupplierId, setPoSupplierId] = useState(state.suppliers[0]?.id ?? '');
  const [showAddSupplier, setShowAddSupplier] = useState(false);
  const [supName, setSupName] = useState('');
  const [supPhone, setSupPhone] = useState('');
  const [supVat, setSupVat] = useState('');

  useEffect(() => {
    if (!poSupplierId && state.suppliers.length > 0) {
      setPoSupplierId(state.suppliers[0].id);
    }
  }, [poSupplierId, state.suppliers]);
  const [poProductId, setPoProductId] = useState(state.products[0]?.id ?? '');
  const [poQty, setPoQty] = useState('20');
  const [poUnitCost, setPoUnitCost] = useState('10.00');
  const [poNotes, setPoNotes] = useState('');

  const [adjProductId, setAdjProductId] = useState(state.products[0]?.id ?? '');
  const [adjDelta, setAdjDelta] = useState('5');
  const [adjReason, setAdjReason] = useState('');

  const [wasteProductId, setWasteProductId] = useState(state.products[2]?.id ?? state.products[0]?.id ?? '');
  const [wasteQty, setWasteQty] = useState('1');
  const [wasteReason, setWasteReason] = useState('');

  const [trFrom, setTrFrom] = useState(state.branches[2]?.id ?? state.branches[0]?.id ?? 'br-warehouse');
  const [trTo, setTrTo] = useState(state.config.activeBranchId || 'br-riyadh');
  const [trProductId, setTrProductId] = useState(state.products[0]?.id ?? '');
  const [trQty, setTrQty] = useState('10');
  const [trNotes, setTrNotes] = useState('');

  const lowStockProducts = useMemo(
    () => state.products.filter((p) => p.active && p.stockQty <= p.minStockQty),
    [state.products]
  );

  const filteredProducts = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return state.products;
    return state.products.filter(
      (p) =>
        p.nameAr.toLowerCase().includes(q) ||
        p.nameEn.toLowerCase().includes(q) ||
        p.sku.toLowerCase().includes(q) ||
        p.barcode.includes(q)
    );
  }, [state.products, search]);

  const rawMaterialMap = useMemo(
    () => new Map(state.rawMaterials.map((m) => [m.id, m])),
    [state.rawMaterials]
  );

  const recipeProducts = useMemo(
    () =>
      state.products
        .filter((p) => p.recipe && p.recipe.length > 0)
        .map((p) => {
          const bomCost = computeRecipeCostMinor(p.recipe, state.rawMaterials);
          const margin =
            p.priceMinor > 0 ? Math.round(((p.priceMinor - bomCost) / p.priceMinor) * 100) : 0;
          return { product: p, bomCost, margin };
        }),
    [state.products, state.rawMaterials]
  );

  const inTransitTransferCount = useMemo(
    () => state.branchTransfers.filter((t) => t.status === 'IN_TRANSIT').length,
    [state.branchTransfers]
  );

  const openNewProduct = () => {
    setEditId(undefined);
    setPSku(`SKU-${String(state.products.length + 1).padStart(3, '0')}`);
    setPNameAr('');
    setPNameEn('');
    setPCat('القهوة والمشروبات');
    setPPrice('');
    setPCost('');
    setPStock('25');
    setPMinStock('8');
    setPRoute('BAR');
    setShowProdModal(true);
  };

  const openEditProduct = (p: Product) => {
    setEditId(p.id);
    setPSku(p.sku);
    setPNameAr(p.nameAr);
    setPNameEn(p.nameEn);
    setPCat(p.category);
    setPPrice((p.priceMinor / 100).toFixed(2));
    setPCost((p.costMinor / 100).toFixed(2));
    setPStock(String(p.stockQty));
    setPMinStock(String(p.minStockQty));
    setPRoute(p.printerRoute);
    setShowProdModal(true);
  };

  const handleSaveProduct = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busyKey) return;
    const sku = pSku.trim();
    const nameAr = pNameAr.trim();
    const nameEn = pNameEn.trim() || nameAr;
    const category = pCat.trim() || (isAr ? 'عام' : 'General');
    const price = Number(pPrice);
    const cost = pCost.trim() === '' ? 0 : Number(pCost);
    const stock = pStock.trim() === '' ? 0 : Number(pStock);
    const minStock = pMinStock.trim() === '' ? 0 : Number(pMinStock);

    if (!sku || !nameAr) {
      onNotify(isAr ? 'اسم المنتج ورمز SKU مطلوبان' : 'Product name and SKU are required', 'error');
      return;
    }
    if (!Number.isFinite(price) || price < 0 || !Number.isFinite(cost) || cost < 0) {
      onNotify(isAr ? 'أدخل سعراً وتكلفة صالحة (0 أو أكبر)' : 'Enter valid price and cost (0 or higher)', 'error');
      return;
    }
    if (!Number.isInteger(stock) || stock < 0 || !Number.isInteger(minStock) || minStock < 0) {
      onNotify(isAr ? 'أدخل مخزوناً وحد تنبيه صحيحين (0 أو أكبر)' : 'Enter whole numbers for stock and min stock (0 or higher)', 'error');
      return;
    }

    setBusyKey('save-product');
    try {
      const res = await apiPost<{ state: ErpState }>('/api/products', {
        id: editId,
        sku,
        nameAr,
        nameEn,
        category,
        priceMinor: Math.round(price * 100),
        costMinor: Math.round(cost * 100),
        stockQty: stock,
        minStockQty: minStock,
        printerRoute: pRoute,
      });
      setShowProdModal(false);
      onStateRefresh(res.state);
      onNotify(isAr ? 'تم حفظ المنتج وتحديث الكتالوج فوراً' : 'Product saved to catalog', 'ok');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : isAr ? 'تعذر حفظ المنتج. حاول مرة أخرى.' : 'Could not save product. Try again.', 'error');
    } finally {
      setBusyKey(null);
    }
  };

  const handleReceivePo = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busyKey) return;
    const qty = Number(poQty);
    const unitCost = Number(poUnitCost);
    if (!poSupplierId || !poProductId) {
      onNotify(isAr ? 'اختر المورد والصنف أولاً' : 'Select a supplier and product first', 'error');
      return;
    }
    if (!Number.isInteger(qty) || qty < 1 || !Number.isFinite(unitCost) || unitCost < 0) {
      onNotify(isAr ? 'أدخل كمية (1 أو أكثر) وتكلفة صالحة (0 أو أكبر)' : 'Enter a quantity of 1+ and unit cost of 0+', 'error');
      return;
    }

    setBusyKey('po');
    try {
      const res = await apiPost<{ purchaseOrder: { reference: string }; state: ErpState }>(
        '/api/purchases',
        {
          supplierId: poSupplierId,
          notes: poNotes.trim(),
          items: [
            {
              productId: poProductId,
              qty,
              unitCostMinor: Math.round(unitCost * 100),
            },
          ],
        }
      );
      setPoNotes('');
      onStateRefresh(res.state);
      onNotify(
        isAr
          ? `تم استلام أمر الشراء ${res.purchaseOrder.reference} وتحديث التكلفة والمخزون والقيود تلقائياً`
          : `PO ${res.purchaseOrder.reference} received & WAC + GL updated`,
        'ok'
      );
    } catch (err) {
      onNotify(err instanceof Error ? err.message : isAr ? 'تعذر استلام أمر الشراء. حاول مرة أخرى.' : 'Could not receive purchase order. Try again.', 'error');
    } finally {
      setBusyKey(null);
    }
  };

  const handleAddSupplier = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busyKey || !supName.trim()) return;
    setBusyKey('add-supplier');
    try {
      const res = await apiPost<{ supplier: { id: string }; state: ErpState }>('/api/suppliers', {
        name: supName.trim(),
        phone: supPhone.trim(),
        vatNumber: supVat.trim(),
      });
      setSupName('');
      setSupPhone('');
      setSupVat('');
      setShowAddSupplier(false);
      setPoSupplierId(res.supplier.id);
      onStateRefresh(res.state);
      onNotify(isAr ? 'تمت إضافة المورد بنجاح' : 'Supplier added successfully', 'ok');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : isAr ? 'تعذر إضافة المورد. حاول مرة أخرى.' : 'Could not add supplier. Try again.', 'error');
    } finally {
      setBusyKey(null);
    }
  };

  const handleToggleProductActive = async (productId: string) => {
    if (busyKey) return;
    setBusyKey(`toggle-${productId}`);
    try {
      const res = await apiPost<{ product: Product; state: ErpState }>(`/api/products/${productId}/toggle`, {
        userId: activeUserId,
      });
      onStateRefresh(res.state);
      onNotify(
        res.product.active
          ? (isAr ? `تم تفعيل المنتج "${res.product.nameAr}"` : `Reactivated "${res.product.nameEn}"`)
          : (isAr ? `تمت أرشفة المنتج "${res.product.nameAr}"` : `Archived "${res.product.nameEn}"`),
        'ok'
      );
    } catch (err) {
      onNotify(err instanceof Error ? err.message : isAr ? 'تعذر تحديث حالة المنتج. حاول مرة أخرى.' : 'Could not update product status. Try again.', 'error');
    } finally {
      setBusyKey(null);
    }
  };

  const handlePaySupplier = async (supplierId: string, balanceMinor: number) => {
    if (busyKey || balanceMinor <= 0) return;
    setBusyKey(`pay-${supplierId}`);
    try {
      const res = await apiPost<{ state: ErpState }>(`/api/suppliers/${supplierId}/pay`, {
        amountMinor: balanceMinor,
      });
      onStateRefresh(res.state);
      onNotify(
        isAr ? 'تم سداد مستحقات المورد وترحيل القيد المحاسبي' : 'Supplier balance settled & posted to GL',
        'ok'
      );
    } catch (err) {
      onNotify(err instanceof Error ? err.message : isAr ? 'تعذر سداد مستحقات المورد. حاول مرة أخرى.' : 'Could not settle supplier balance. Try again.', 'error');
    } finally {
      setBusyKey(null);
    }
  };

  const handleAdjustStock = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busyKey) return;
    const delta = Number(adjDelta);
    if (!adjProductId) {
      onNotify(isAr ? 'اختر الصنف أولاً' : 'Select a product first', 'error');
      return;
    }
    if (!Number.isInteger(delta) || delta === 0) {
      onNotify(isAr ? 'أدخل كمية تسوية صحيحة غير صفرية' : 'Enter a non-zero integer adjustment', 'error');
      return;
    }

    setBusyKey('adjust');
    try {
      const res = await apiPost<{ state: ErpState }>('/api/inventory/adjust', {
        productId: adjProductId,
        deltaQty: delta,
        reason: adjReason.trim() || (isAr ? 'تسوية جرد مخزني' : 'Stocktake adjustment'),
      });
      setAdjReason('');
      onStateRefresh(res.state);
      onNotify(isAr ? 'تمت تسوية المخزون وتوثيقها في سجل الحركة' : 'Stock adjusted & logged', 'ok');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : isAr ? 'تعذر تسوية المخزون. حاول مرة أخرى.' : 'Could not adjust stock. Try again.', 'error');
    } finally {
      setBusyKey(null);
    }
  };

  const handleAutoReorderLowStock = async () => {
    if (busyKey || lowStockProducts.length === 0) return;
    const supplierId = state.suppliers[0]?.id ?? poSupplierId;
    if (!supplierId) {
      onNotify(isAr ? 'لا يوجد مورد متاح. أضف مورداً أولاً لإصدار أمر الشراء.' : 'No supplier available. Add a supplier first to create a purchase order.', 'error');
      return;
    }

    setBusyKey('auto-po');
    try {
      const items = lowStockProducts.map((p) => ({
        productId: p.id,
        qty: Math.max(10, p.minStockQty * 2 - p.stockQty),
        unitCostMinor: p.costMinor,
      }));
      const res = await apiPost<{ purchaseOrder: { reference: string }; state: ErpState }>(
        '/api/purchases',
        {
          supplierId,
          notes: isAr ? 'أمر شراء ذكي آلي لتعويض النواقص' : 'Auto smart low-stock replenishment PO',
          items,
        }
      );
      onStateRefresh(res.state);
      onNotify(
        isAr
          ? `تم توريد جميع النواقص (${items.length} أصناف) بأمر الشراء ${res.purchaseOrder.reference}`
          : `Replenished ${items.length} low-stock items via ${res.purchaseOrder.reference}`,
        'ok'
      );
    } catch (err) {
      onNotify(err instanceof Error ? err.message : isAr ? 'تعذر إنشاء أمر التوريد الآلي. حاول مرة أخرى.' : 'Could not create reorder purchase order. Try again.', 'error');
    } finally {
      setBusyKey(null);
    }
  };

  const handleRecordWaste = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busyKey) return;
    const qty = Number(wasteQty);
    if (!wasteProductId) {
      onNotify(isAr ? 'اختر الصنف أولاً' : 'Select a product first', 'error');
      return;
    }
    if (!Number.isInteger(qty) || qty < 1) {
      onNotify(isAr ? 'أدخل كمية هالك صحيحة (1 أو أكثر)' : 'Enter a waste quantity of 1 or more', 'error');
      return;
    }

    setBusyKey('waste');
    try {
      const res = await apiPost<{ state: ErpState }>('/api/waste', {
        productId: wasteProductId,
        qty,
        reason: wasteReason.trim() || (isAr ? 'تالف / انتهاء صلاحية' : 'Spoilage / Expired'),
        userId: activeUserId,
      });
      setWasteReason('');
      onStateRefresh(res.state);
      onNotify(isAr ? 'تم تسجيل الهالك وترحيل قيد التكلفة تلقائياً' : 'Waste logged & GL posted', 'ok');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : isAr ? 'تعذر تسجيل الهالك. حاول مرة أخرى.' : 'Could not record waste. Try again.', 'error');
    } finally {
      setBusyKey(null);
    }
  };

  const handleRestockRaw = async (rawMaterialId: string) => {
    if (busyKey) return;
    setBusyKey(`restock-${rawMaterialId}`);
    try {
      const res = await apiPost<{ state: ErpState }>('/api/raw-materials/restock', {
        rawMaterialId,
        qty: 10,
        userId: activeUserId,
      });
      onStateRefresh(res.state);
      onNotify(isAr ? 'تم توريد +10 وحدات للمادة الخام بنجاح' : 'Restocked +10 raw material units', 'ok');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : isAr ? 'تعذر توريد المادة الخام. حاول مرة أخرى.' : 'Could not restock raw material. Try again.', 'error');
    } finally {
      setBusyKey(null);
    }
  };

  const handleCreateTransfer = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busyKey) return;
    const qty = Number(trQty);
    if (!trFrom || !trTo || !trProductId) {
      onNotify(isAr ? 'اختر الفروع والمنتج أولاً' : 'Select branches and product first', 'error');
      return;
    }
    if (trFrom === trTo) {
      onNotify(isAr ? 'لا يمكن التحويل إلى نفس الفرع. اختر فرعاً مستقبلاً مختلفاً.' : 'Source and destination branches must differ. Select a different destination branch.', 'error');
      return;
    }
    if (!Number.isInteger(qty) || qty < 1) {
      onNotify(isAr ? 'أدخل كمية تحويل صحيحة (1 أو أكثر)' : 'Enter a transfer quantity of 1 or more', 'error');
      return;
    }

    setBusyKey('transfer');
    try {
      const res = await apiPost<{ transfer: { reference: string }; state: ErpState }>(
        '/api/transfers',
        {
          fromBranchId: trFrom,
          toBranchId: trTo,
          productId: trProductId,
          qty,
          notes: trNotes.trim(),
          userId: activeUserId,
        }
      );
      setTrNotes('');
      onStateRefresh(res.state);
      onNotify(
        isAr
          ? `تم إصدار التحويل المخزني ${res.transfer.reference} بنجاح`
          : `Branch transfer ${res.transfer.reference} dispatched`,
        'ok'
      );
    } catch (err) {
      onNotify(err instanceof Error ? err.message : isAr ? 'تعذر إنشاء التحويل. حاول مرة أخرى.' : 'Could not create transfer. Try again.', 'error');
    } finally {
      setBusyKey(null);
    }
  };

  const handleReceiveTransfer = async (transferId: string) => {
    if (busyKey) return;
    setBusyKey(`recv-${transferId}`);
    try {
      const res = await apiPost<{ transfer: { reference: string }; state: ErpState }>(
        `/api/transfers/${transferId}/receive`,
        { userId: activeUserId }
      );
      onStateRefresh(res.state);
      onNotify(
        isAr
          ? `تم استلام التحويل ${res.transfer.reference} وإضافة الكمية لرصيد الفرع`
          : `Transfer ${res.transfer.reference} received into branch stock`,
        'ok'
      );
    } catch (err) {
      onNotify(err instanceof Error ? err.message : isAr ? 'تعذر استلام التحويل. حاول مرة أخرى.' : 'Could not receive transfer. Try again.', 'error');
    } finally {
      setBusyKey(null);
    }
  };

  const handleExportInventoryCsv = () => {
    if (state.products.length === 0) {
      onNotify(isAr ? 'لا توجد منتجات لتصديرها. أضف منتجاً أولاً.' : 'No products to export. Add a product first.', 'error');
      return;
    }
    downloadCsv(
      `razd-inventory-${new Date().toISOString().slice(0, 10)}.csv`,
      ['SKU', 'الباركود', 'اسم الصنف', 'التصنيف', 'التكلفة', 'سعر البيع', 'الرصيد الحالي', 'قيمة المخزون'],
      state.products.map((p) => [
        p.sku,
        p.barcode,
        p.nameAr,
        p.category,
        (p.costMinor / 100).toFixed(2),
        (p.priceMinor / 100).toFixed(2),
        p.stockQty,
        ((p.stockQty * p.costMinor) / 100).toFixed(2),
      ])
    );
    onNotify(isAr ? 'تم تصدير جرد المخزون بصيغة Excel CSV' : 'Inventory exported to CSV', 'ok');
  };

  return (
    <div className="flex h-full flex-col overflow-hidden bg-background">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border bg-card px-5 py-3 lg:px-6">
        <div className="flex min-w-0 max-w-full flex-wrap items-center gap-3">
          <h1 className="shrink-0 text-base font-bold text-foreground sm:text-lg">
            {isAr ? 'المخزون والمشتريات' : 'Inventory & Purchasing'}
          </h1>
          <div className="no-scrollbar flex max-w-full items-center gap-1 overflow-x-auto rounded-xl border border-border bg-muted p-1">
            {(
              [
                { id: 'catalog', label: isAr ? `المنتجات (${state.products.length})` : `Products (${state.products.length})` },
                { id: 'purchasing', label: isAr ? 'المشتريات والموردون' : 'Purchasing' },
                { id: 'recipes', label: isAr ? 'الوصفات والهالك (BOM)' : 'Recipes & Waste' },
                { id: 'transfers', label: isAr ? `تحويلات الفروع (${inTransitTransferCount})` : 'Branch Transfers' },
                { id: 'ledger', label: isAr ? 'حركة المخزون' : 'Stock Ledger' },
              ] as const
            ).map((t) => (
              <button
                key={t.id}
                type="button"
                onClick={() => setSubTab(t.id)}
                className={`shrink-0 whitespace-nowrap rounded-lg px-3 py-1.5 text-xs font-bold transition-colors ${
                  subTab === t.id
                    ? 'bg-primary text-primary-foreground shadow-2xs'
                    : 'text-muted-foreground hover:text-foreground'
                }`}
              >
                {t.label}
              </button>
            ))}
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-2">
          <input
            ref={csvInputRef}
            type="file"
            accept=".csv,text/csv"
            className="hidden"
            onChange={async (e) => {
              const file = e.target.files?.[0];
              e.target.value = '';
              if (!file) return;
              try {
                const text = await file.text();
                const grid = parseCsv(text);
                if (grid.length === 0) {
                  onNotify(isAr ? 'ملف CSV فارغ. اختر ملفاً يحتوي على صف واحد على الأقل.' : 'CSV file is empty. Upload a file with at least one row.', 'error');
                  return;
                }
                const first = grid[0].map((c) => c.toLowerCase());
                const hasHeader = first.some((c) => c.includes('sku') || c.includes('الرمز') || c.includes('name'));
                const dataRows = hasHeader ? grid.slice(1) : grid;
                const rows = dataRows
                  .filter((r) => r.length >= 3)
                  .map((r) => ({
                    sku: r[0],
                    barcode: r[1] || r[0],
                    nameAr: r[2],
                    nameEn: r[3] || r[2],
                    category: r[4] || 'عام',
                    priceMinor: Math.round((Number.parseFloat(r[5]) || 0) * 100),
                    costMinor: Math.round((Number.parseFloat(r[6]) || 0) * 100),
                    stockQty: Number.parseInt(r[7] || '0', 10) || 0,
                    minStockQty: Number.parseInt(r[8] || '5', 10) || 5,
                  }));
                const res = await apiPost<{ added: number; skipped: number; state: ErpState }>('/api/products/import', {
                  rows,
                });
                onStateRefresh(res.state);
                onNotify(
                  isAr
                    ? `تم استيراد ${res.added} منتج (تم تخطي ${res.skipped})`
                    : `Imported ${res.added} products (${res.skipped} skipped)`,
                  res.added > 0 ? 'ok' : 'error'
                );
              } catch (err) {
                onNotify(
                  err instanceof Error ? err.message : isAr ? 'تعذر استيراد ملف CSV. تحقق من التنسيق وحاول مرة أخرى.' : 'Could not import CSV. Check the file format and try again.',
                  'error'
                );
              }
            }}
          />
          <button
            type="button"
            onClick={() => csvInputRef.current?.click()}
            title={isAr ? 'الأعمدة: sku, barcode, nameAr, nameEn, category, price, cost, stock, minStock' : 'Columns: sku, barcode, nameAr, nameEn, category, price, cost, stock, minStock'}
            className="inline-flex h-9 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-xl border border-border bg-card px-3 text-xs font-semibold text-foreground transition-colors hover:bg-muted"
          >
            <Upload strokeWidth={2.1} className="h-3.5 w-3.5" />
            {isAr ? 'استيراد CSV' : 'Import CSV'}
          </button>
          <button
            type="button"
            onClick={handleExportInventoryCsv}
            className="inline-flex h-9 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-xl border border-border bg-card px-3 text-xs font-semibold text-foreground transition-colors hover:bg-muted"
          >
            <Download strokeWidth={2.1} className="h-3.5 w-3.5" />
            {isAr ? 'تصدير CSV' : 'Export CSV'}
          </button>
          <button
            type="button"
            onClick={openNewProduct}
            className="inline-flex h-9 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-xl bg-primary px-3.5 text-xs font-bold text-primary-foreground shadow-2xs transition-colors hover:bg-[#9ee22d] active:scale-[0.98]"
          >
            <Plus strokeWidth={2.4} className="h-3.5 w-3.5" />
            {isAr ? 'إضافة منتج جديد' : 'New Product'}
          </button>
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto p-4 lg:p-6">
        <div className="w-full space-y-6">
          {subTab === 'catalog' && (
            <>
              <div className="relative max-w-sm">
                <Search strokeWidth={2.1} className="pointer-events-none absolute top-1/2 start-3 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
                <input
                  type="search"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder={isAr ? 'ابحث باسم المنتج أو SKU أو الباركود...' : 'Search product, SKU, barcode...'}
                  className="h-10 w-full rounded-xl border border-input bg-card ps-9 pe-3 text-sm text-foreground placeholder:text-muted-foreground"
                />
              </div>

              <div className="overflow-hidden rounded-[var(--radius)] border border-border bg-card shadow-surface">
                <div className="overflow-x-auto">
                  <table className="w-full min-w-[720px] text-sm">
                    <thead>
                      <tr className="border-b border-border bg-muted/45 text-xs text-muted-foreground">
                        <th className="whitespace-nowrap px-4 py-3 text-start font-semibold">{isAr ? 'المنتج' : 'Product'}</th>
                        <th className="whitespace-nowrap px-4 py-3 text-start font-semibold">{isAr ? 'التصنيف / التوجيه' : 'Category / Route'}</th>
                        <th className="whitespace-nowrap px-4 py-3 text-end font-semibold">{isAr ? 'التكلفة (WAC)' : 'Cost (WAC)'}</th>
                        <th className="whitespace-nowrap px-4 py-3 text-end font-semibold">{isAr ? 'سعر البيع' : 'Price'}</th>
                        <th className="whitespace-nowrap px-4 py-3 text-end font-semibold">{isAr ? 'الهامش' : 'Margin'}</th>
                        <th className="whitespace-nowrap px-4 py-3 text-end font-semibold">{isAr ? 'المخزون' : 'Stock'}</th>
                        <th className="whitespace-nowrap px-4 py-3 text-end font-semibold">{isAr ? 'إجراءات' : 'Actions'}</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-border">
                      {filteredProducts.length === 0 && (
                        <tr>
                          <td colSpan={7} className="px-4 py-10 text-center text-xs text-muted-foreground">
                            {search.trim()
                              ? isAr
                                ? 'لا توجد منتجات مطابقة لبحثك'
                                : 'No products match your search'
                              : isAr
                                ? 'لا توجد منتجات في الكتالوج حالياً'
                                : 'No products in catalog yet'}
                            {search.trim() && (
                              <button
                                type="button"
                                onClick={() => setSearch('')}
                                className="ms-2 font-bold text-primary underline"
                              >
                                {isAr ? 'مسح البحث' : 'Clear search'}
                              </button>
                            )}
                          </td>
                        </tr>
                      )}
                      {filteredProducts.map((p) => {
                        const imgUrl = getProductImageUrl(p.imageKey);
                        const margin =
                          p.priceMinor > 0
                            ? Math.round(((p.priceMinor - p.costMinor) / p.priceMinor) * 100)
                            : 0;
                        const isLow = p.stockQty <= p.minStockQty;
                        return (
                          <tr key={p.id} className="transition-colors hover:bg-accent/40">
                            <td className="px-4 py-3">
                              <div className="flex items-center gap-3">
                                <div className="h-10 w-10 shrink-0 overflow-hidden rounded-xl border border-border bg-muted">
                                  {imgUrl && !failedImgs[p.id] ? (
                                    <img
                                      src={imgUrl}
                                      alt={p.nameAr}
                                      referrerPolicy="no-referrer"
                                      onError={() => setFailedImgs((prev) => ({ ...prev, [p.id]: true }))}
                                      className="h-full w-full object-cover"
                                    />
                                  ) : (
                                    <div className="flex h-full w-full items-center justify-center text-xs font-bold text-muted-foreground">
                                      {p.nameAr.slice(0, 2)}
                                    </div>
                                  )}
                                </div>
                                <div>
                                  <div className="font-semibold text-foreground">
                                    {isAr ? p.nameAr : p.nameEn}
                                  </div>
                                  <div className="font-mono-num text-[11px] text-muted-foreground">
                                    {p.sku} · {p.barcode}
                                  </div>
                                </div>
                              </div>
                            </td>
                            <td className="px-4 py-3 text-xs text-muted-foreground">
                              <div className="font-medium text-foreground/85">{p.category}</div>
                              <div className="text-[11px] opacity-80">{p.printerRoute}</div>
                            </td>
                            <td className="px-4 py-3 text-end font-mono-num text-xs text-muted-foreground">
                              {formatMoney(p.costMinor, state.config.currency, lang)}
                            </td>
                            <td className="px-4 py-3 text-end font-mono-num font-bold text-foreground">
                              {formatMoney(p.priceMinor, state.config.currency, lang)}
                            </td>
                            <td className="px-4 py-3 text-end font-mono-num text-xs font-bold text-accent-foreground">
                              {margin}%
                            </td>
                            <td className="px-4 py-3 text-end">
                              <span
                                className={`font-mono-num font-bold ${
                                  p.stockQty <= 0
                                    ? 'text-destructive dark:text-rose-400'
                                    : isLow
                                      ? 'text-amber-600 dark:text-amber-400'
                                      : 'text-foreground'
                                }`}
                              >
                                {p.stockQty}
                              </span>
                              {isLow && (
                                <span className="ms-1.5 text-[11px] font-semibold text-amber-600 dark:text-amber-400">
                                  {isAr ? '(منخفض)' : '(Low)'}
                                </span>
                              )}
                            </td>
                            <td className="px-4 py-3 text-end">
                              <div className="inline-flex items-center gap-1.5">
                                <button
                                  type="button"
                                  onClick={() => openEditProduct(p)}
                                  className="inline-flex items-center gap-1 rounded-lg border border-border px-2.5 py-1 text-xs font-semibold text-foreground hover:bg-muted"
                                >
                                  <Edit3 strokeWidth={2.1} className="h-3.5 w-3.5" />
                                  {isAr ? 'تعديل' : 'Edit'}
                                </button>
                                  <button
                                    type="button"
                                    disabled={busyKey !== null}
                                    onClick={() => handleToggleProductActive(p.id)}
                                    className={`rounded-lg border px-2 py-1 text-xs font-semibold transition-colors disabled:opacity-50 ${
                                      p.active
                                        ? 'border-border text-muted-foreground hover:border-destructive/40 hover:text-destructive'
                                        : 'border-primary/50 bg-accent text-accent-foreground hover:bg-accent/80'
                                    }`}
                                  >
                                    {p.active ? (isAr ? 'أرشفة' : 'Archive') : (isAr ? 'تفعيل' : 'Restore')}
                                  </button>
                                <button
                                  type="button"
                                  onClick={() => setBarcodeProduct(p)}
                                  className="inline-flex items-center gap-1 rounded-lg border border-border px-2.5 py-1 text-xs font-semibold text-foreground hover:bg-muted"
                                >
                                  <Barcode strokeWidth={2.1} className="h-3.5 w-3.5" />
                                  {isAr ? 'ملصق' : 'Label'}
                                </button>
                              </div>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>
            </>
          )}

          {subTab === 'purchasing' && (
            <div className="space-y-5">
              {lowStockProducts.length > 0 && (
                <div className="flex flex-wrap items-center justify-between gap-3 rounded-[var(--radius)] border border-amber-500/35 bg-amber-500/10 px-5 py-3.5">
                  <div>
                    <div className="text-sm font-bold text-amber-900 dark:text-amber-300">
                      {isAr
                        ? `تنبيه إعادة الطلب: ${lowStockProducts.length} أصناف وصلت للحد الأدنى`
                        : `Reorder Alert: ${lowStockProducts.length} items below min threshold`}
                    </div>
                    <div className="mt-0.5 text-xs text-amber-800/80 dark:text-amber-400/80">
                      {lowStockProducts.map((p) => `${p.nameAr} (${p.stockQty})`).join(' · ')}
                    </div>
                  </div>
                  <button
                    type="button"
                    disabled={busyKey !== null}
                    onClick={handleAutoReorderLowStock}
                    className="inline-flex h-9 items-center gap-1.5 rounded-xl bg-primary px-3.5 text-xs font-bold text-primary-foreground shadow-2xs transition-colors hover:bg-[#9ee22d] disabled:opacity-50"
                  >
                    <Zap strokeWidth={2.2} className="h-3.5 w-3.5" />
                    {isAr ? 'توريد جميع النواقص تلقائياً' : 'Auto-Replenish All'}
                  </button>
                </div>
              )}
              <div className="grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)]">
                <form
                  onSubmit={handleReceivePo}
                  className="rounded-[var(--radius)] border border-border bg-card p-5 shadow-surface"
                >
                  <div className="flex items-center gap-2 border-b border-border pb-3">
                    <Truck strokeWidth={2.1} className="h-4 w-4 text-accent-foreground" />
                    <h2 className="text-sm font-bold text-foreground">
                      {isAr ? 'استلام أمر شراء جديد (تحديث WAC + القيد)' : 'Receive Purchase Order'}
                    </h2>
                  </div>
                  <div className="mt-4 space-y-3.5">
                    <div>
                      <label className="mb-1 block text-xs font-semibold text-muted-foreground">
                        {isAr ? 'المورد' : 'Supplier'}
                      </label>
                      <select
                        value={poSupplierId}
                        onChange={(e) => setPoSupplierId(e.target.value)}
                        className="h-10 w-full rounded-xl border border-input bg-card px-3 text-sm text-foreground"
                      >
                        {state.suppliers.map((s) => (
                          <option key={s.id} value={s.id}>
                            {s.name}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div>
                      <label className="mb-1 block text-xs font-semibold text-muted-foreground">
                        {isAr ? 'الصنف المستلم' : 'Product'}
                      </label>
                      <select
                        value={poProductId}
                        onChange={(e) => {
                          setPoProductId(e.target.value);
                          const prod = state.products.find((p) => p.id === e.target.value);
                          if (prod) setPoUnitCost((prod.costMinor / 100).toFixed(2));
                        }}
                        className="h-10 w-full rounded-xl border border-input bg-card px-3 text-sm text-foreground"
                      >
                        {state.products.map((p) => (
                          <option key={p.id} value={p.id}>
                            {p.nameAr} ({isAr ? 'متاح' : 'Stock'}: {p.stockQty})
                          </option>
                        ))}
                      </select>
                    </div>
                    <div className="grid grid-cols-2 gap-3">
                      <div>
                        <label className="mb-1 block text-xs font-semibold text-muted-foreground">
                          {isAr ? 'الكمية المستلمة' : 'Quantity'}
                        </label>
                        <input
                          type="number"
                          min="1"
                          required
                          value={poQty}
                          onChange={(e) => setPoQty(e.target.value)}
                          className="h-10 w-full rounded-xl border border-input bg-card px-3 font-mono-num text-sm text-foreground"
                        />
                      </div>
                      <div>
                        <label className="mb-1 block text-xs font-semibold text-muted-foreground">
                          {isAr ? `تكلفة الوحدة (${state.config.currency})` : `Unit Cost (${state.config.currency})`}
                        </label>
                        <input
                          type="number"
                          step="0.01"
                          min="0"
                          required
                          value={poUnitCost}
                          onChange={(e) => setPoUnitCost(e.target.value)}
                          className="h-10 w-full rounded-xl border border-input bg-card px-3 font-mono-num text-sm text-foreground"
                        />
                      </div>
                    </div>
                    <div>
                      <label className="mb-1 block text-xs font-semibold text-muted-foreground">
                        {isAr ? 'ملاحظات التوريد' : 'Reference / Notes'}
                      </label>
                      <input
                        value={poNotes}
                        onChange={(e) => setPoNotes(e.target.value)}
                        placeholder={isAr ? 'فاتورة المورد رقم ...' : 'Supplier invoice ref...'}
                        className="h-10 w-full rounded-xl border border-input bg-card px-3 text-sm text-foreground"
                      />
                    </div>
                    <button
                      type="submit"
                      disabled={busyKey !== null}
                      className="h-10 w-full rounded-xl bg-primary text-xs font-bold text-primary-foreground shadow-2xs transition-colors hover:bg-[#9ee22d] disabled:opacity-50"
                    >
                      {isAr ? 'استلام البضاعة وترحيل القيد المحاسبي' : 'Receive Goods & Post Ledger'}
                    </button>
                  </div>
                </form>

                <div className="space-y-4">
                  <div className="overflow-hidden rounded-[var(--radius)] border border-border bg-card shadow-surface">
                    <div className="flex items-center justify-between gap-2 border-b border-border px-5 py-3.5">
                      <h2 className="text-sm font-bold text-foreground">
                        {isAr ? 'الموردون والذمم الدائنة (AP)' : 'Suppliers & Accounts Payable'}
                      </h2>
                      <button
                        type="button"
                        onClick={() => setShowAddSupplier((v) => !v)}
                        className="inline-flex h-8 items-center gap-1 rounded-xl border border-border bg-card px-2.5 text-xs font-semibold text-foreground transition-colors hover:bg-muted"
                      >
                        <Plus strokeWidth={2.2} className="h-3.5 w-3.5" />
                        {isAr ? 'إضافة مورد' : 'Add Supplier'}
                      </button>
                    </div>
                    {showAddSupplier && (
                      <form onSubmit={handleAddSupplier} className="grid grid-cols-1 gap-2 border-b border-border bg-muted/35 p-4 sm:grid-cols-3">
                        <input
                          required
                          value={supName}
                          onChange={(e) => setSupName(e.target.value)}
                          placeholder={isAr ? 'اسم المورد *' : 'Supplier name *'}
                          className="h-9 rounded-xl border border-input bg-card px-3 text-xs text-foreground"
                        />
                        <input
                          value={supPhone}
                          onChange={(e) => setSupPhone(e.target.value)}
                          placeholder={isAr ? 'رقم الجوال' : 'Phone'}
                          className="h-9 rounded-xl border border-input bg-card px-3 font-mono-num text-xs text-foreground"
                        />
                        <div className="flex gap-1.5">
                          <input
                            value={supVat}
                            onChange={(e) => setSupVat(e.target.value)}
                            placeholder={isAr ? 'الرقم الضريبي' : 'VAT No.'}
                            className="h-9 min-w-0 flex-1 rounded-xl border border-input bg-card px-2.5 font-mono-num text-xs text-foreground"
                          />
                          <button
                            type="submit"
                            disabled={busyKey !== null}
                            className="h-9 shrink-0 rounded-xl bg-primary px-3 text-xs font-bold text-primary-foreground hover:bg-[#9ee22d] disabled:opacity-50"
                          >
                            {isAr ? 'حفظ' : 'Save'}
                          </button>
                        </div>
                      </form>
                    )}
                    <div className="divide-y divide-border">
                      {state.suppliers.length === 0 && (
                        <div className="px-5 py-8 text-center text-xs text-muted-foreground">
                          {isAr ? 'لا يوجد موردون مسجلون حالياً' : 'No suppliers registered yet'}
                        </div>
                      )}
                      {state.suppliers.map((s) => (
                        <div key={s.id} className="flex items-center justify-between gap-3 px-5 py-3.5">
                          <div>
                            <div className="text-sm font-semibold text-foreground">
                              {s.name}
                            </div>
                            <div className="font-mono-num text-xs text-muted-foreground">
                              {s.phone} · VAT {s.vatNumber}
                            </div>
                          </div>
                          <div className="flex items-center gap-3">
                            <div className="text-end">
                              <div className="text-[11px] text-muted-foreground">
                                {isAr ? 'المستحق للمورد' : 'Payable'}
                              </div>
                              <div className="font-mono-num text-sm font-bold text-foreground">
                                {formatMoney(s.balanceMinor, state.config.currency, lang)}
                              </div>
                            </div>
                            {s.balanceMinor > 0 && (
                              <button
                                type="button"
                                disabled={busyKey !== null}
                                onClick={() => handlePaySupplier(s.id, s.balanceMinor)}
                                className="rounded-xl border border-border px-3 py-1.5 text-xs font-semibold text-foreground hover:bg-muted disabled:opacity-50"
                              >
                                {isAr ? 'سداد كامل' : 'Settle'}
                              </button>
                            )}
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>

                  {state.purchaseOrders.length > 0 && (
                    <div className="overflow-hidden rounded-[var(--radius)] border border-border bg-card shadow-surface">
                      <div className="border-b border-border px-5 py-3">
                        <h3 className="text-xs font-bold text-foreground/85">
                          {isAr ? 'أوامر الشراء المستلمة مؤخراً' : 'Recent Purchase Orders'}
                        </h3>
                      </div>
                      <div className="divide-y divide-border">
                        {state.purchaseOrders.slice(0, 5).map((po) => (
                          <div key={po.id} className="flex items-center justify-between px-5 py-3 text-xs">
                            <div>
                              <span className="font-mono-num font-bold text-foreground">
                                {po.reference}
                              </span>
                              <span className="mx-2 text-muted-foreground">·</span>
                              <span className="text-muted-foreground">{po.supplierName}</span>
                            </div>
                            <span className="font-mono-num font-bold text-foreground">
                              {formatMoney(po.totalMinor, state.config.currency, lang)}
                            </span>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              </div>
            </div>
          )}

          {subTab === 'recipes' && (
            <div className="space-y-6">
              <div className="overflow-hidden rounded-[var(--radius)] border border-border bg-card shadow-surface">
                <div className="flex items-center justify-between border-b border-border px-5 py-3.5">
                  <div className="flex items-center gap-2">
                    <FlaskConical strokeWidth={2.1} className="h-4 w-4 text-accent-foreground" />
                    <h2 className="text-sm font-bold text-foreground">
                      {isAr ? 'مخزون المواد الخام والمكونات (يُخصم تلقائياً مع كل بيع)' : 'Raw Materials Stock (Auto-Deducted on POS Sale)'}
                    </h2>
                  </div>
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full min-w-[540px] text-sm">
                    <thead>
                      <tr className="border-b border-border bg-muted/45 text-xs text-muted-foreground">
                        <th className="px-4 py-3 text-start font-semibold">{isAr ? 'المادة الخام' : 'Ingredient'}</th>
                        <th className="px-4 py-3 text-end font-semibold">{isAr ? 'التكلفة / وحدة' : 'Unit Cost'}</th>
                        <th className="px-4 py-3 text-end font-semibold">{isAr ? 'الرصيد المتاح' : 'On Hand'}</th>
                        <th className="px-4 py-3 text-end font-semibold">{isAr ? 'توريد سريع' : 'Quick Restock'}</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-border">
                      {state.rawMaterials.length === 0 && (
                        <tr>
                          <td colSpan={4} className="px-4 py-8 text-center text-xs text-muted-foreground">
                            {isAr ? 'لا توجد مواد خام مسجلة حالياً' : 'No raw materials registered yet'}
                          </td>
                        </tr>
                      )}
                      {state.rawMaterials.map((rm) => (
                        <tr key={rm.id} className="transition-colors hover:bg-accent/35">
                          <td className="px-4 py-3">
                            <div className="font-semibold text-foreground">{isAr ? rm.nameAr : rm.nameEn}</div>
                            <div className="font-mono-num text-[11px] text-muted-foreground">{rm.sku} · {rm.unit}</div>
                          </td>
                          <td className="px-4 py-3 text-end font-mono-num text-muted-foreground">
                            {formatMoney(rm.unitCostMinor, state.config.currency, lang)}
                          </td>
                          <td className={`px-4 py-3 text-end font-mono-num font-bold ${rm.stockQty <= rm.minStockQty ? 'text-amber-600 dark:text-amber-400' : 'text-foreground'}`}>
                            {rm.stockQty} {rm.unit}
                          </td>
                          <td className="px-4 py-3 text-end">
                            <button
                              type="button"
                              disabled={busyKey !== null}
                              onClick={() => handleRestockRaw(rm.id)}
                              className="rounded-lg border border-primary/40 bg-accent px-2.5 py-1 text-xs font-bold text-accent-foreground transition-colors hover:bg-primary hover:text-primary-foreground disabled:opacity-50"
                            >
                              +10 {rm.unit}
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>

              <div className="grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)]">
                <div className="overflow-hidden rounded-[var(--radius)] border border-border bg-card shadow-surface">
                  <div className="border-b border-border px-5 py-3.5">
                    <h2 className="text-sm font-bold text-foreground">
                      {isAr ? 'تكلفة الوصفات المعيارية (BOM Costing)' : 'Standard Recipe Costing (BOM)'}
                    </h2>
                  </div>
                  <div className="divide-y divide-border">
                    {recipeProducts.length === 0 && (
                      <div className="px-5 py-8 text-center text-xs text-muted-foreground">
                        {isAr ? 'لا توجد وصفات (BOM) مرتبطة بالمنتجات حالياً' : 'No product recipes (BOM) configured yet'}
                      </div>
                    )}
                    {recipeProducts.map(({ product: p, bomCost, margin }) => {
                        return (
                          <div key={p.id} className="flex items-center justify-between gap-3 px-5 py-3">
                            <div>
                              <div className="text-sm font-semibold text-foreground">{isAr ? p.nameAr : p.nameEn}</div>
                              <div className="mt-0.5 text-[11px] text-muted-foreground">
                                {p.recipe!.map((r) => {
                                  const mat = rawMaterialMap.get(r.rawMaterialId);
                                  return mat
                                    ? `${r.qtyPerUnit} ${mat.unit} ${isAr ? mat.nameAr : mat.nameEn}`
                                    : `${r.qtyPerUnit} (${isAr ? 'مكون محذوف' : 'missing'})`;
                                }).join(' · ')}
                              </div>
                            </div>
                            <div className="shrink-0 text-end">
                              <div className="text-xs font-bold text-foreground">
                                {isAr ? 'تكلفة الوصفة: ' : 'BOM: '}
                                <span className="font-mono-num">
                                  {formatMoney(bomCost, state.config.currency, lang)}
                                </span>
                              </div>
                              <div className="text-[11px] font-bold text-accent-foreground">
                                {isAr ? 'هامش ' : ''}
                                <span className="font-mono-num">{margin}%</span>
                                {isAr ? '' : ' margin'}
                              </div>
                            </div>
                          </div>
                        );
                      })}
                  </div>
                </div>

                <div className="space-y-4">
                  <form
                    onSubmit={handleRecordWaste}
                    className="rounded-[var(--radius)] border border-border bg-card p-5 shadow-surface"
                  >
                    <div className="flex items-center gap-2 border-b border-border pb-3">
                      <Trash2 strokeWidth={2.1} className="h-4 w-4 text-destructive dark:text-rose-400" />
                      <h2 className="text-sm font-bold text-foreground">
                        {isAr ? 'تسجيل هالك / تالف (يرحّل قيداً محاسبياً)' : 'Log Spoilage / Waste (Auto-GL)'}
                      </h2>
                    </div>
                    <div className="mt-4 space-y-3">
                      <select
                        value={wasteProductId}
                        onChange={(e) => setWasteProductId(e.target.value)}
                        className="h-10 w-full rounded-xl border border-input bg-card px-3 text-sm text-foreground"
                      >
                        {state.products.map((p) => (
                          <option key={p.id} value={p.id}>
                            {p.nameAr} ({isAr ? 'متاح:' : 'Bal:'} {p.stockQty})
                          </option>
                        ))}
                      </select>
                      <div className="grid grid-cols-3 gap-2">
                        <input
                          type="number"
                          min="1"
                          required
                          value={wasteQty}
                          onChange={(e) => setWasteQty(e.target.value)}
                          placeholder={isAr ? 'الكمية' : 'Qty'}
                          className="h-10 rounded-xl border border-input bg-card px-3 font-mono-num text-sm text-foreground"
                        />
                        <input
                          value={wasteReason}
                          onChange={(e) => setWasteReason(e.target.value)}
                          placeholder={isAr ? 'سبب الهالك (انتهاء صلاحية...)' : 'Reason...'}
                          className="col-span-2 h-10 rounded-xl border border-input bg-card px-3 text-sm text-foreground"
                        />
                      </div>
                      <button
                        type="submit"
                        disabled={busyKey !== null}
                        className="h-10 w-full rounded-xl bg-destructive text-xs font-bold text-destructive-foreground transition-opacity hover:opacity-90 disabled:opacity-50"
                      >
                        {isAr ? 'اعتماد الهالك وخصم المخزون' : 'Record Waste & Post GL'}
                      </button>
                    </div>
                  </form>

                  {state.wasteLogs.length > 0 && (
                    <div className="rounded-[var(--radius)] border border-border bg-card p-4 shadow-surface">
                      <div className="mb-2 text-xs font-bold text-muted-foreground">
                        {isAr ? 'أحدث سجلات الهالك' : 'Recent Waste Logs'}
                      </div>
                      <div className="divide-y divide-border text-xs">
                        {state.wasteLogs.slice(0, 5).map((w) => (
                          <div key={w.id} className="flex justify-between py-2">
                            <div>
                              <span className="font-semibold text-foreground">{w.qty}× {w.productName}</span>
                              <span className="ms-1.5 text-muted-foreground">· {w.reason}</span>
                            </div>
                            <span className="font-mono-num font-bold text-destructive dark:text-rose-400">
                              -{formatMoney(w.totalCostMinor, state.config.currency, lang)}
                            </span>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              </div>
            </div>
          )}

          {subTab === 'transfers' && (
            <div className="grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.4fr)]">
              <form
                onSubmit={handleCreateTransfer}
                className="rounded-[var(--radius)] border border-border bg-card p-5 shadow-surface"
              >
                <div className="flex items-center gap-2 border-b border-border pb-3">
                  <ArrowLeftRight strokeWidth={2.1} className="h-4 w-4 text-accent-foreground" />
                  <h2 className="text-sm font-bold text-foreground">
                    {isAr ? 'إنشاء تحويل مخزني بين الفروع' : 'New Inter-Branch Transfer'}
                  </h2>
                </div>
                <div className="mt-4 space-y-3">
                  <div>
                    <label className="mb-1 block text-xs font-semibold text-muted-foreground">
                      {isAr ? 'من فرع / مستودع' : 'From Branch'}
                    </label>
                    <select
                      value={trFrom}
                      onChange={(e) => setTrFrom(e.target.value)}
                      className="h-10 w-full rounded-xl border border-input bg-card px-3 text-sm text-foreground"
                    >
                      {state.branches.map((b) => (
                        <option key={b.id} value={b.id}>
                          {isAr ? b.nameAr : b.nameEn}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className="mb-1 block text-xs font-semibold text-muted-foreground">
                      {isAr ? 'إلى فرع / مستودع' : 'To Branch'}
                    </label>
                    <select
                      value={trTo}
                      onChange={(e) => setTrTo(e.target.value)}
                      className="h-10 w-full rounded-xl border border-input bg-card px-3 text-sm text-foreground"
                    >
                      {state.branches.map((b) => (
                        <option key={b.id} value={b.id}>
                          {isAr ? b.nameAr : b.nameEn}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="grid grid-cols-3 gap-2">
                    <div className="col-span-2">
                      <label className="mb-1 block text-xs font-semibold text-muted-foreground">
                        {isAr ? 'المنتج' : 'Product'}
                      </label>
                      <select
                        value={trProductId}
                        onChange={(e) => setTrProductId(e.target.value)}
                        className="h-10 w-full rounded-xl border border-input bg-card px-3 text-sm text-foreground"
                      >
                        {state.products.map((p) => (
                          <option key={p.id} value={p.id}>
                            {p.nameAr} ({p.branchStock?.[trFrom] ?? p.stockQty})
                          </option>
                        ))}
                      </select>
                    </div>
                    <div>
                      <label className="mb-1 block text-xs font-semibold text-muted-foreground">
                        {isAr ? 'الكمية' : 'Qty'}
                      </label>
                      <input
                        type="number"
                        min="1"
                        required
                        value={trQty}
                        onChange={(e) => setTrQty(e.target.value)}
                        className="h-10 w-full rounded-xl border border-input bg-card px-3 font-mono-num text-sm text-foreground"
                      />
                    </div>
                  </div>
                  <input
                    value={trNotes}
                    onChange={(e) => setTrNotes(e.target.value)}
                    placeholder={isAr ? 'ملاحظات الشحنة...' : 'Shipment notes...'}
                    className="h-10 w-full rounded-xl border border-input bg-card px-3 text-sm text-foreground"
                  />
                  <button
                    type="submit"
                    disabled={busyKey !== null}
                    className="h-10 w-full rounded-xl bg-primary text-xs font-bold text-primary-foreground shadow-2xs transition-colors hover:bg-[#9ee22d] disabled:opacity-50"
                  >
                    {isAr ? 'إرسال التحويل المخزني' : 'Dispatch Stock Transfer'}
                  </button>
                </div>
              </form>

              <div className="overflow-hidden rounded-[var(--radius)] border border-border bg-card shadow-surface">
                <div className="border-b border-border px-5 py-3.5">
                  <h2 className="text-sm font-bold text-foreground">
                    {isAr ? 'سجل التحويلات بين الفروع' : 'Inter-Branch Transfer Queue'}
                  </h2>
                </div>
                <div className="divide-y divide-border">
                  {state.branchTransfers.length === 0 && (
                    <div className="px-5 py-8 text-center text-xs text-muted-foreground">
                      {isAr ? 'لا توجد تحويلات مخزنية بين الفروع حالياً' : 'No inter-branch transfers yet'}
                    </div>
                  )}
                  {state.branchTransfers.map((tr) => (
                    <div key={tr.id} className="space-y-2.5 px-5 py-4">
                      <div className="flex flex-wrap items-center justify-between gap-3">
                        <div>
                          <div className="flex items-center gap-2">
                            <span className="font-mono-num text-sm font-bold text-foreground">
                              {tr.reference}
                            </span>
                            <span className="text-sm font-semibold text-foreground/85">
                              {tr.qty}× {tr.productName}
                            </span>
                          </div>
                          <div className="mt-0.5 text-xs text-muted-foreground">
                            {tr.fromBranchName} ← {tr.toBranchName} · {tr.notes}
                          </div>
                        </div>
                        {tr.status === 'IN_TRANSIT' ? (
                          <button
                            type="button"
                            disabled={busyKey !== null}
                            onClick={() => handleReceiveTransfer(tr.id)}
                            className="inline-flex h-8 items-center gap-1.5 rounded-xl bg-primary px-3 text-xs font-bold text-primary-foreground shadow-2xs transition-colors hover:bg-[#9ee22d] active:scale-95 disabled:opacity-50"
                          >
                            <CheckCircle2 strokeWidth={2.2} className="h-3.5 w-3.5" />
                            {isAr ? 'تأكيد الاستلام' : 'Receive Stock'}
                          </button>
                        ) : (
                          <span className="inline-flex items-center gap-1 text-xs font-bold text-accent-foreground">
                            <CheckCircle2 strokeWidth={2.2} className="h-3.5 w-3.5" />
                            {isAr ? 'تم الاستلام' : 'Received'}
                          </span>
                        )}
                      </div>
                      <LifecycleBar
                        compact
                        stages={[
                          { id: 'dispatched', label: isAr ? 'صرف من المصدر' : 'Dispatched', status: 'done' },
                          {
                            id: 'transit',
                            label: isAr ? 'قيد الشحن بين الفروع' : 'In Transit',
                            status: tr.status === 'IN_TRANSIT' ? 'current' : 'done',
                          },
                          {
                            id: 'received',
                            label: isAr ? 'استلام وتحديث الرصيد' : 'Received',
                            status: tr.status === 'RECEIVED' ? 'done' : 'upcoming',
                          },
                        ]}
                      />
                    </div>
                  ))}
                </div>
              </div>
            </div>
          )}

          {subTab === 'ledger' && (
            <div className="space-y-6">
              <form
                onSubmit={handleAdjustStock}
                className="flex flex-wrap items-end gap-3 rounded-[var(--radius)] border border-border bg-card p-4 shadow-surface"
              >
                <div className="min-w-[200px] flex-1">
                  <label className="mb-1 block text-xs font-semibold text-muted-foreground">
                    {isAr ? 'الصنف المراد تسويته' : 'Product to Adjust'}
                  </label>
                  <select
                    value={adjProductId}
                    onChange={(e) => setAdjProductId(e.target.value)}
                    className="h-10 w-full rounded-xl border border-input bg-card px-3 text-sm text-foreground"
                  >
                    {state.products.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.nameAr} ({isAr ? 'الرصيد:' : 'Bal:'} {p.stockQty})
                      </option>
                    ))}
                  </select>
                </div>
                <div className="w-28">
                  <label className="mb-1 block text-xs font-semibold text-muted-foreground">
                    {isAr ? 'الفرق (+/-)' : 'Delta (+/-)'}
                  </label>
                  <input
                    type="number"
                    required
                    value={adjDelta}
                    onChange={(e) => setAdjDelta(e.target.value)}
                    className="h-10 w-full rounded-xl border border-input bg-card px-3 font-mono-num text-sm text-foreground"
                  />
                </div>
                <div className="min-w-[200px] flex-1">
                  <label className="mb-1 block text-xs font-semibold text-muted-foreground">
                    {isAr ? 'السبب' : 'Reason'}
                  </label>
                  <input
                    value={adjReason}
                    onChange={(e) => setAdjReason(e.target.value)}
                    placeholder={isAr ? 'جرد دوري / تالف / هالك' : 'Cycle count / Damaged'}
                    className="h-10 w-full rounded-xl border border-input bg-card px-3 text-sm text-foreground"
                  />
                </div>
                <button
                  type="submit"
                  disabled={busyKey !== null}
                  className="inline-flex h-10 items-center gap-1.5 rounded-xl bg-primary px-4 text-xs font-bold text-primary-foreground shadow-2xs transition-colors hover:bg-[#9ee22d] disabled:opacity-50"
                >
                  <SlidersHorizontal strokeWidth={2.2} className="h-3.5 w-3.5" />
                  {isAr ? 'اعتماد التسوية' : 'Apply Adjustment'}
                </button>
              </form>

              <div className="overflow-hidden rounded-[var(--radius)] border border-border bg-card shadow-surface">
                <div className="overflow-x-auto">
                  <table className="w-full text-sm">
                    <thead>
                      <tr className="border-b border-border bg-muted/45 text-xs text-muted-foreground">
                        <th className="px-4 py-3 text-start font-semibold">{isAr ? 'الصنف' : 'Product'}</th>
                        <th className="px-4 py-3 text-start font-semibold">{isAr ? 'نوع الحركة' : 'Type'}</th>
                        <th className="px-4 py-3 text-start font-semibold">{isAr ? 'المرجع والسبب' : 'Ref & Reason'}</th>
                        <th className="px-4 py-3 text-end font-semibold">{isAr ? 'التغيير' : 'Delta'}</th>
                        <th className="px-4 py-3 text-end font-semibold">{isAr ? 'الرصيد بعد' : 'Balance'}</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-border">
                      {state.stockMovements.length === 0 && (
                        <tr>
                          <td colSpan={5} className="px-4 py-10 text-center text-xs text-muted-foreground">
                            {isAr ? 'لا توجد حركات مخزنية مسجلة حالياً' : 'No stock movements recorded yet'}
                          </td>
                        </tr>
                      )}
                      {state.stockMovements.slice(0, 30).map((m) => (
                        <tr key={m.id} className="transition-colors hover:bg-accent/40">
                          <td className="px-4 py-3">
                            <div className="font-semibold text-foreground">{m.productName}</div>
                            <div className="font-mono-num text-[11px] text-muted-foreground">{m.sku}</div>
                          </td>
                          <td className="px-4 py-3 text-xs font-semibold text-muted-foreground">
                            {m.type}
                          </td>
                          <td className="px-4 py-3 text-xs text-muted-foreground">
                            <span className="font-mono-num font-bold text-foreground">
                              {m.reference}
                            </span>
                            {' · '}
                            {m.reason}
                          </td>
                          <td
                            className={`px-4 py-3 text-end font-mono-num font-bold ${
                              m.deltaQty > 0
                                ? 'text-accent-foreground'
                                : 'text-destructive dark:text-rose-400'
                            }`}
                          >
                            {m.deltaQty > 0 ? `+${m.deltaQty}` : m.deltaQty}
                          </td>
                          <td className="px-4 py-3 text-end font-mono-num font-bold text-foreground">
                            {m.balanceAfter}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          )}
        </div>
      </div>

      {showProdModal && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4"
          onClick={() => setShowProdModal(false)}
          role="dialog"
          aria-modal="true"
        >
          <form
            onSubmit={handleSaveProduct}
            className="w-full max-w-lg rounded-[var(--radius)] border border-border bg-popover p-5 shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b border-border pb-3">
              <h3 className="text-base font-bold text-popover-foreground">
                {editId
                  ? isAr
                    ? 'تعديل بيانات المنتج'
                    : 'Edit Product'
                  : isAr
                    ? 'إضافة منتج جديد للكتالوج'
                    : 'New Catalog Product'}
              </h3>
              <button
                type="button"
                onClick={() => setShowProdModal(false)}
                className="rounded-lg p-1 text-muted-foreground hover:bg-muted"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="mt-4 grid grid-cols-2 gap-3">
              <div className="col-span-2">
                <label className="mb-1 block text-xs font-semibold text-muted-foreground">
                  {isAr ? 'اسم المنتج (عربي) *' : 'Product Name (Arabic) *'}
                </label>
                <input
                  required
                  value={pNameAr}
                  onChange={(e) => setPNameAr(e.target.value)}
                  className="h-10 w-full rounded-xl border border-input bg-card px-3 text-sm text-foreground"
                />
              </div>
              <div>
                <label className="mb-1 block text-xs font-semibold text-muted-foreground">
                  {isAr ? 'الاسم (إنجليزي)' : 'Name (English)'}
                </label>
                <input
                  value={pNameEn}
                  onChange={(e) => setPNameEn(e.target.value)}
                  className="h-10 w-full rounded-xl border border-input bg-card px-3 text-sm text-foreground"
                />
              </div>
              <div>
                <label className="mb-1 block text-xs font-semibold text-muted-foreground">
                  SKU *
                </label>
                <input
                  required
                  value={pSku}
                  onChange={(e) => setPSku(e.target.value)}
                  className="h-10 w-full rounded-xl border border-input bg-card px-3 font-mono-num text-sm text-foreground"
                />
              </div>
              <div>
                <label className="mb-1 block text-xs font-semibold text-muted-foreground">
                  {isAr ? 'التصنيف' : 'Category'}
                </label>
                <input
                  value={pCat}
                  onChange={(e) => setPCat(e.target.value)}
                  className="h-10 w-full rounded-xl border border-input bg-card px-3 text-sm text-foreground"
                />
              </div>
              <div>
                <label className="mb-1 block text-xs font-semibold text-muted-foreground">
                  {isAr ? 'توجيه التحضير (KDS)' : 'Kitchen Route'}
                </label>
                <select
                  value={pRoute}
                  onChange={(e) => setPRoute(e.target.value as PrinterRoute)}
                  className="h-10 w-full rounded-xl border border-input bg-card px-3 text-sm text-foreground"
                >
                  <option value="CASHIER">{isAr ? 'كاشير فقط' : 'Cashier Only'}</option>
                  <option value="BAR">{isAr ? 'محطة البار والقهوة' : 'Bar Station'}</option>
                  <option value="KITCHEN">{isAr ? 'محطة المطبخ' : 'Kitchen Station'}</option>
                </select>
              </div>
              <div>
                <label className="mb-1 block text-xs font-semibold text-muted-foreground">
                  {isAr ? `سعر البيع (${state.config.currency}) *` : `Selling Price *`}
                </label>
                <input
                  required
                  type="number"
                  step="0.01"
                  min="0"
                  value={pPrice}
                  onChange={(e) => setPPrice(e.target.value)}
                  className="h-10 w-full rounded-xl border border-input bg-card px-3 font-mono-num text-sm text-foreground"
                />
              </div>
              <div>
                <label className="mb-1 block text-xs font-semibold text-muted-foreground">
                  {isAr ? `التكلفة (${state.config.currency})` : 'Unit Cost'}
                </label>
                <input
                  type="number"
                  step="0.01"
                  min="0"
                  value={pCost}
                  onChange={(e) => setPCost(e.target.value)}
                  className="h-10 w-full rounded-xl border border-input bg-card px-3 font-mono-num text-sm text-foreground"
                />
              </div>
              <div>
                <label className="mb-1 block text-xs font-semibold text-muted-foreground">
                  {isAr ? 'المخزون الحالي' : 'Stock Qty'}
                </label>
                <input
                  type="number"
                  min="0"
                  value={pStock}
                  onChange={(e) => setPStock(e.target.value)}
                  className="h-10 w-full rounded-xl border border-input bg-card px-3 font-mono-num text-sm text-foreground"
                />
              </div>
              <div>
                <label className="mb-1 block text-xs font-semibold text-muted-foreground">
                  {isAr ? 'حد التنبيه (إعادة الطلب)' : 'Min Stock Alert'}
                </label>
                <input
                  type="number"
                  min="0"
                  value={pMinStock}
                  onChange={(e) => setPMinStock(e.target.value)}
                  className="h-10 w-full rounded-xl border border-input bg-card px-3 font-mono-num text-sm text-foreground"
                />
              </div>
              <div className="col-span-2 flex justify-end gap-2 pt-3">
                <button
                  type="button"
                  onClick={() => setShowProdModal(false)}
                  className="rounded-xl border border-border px-4 py-2 text-xs font-semibold text-foreground hover:bg-muted"
                >
                  {isAr ? 'إلغاء' : 'Cancel'}
                </button>
                <button
                  type="submit"
                  disabled={busyKey !== null}
                  className="rounded-xl bg-primary px-4 py-2 text-xs font-bold text-primary-foreground shadow-2xs hover:bg-[#9ee22d] disabled:opacity-50"
                >
                  {isAr ? 'حفظ المنتج' : 'Save Product'}
                </button>
              </div>
            </div>
          </form>
        </div>
      )}

      {barcodeProduct && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4"
          onClick={() => setBarcodeProduct(null)}
          role="dialog"
          aria-modal="true"
        >
          <div
            className="w-full max-w-sm rounded-[var(--radius)] border border-border bg-popover p-5 shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b border-border pb-3">
              <h3 className="text-sm font-bold text-popover-foreground">
                {isAr ? 'معاينة ملصق الباركود (50×30mm)' : 'Barcode Label Preview'}
              </h3>
              <button
                type="button"
                onClick={() => setBarcodeProduct(null)}
                className="rounded-lg p-1 text-muted-foreground hover:bg-muted"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div
              id="printable-document"
              className="mx-auto mt-4 max-w-[280px] rounded-xl border border-dashed border-slate-300 bg-white p-4 text-center text-slate-900"
            >
              <div className="text-xs font-semibold text-slate-500">{state.config.sellerName}</div>
              <div className="mt-0.5 text-sm font-bold">{barcodeProduct.nameAr}</div>
              <div className="my-2">
                <BarcodeSvg code={barcodeProduct.barcode} height={48} />
              </div>
              <div className="font-mono-num text-xs text-slate-600">{barcodeProduct.barcode}</div>
              <div className="mt-1 font-mono-num text-base font-bold">
                {formatMoney(barcodeProduct.priceMinor, state.config.currency, lang)}
              </div>
            </div>
            <div className="mt-4 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setBarcodeProduct(null)}
                className="rounded-xl border border-border px-3.5 py-2 text-xs font-semibold text-foreground hover:bg-muted"
              >
                {isAr ? 'إغلاق' : 'Close'}
              </button>
              <button
                type="button"
                onClick={() => window.print()}
                className="inline-flex items-center gap-1.5 rounded-xl bg-primary px-3.5 py-2 text-xs font-bold text-primary-foreground shadow-2xs hover:bg-[#9ee22d]"
              >
                <Printer strokeWidth={2.2} className="h-3.5 w-3.5" />
                {isAr ? 'طباعة الملصق' : 'Print Label'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
