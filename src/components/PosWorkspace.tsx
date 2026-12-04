import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Search,
  Plus,
  Minus,
  Trash2,
  PauseCircle,
  PlayCircle,
  UserPlus,
  Tag,
  SplitSquareVertical,
  CreditCard,
  Banknote,
  Building2,
  Utensils,
  ShoppingBag,
  Truck,
  FileText,
  X,
  Check,
  Sparkles,
  Volume2,
  VolumeX,
  Printer,
  Clock,
} from 'lucide-react';
import type {
  DeliveryChannel,
  ErpState,
  Invoice,
  InvoiceSubtype,
  OrderType,
  PaymentMethod,
  Product,
  SelectedModifier,
  StaffUser,
  TenderPayment,
} from '../types/erp';
import {
  computeCartTotals,
  computeModifierDeltaMinor,
  formatMoney,
  suggestCashTenders,
} from '../lib/erpEngine';
import { PRODUCT_IMAGES } from '../lib/productImages';
import { apiPost } from '../lib/api';
import { TransactionSuccessOverlay } from './TransactionSuccessOverlay';
import { CategoryGlyph } from './RazdIcons';
import { isSoundMuted, playCheckoutChime, playScanBeep, setSoundMuted } from '../lib/sound';

export interface PosCartItem {
  productId: string;
  qty: number;
  lineDiscountMinor: number;
  modifiers?: SelectedModifier[];
  notes?: string;
}

interface PosWorkspaceProps {
  state: ErpState;
  activeUser: StaffUser;
  lang: 'ar' | 'en';
  cart: PosCartItem[];
  setCart: React.Dispatch<React.SetStateAction<PosCartItem[]>>;
  onStateRefresh: (nextState: ErpState, invoice?: Invoice) => void;
  onNotify: (msg: string, tone?: 'ok' | 'error') => void;
}

export const PosWorkspace: React.FC<PosWorkspaceProps> = ({
  state,
  activeUser,
  lang,
  cart,
  setCart,
  onStateRefresh,
  onNotify,
}) => {
  const isAr = lang === 'ar';
  const searchRef = useRef<HTMLInputElement>(null);

  const [search, setSearch] = useState('');
  const [category, setCategory] = useState<string>('ALL');
  const [mobilePane, setMobilePane] = useState<'catalog' | 'cart'>('catalog');
  const [orderType, setOrderType] = useState<OrderType>('TAKEAWAY');
  const [deliveryChannel, setDeliveryChannel] = useState<DeliveryChannel>('DIRECT');
  const [deliveryRef, setDeliveryRef] = useState('');
  const [tableNo, setTableNo] = useState('');
  const [customerId, setCustomerId] = useState('');
  const [invoiceSubtype, setInvoiceSubtype] = useState<InvoiceSubtype>('B2C');
  const [buyerName, setBuyerName] = useState('');
  const [buyerVat, setBuyerVat] = useState('');
  const [manualDiscountStr, setManualDiscountStr] = useState('');
  const [couponInput, setCouponInput] = useState('');
  const [appliedCouponCode, setAppliedCouponCode] = useState('');
  const [redeemPointsStr, setRedeemPointsStr] = useState('');
  const [showExtras, setShowExtras] = useState(false);
  const [editingLineId, setEditingLineId] = useState<string | null>(null);
  const [busyAction, setBusyAction] = useState<'pay' | 'hold' | 'resume' | 'quote' | 'customer' | null>(null);
  const busyRef = useRef(false);
  const [soundMuted, setSoundMutedState] = useState<boolean>(() => isSoundMuted());
  const [autoPrint, setAutoPrint] = useState<boolean>(() => {
    try {
      return window.localStorage.getItem('razd.autoPrint') === '1';
    } catch {
      return false;
    }
  });
  const [openingShift, setOpeningShift] = useState(false);
  const [shiftDismissed, setShiftDismissed] = useState(false);
  const [brokenImgs, setBrokenImgs] = useState<Record<string, boolean>>({});

  const openShift = useMemo(() => state.shifts.find((s) => s.status === 'OPEN'), [state.shifts]);

  const handleToggleSound = () => {
    const next = !soundMuted;
    setSoundMutedState(next);
    setSoundMuted(next);
    if (!next) playScanBeep();
  };

  const handleToggleAutoPrint = () => {
    const next = !autoPrint;
    setAutoPrint(next);
    try {
      window.localStorage.setItem('razd.autoPrint', next ? '1' : '0');
    } catch {
      // Ignore storage failures
    }
    onNotify(
      next
        ? isAr
          ? 'تم تفعيل الطباعة التلقائية بعد الدفع'
          : 'Auto-print receipt enabled'
        : isAr
          ? 'تم إيقاف الطباعة التلقائية'
          : 'Auto-print receipt disabled',
      'ok'
    );
  };

  const handleQuickOpenShift = async () => {
    if (openingShift) return;
    setOpeningShift(true);
    try {
      const res = await apiPost<{ state: ErpState }>('/api/shifts/open', {
        userId: activeUser.id,
        openingCashMinor: 0,
      });
      onStateRefresh(res.state);
      onNotify(isAr ? 'تم فتح الوردية بنجاح' : 'Shift opened successfully', 'ok');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : isAr ? 'تعذر فتح الوردية. أعد المحاولة.' : 'Unable to open shift. Try again.', 'error');
    } finally {
      setOpeningShift(false);
    }
  };
  const focusTimerRef = useRef<number | null>(null);

  const isBusy = busyAction !== null;
  const [selectedCashTender, setSelectedCashTender] = useState<number | null>(null);
  const [completedSale, setCompletedSale] = useState<{
    invoice: Invoice;
    changeMinor: number;
  } | null>(null);

  const [showHeldModal, setShowHeldModal] = useState(false);
  const [showTablesModal, setShowTablesModal] = useState(false);
  const [showSplitModal, setShowSplitModal] = useState(false);
  const [showQuickCustModal, setShowQuickCustModal] = useState(false);

  const [splitCashStr, setSplitCashStr] = useState('');
  const [splitCardStr, setSplitCardStr] = useState('');
  const [splitInstapayStr, setSplitInstapayStr] = useState('');

  const [qcName, setQcName] = useState('');
  const [qcPhone, setQcPhone] = useState('');
  const [qcVat, setQcVat] = useState('');

  const { productById, productByBarcode, productBySku, categories, categoryCounts } = useMemo(() => {
    const byId = new Map<string, Product>();
    const byBarcode = new Map<string, Product>();
    const bySku = new Map<string, Product>();
    const counts = new Map<string, number>();
    let activeTotal = 0;
    for (const p of state.products) {
      byId.set(p.id, p);
      if (!p.active) continue;
      activeTotal += 1;
      counts.set(p.category, (counts.get(p.category) ?? 0) + 1);
      const bc = p.barcode.trim().toLowerCase();
      if (bc && !byBarcode.has(bc)) byBarcode.set(bc, p);
      const sku = p.sku.trim().toLowerCase();
      if (sku && !bySku.has(sku)) bySku.set(sku, p);
    }
    counts.set('ALL', activeTotal);
    return {
      productById: byId,
      productByBarcode: byBarcode,
      productBySku: bySku,
      categories: ['ALL', ...Array.from(counts.keys()).filter((k) => k !== 'ALL')],
      categoryCounts: counts,
    };
  }, [state.products]);

  const filteredProducts = useMemo(() => {
    const q = search.trim().toLowerCase();
    return state.products.filter((p) => {
      if (!p.active) return false;
      if (category !== 'ALL' && p.category !== category) return false;
      if (!q) return true;
      return (
        p.nameAr.toLowerCase().includes(q) ||
        p.nameEn.toLowerCase().includes(q) ||
        p.sku.toLowerCase().includes(q) ||
        p.barcode.toLowerCase().includes(q)
      );
    });
  }, [state.products, category, search]);

  const cartLinesEnriched = useMemo(() => {
    return cart
      .map((item) => {
        const product = productById.get(item.productId);
        if (!product) return null;
        return { ...item, product };
      })
      .filter((x): x is PosCartItem & { product: Product } => x !== null);
  }, [cart, productById]);

  const selectedCustomer = useMemo(
    () => state.customers.find((c) => c.id === customerId),
    [state.customers, customerId]
  );

  const manualDiscountMinor = Math.max(0, Math.round((parseFloat(manualDiscountStr) || 0) * 100));
  const redeemPoints = Math.max(0, Math.trunc(parseInt(redeemPointsStr, 10) || 0));
  const loyaltyDiscountMinor =
    selectedCustomer && redeemPoints > 0
      ? Math.min(redeemPoints, selectedCustomer.loyaltyPoints) *
        state.config.loyaltyPointValueMinor
      : 0;

  const grossAfterLine = cartLinesEnriched.reduce((sum, l) => {
    const unit = l.product.priceMinor + computeModifierDeltaMinor(l.modifiers);
    return sum + Math.max(0, unit * l.qty - l.lineDiscountMinor);
  }, 0);

  const activeCoupon = useMemo(() => {
    if (!appliedCouponCode) return undefined;
    const found = state.coupons.find(
      (c) => c.code === appliedCouponCode && c.active && grossAfterLine >= c.minOrderMinor
    );
    return found;
  }, [appliedCouponCode, state.coupons, grossAfterLine]);

  const couponDiscountMinor = activeCoupon
    ? activeCoupon.type === 'PERCENT'
      ? Math.round((grossAfterLine * activeCoupon.value) / 100)
      : Math.min(grossAfterLine, activeCoupon.value)
    : 0;

  const maxManualDiscountMinor = Math.max(0, grossAfterLine - couponDiscountMinor - loyaltyDiscountMinor);
  const manualDiscountExceedsSubtotal = manualDiscountMinor > maxManualDiscountMinor && grossAfterLine > 0;
  const effectiveManualDiscountMinor = Math.min(manualDiscountMinor, maxManualDiscountMinor);

  const totals = useMemo(() => {
    return computeCartTotals({
      items: cartLinesEnriched.map((l) => ({
        qty: l.qty,
        unitPriceMinor: l.product.priceMinor + computeModifierDeltaMinor(l.modifiers),
        lineDiscountMinor: l.lineDiscountMinor,
      })),
      cartDiscountMinor: effectiveManualDiscountMinor + couponDiscountMinor + loyaltyDiscountMinor,
      vatBps: state.config.vatBps,
    });
  }, [
    cartLinesEnriched,
    effectiveManualDiscountMinor,
    couponDiscountMinor,
    loyaltyDiscountMinor,
    state.config.vatBps,
  ]);

  const cashTenders = useMemo(() => suggestCashTenders(totals.grandTotalMinor), [totals.grandTotalMinor]);

  const totalItemsCount = cartLinesEnriched.reduce((s, l) => s + l.qty, 0);

  useEffect(() => {
    const payload =
      cartLinesEnriched.length === 0
        ? {
            mode: 'IDLE' as const,
            items: [],
            subtotalMinor: 0,
            discountMinor: 0,
            vatMinor: 0,
            totalMinor: 0,
          }
        : {
            mode: 'CART' as const,
            items: cartLinesEnriched.map((l) => {
              const unit = l.product.priceMinor + computeModifierDeltaMinor(l.modifiers);
              return {
                nameAr: l.product.nameAr,
                nameEn: l.product.nameEn,
                qty: l.qty,
                lineTotalMinor: Math.max(0, unit * l.qty - l.lineDiscountMinor),
              };
            }),
            subtotalMinor: totals.grossSubtotalMinor,
            discountMinor: totals.totalDiscountMinor,
            vatMinor: totals.vatMinor,
            totalMinor: totals.grandTotalMinor,
          };

    try {
      if (typeof BroadcastChannel !== 'undefined') {
        const bc = new BroadcastChannel('razd_live_display');
        bc.postMessage({ type: 'CUSTOMER_DISPLAY', payload });
        bc.close();
      }
    } catch {
      // Ignore BroadcastChannel errors
    }

    const timer = setTimeout(() => {
      apiPost('/api/display/sync', payload).catch(() => {});
    }, 220);
    return () => clearTimeout(timer);
  }, [cartLinesEnriched, totals]);

  useEffect(() => {
    return () => {
      if (focusTimerRef.current !== null) window.clearTimeout(focusTimerRef.current);
    };
  }, []);

  // Clear stale cash tender if cart total rises above it
  useEffect(() => {
    if (selectedCashTender !== null && selectedCashTender < totals.grandTotalMinor) {
      setSelectedCashTender(null);
    }
  }, [selectedCashTender, totals.grandTotalMinor]);

  const shortcutRef = useRef<(e: KeyboardEvent) => void>(() => {});
  shortcutRef.current = (e: KeyboardEvent) => {
    const hasOpenModal =
      showHeldModal || showTablesModal || showSplitModal || showQuickCustModal || completedSale !== null;
    if (hasOpenModal) return;
    const tag = (e.target as HTMLElement | null)?.tagName;
    const isEditable =
      tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (e.target as HTMLElement | null)?.isContentEditable;
    if (isEditable) return;
    if (e.key === '/') {
      e.preventDefault();
      searchRef.current?.focus();
    } else if (
      (e.key === '+' || e.key === '=') &&
      !e.ctrlKey &&
      !e.metaKey &&
      !e.altKey &&
      cart.length > 0 &&
      !busyRef.current
    ) {
      e.preventDefault();
      updateLineQty(cart[cart.length - 1].productId, 1);
    } else if (
      (e.key === '-' || e.key === '_') &&
      !e.ctrlKey &&
      !e.metaKey &&
      !e.altKey &&
      cart.length > 0 &&
      !busyRef.current
    ) {
      e.preventDefault();
      updateLineQty(cart[cart.length - 1].productId, -1);
    } else if (e.key === 'F2' && cart.length > 0 && !busyRef.current) {
      e.preventDefault();
      handleCheckout('CASH');
    } else if (e.key === 'F4' && cart.length > 0 && !busyRef.current) {
      e.preventDefault();
      handleCheckout('CARD_MADA');
    } else if (e.key === 'F8' && cart.length > 0 && !busyRef.current) {
      e.preventDefault();
      handleHoldCart();
    }
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => shortcutRef.current(e);
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const addProductToCart = (product: Product): boolean => {
    if (product.stockQty <= 0) {
      onNotify(
        isAr ? `المنتج "${product.nameAr}" غير متوفر بالمخزون` : `"${product.nameEn}" is out of stock`,
        'error'
      );
      return false;
    }
    const existing = cart.find((i) => i.productId === product.id);
    if (existing && existing.qty + 1 > product.stockQty) {
      onNotify(
        isAr ? `الحد الأقصى المتاح بالمخزون (${product.stockQty})` : `Max available stock (${product.stockQty})`,
        'error'
      );
      return false;
    }
    setCart((prev) => {
      const cur = prev.find((i) => i.productId === product.id);
      if (cur) {
        if (cur.qty + 1 > product.stockQty) return prev;
        return prev.map((i) => (i.productId === product.id ? { ...i, qty: i.qty + 1 } : i));
      }
      return [...prev, { productId: product.id, qty: 1, lineDiscountMinor: 0 }];
    });
    setSelectedCashTender(null);
    playScanBeep();
    return true;
  };

  const updateLineQty = (productId: string, delta: number) => {
    const prod = productById.get(productId);
    const current = cart.find((i) => i.productId === productId);
    if (!current) return;
    const nextQty = current.qty + delta;
    if (nextQty > 0 && prod && nextQty > prod.stockQty) {
      onNotify(
        isAr ? `المتوفر بالمخزون ${prod.stockQty} فقط` : `Only ${prod.stockQty} in stock`,
        'error'
      );
      return;
    }
    setCart((prev) =>
      prev
        .map((item) => {
          if (item.productId !== productId) return item;
          const next = item.qty + delta;
          if (next <= 0) return null;
          if (prod && next > prod.stockQty) return item;
          const unitPrice = (prod?.priceMinor ?? 0) + computeModifierDeltaMinor(item.modifiers);
          const clampedLineDisc = Math.min(item.lineDiscountMinor, Math.max(0, unitPrice * next));
          return { ...item, qty: next, lineDiscountMinor: clampedLineDisc };
        })
        .filter((x): x is PosCartItem => x !== null)
    );
    setSelectedCashTender(null);
  };

  const handleBarcodeEnter = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key !== 'Enter') return;
    const q = search.trim().toLowerCase();
    if (!q) return;
    const exact = productByBarcode.get(q) ?? productBySku.get(q);
    if (exact) {
      e.preventDefault();
      if (addProductToCart(exact)) {
        setSearch('');
        onNotify(isAr ? `تمت إضافة ${exact.nameAr}` : `Added ${exact.nameEn}`, 'ok');
      }
    } else if (filteredProducts.length === 1) {
      e.preventDefault();
      if (addProductToCart(filteredProducts[0])) {
        setSearch('');
      }
    }
  };

  const resetCartState = () => {
    setCart([]);
    setManualDiscountStr('');
    setCouponInput('');
    setAppliedCouponCode('');
    setRedeemPointsStr('');
    setSelectedCashTender(null);
    setEditingLineId(null);
    setTableNo('');
    setOrderType('TAKEAWAY');
    setDeliveryChannel('DIRECT');
    setDeliveryRef('');
    setInvoiceSubtype('B2C');
    setBuyerName('');
    setBuyerVat('');
  };

  const handleApplyCoupon = () => {
    const code = couponInput.trim().toUpperCase();
    if (!code) {
      setAppliedCouponCode('');
      return;
    }
    const found = state.coupons.find((c) => c.code === code && c.active);
    if (!found) {
      onNotify(isAr ? 'كود الكوبون غير صالح أو غير مفعل' : 'Invalid or inactive coupon', 'error');
      return;
    }
    if (grossAfterLine < found.minOrderMinor) {
      onNotify(
        isAr
          ? `الحد الأدنى لهذا الكوبون ${formatMoney(found.minOrderMinor, state.config.currency, lang)}`
          : `Minimum order is ${formatMoney(found.minOrderMinor, state.config.currency, lang)}`,
        'error'
      );
      return;
    }
    setAppliedCouponCode(found.code);
    onNotify(isAr ? `تم تطبيق الكوبون ${found.code}` : `Applied coupon ${found.code}`, 'ok');
  };

  const handleCheckout = async (method: PaymentMethod, explicitPayments?: TenderPayment[]) => {
    if (busyRef.current) return;
    if (cartLinesEnriched.length === 0) {
      onNotify(isAr ? 'أضف منتجات إلى الفاتورة أولاً' : 'Add items to cart first', 'error');
      return;
    }
    if (method === 'CREDIT' && !customerId) {
      onNotify(isAr ? 'اختر عميلاً مسجلاً لإتمام البيع الآجل' : 'Select a registered customer for credit sales', 'error');
      return;
    }
    if (invoiceSubtype === 'B2B' && (!buyerName.trim() || !buyerVat.trim())) {
      setShowExtras(true);
      onNotify(isAr ? 'أدخل اسم المنشأة والرقم الضريبي للفاتورة B2B' : 'Enter buyer name & VAT for B2B invoice', 'error');
      return;
    }

    const payments: TenderPayment[] = explicitPayments ?? [
      {
        method,
        amountMinor:
          method === 'CASH' && selectedCashTender && selectedCashTender >= totals.grandTotalMinor
            ? selectedCashTender
            : totals.grandTotalMinor,
      },
    ];

    busyRef.current = true;
    setBusyAction('pay');
    try {
      const res = await apiPost<{ invoice: Invoice; state: ErpState }>('/api/checkout', {
        userId: activeUser.id,
        items: cartLinesEnriched.map((l) => ({
          productId: l.productId,
          qty: l.qty,
          lineDiscountMinor: l.lineDiscountMinor,
          modifiers: l.modifiers,
          notes: l.notes,
        })),
        payments,
        cartDiscountMinor: effectiveManualDiscountMinor,
        couponCode: activeCoupon?.code,
        redeemPoints: selectedCustomer ? Math.min(redeemPoints, selectedCustomer.loyaltyPoints) : 0,
        customerId: customerId || undefined,
        invoiceSubtype,
        buyerName: buyerName.trim() || undefined,
        buyerVat: buyerVat.trim() || undefined,
        orderType,
        deliveryChannel: orderType === 'DELIVERY' ? deliveryChannel : undefined,
        deliveryRef: orderType === 'DELIVERY' ? deliveryRef.trim() || undefined : undefined,
        tableNo: orderType === 'DINE_IN' ? tableNo : undefined,
      });

      const hasCash = payments.some((p) => p.method === 'CASH' && p.amountMinor > 0);
      const paidSum = payments.reduce((s, p) => s + p.amountMinor, 0);
      const changeMinor = hasCash ? Math.max(0, paidSum - res.invoice.totalMinor) : 0;
      resetCartState();
      setShowSplitModal(false);
      setMobilePane('catalog');
      playCheckoutChime();
      try {
        if (typeof BroadcastChannel !== 'undefined') {
          const bc = new BroadcastChannel('razd_live_display');
          bc.postMessage({ type: 'CHECKOUT_DONE' });
          bc.close();
        }
      } catch {
        // Ignore BroadcastChannel errors
      }
      if (autoPrint) {
        if (state.config.printerIp?.trim()) {
          onStateRefresh(res.state);
          setCompletedSale({ invoice: res.invoice, changeMinor });
          void apiPost('/api/print/receipt', {
            invoiceId: res.invoice.id,
            openDrawer: hasCash && Boolean(state.config.openDrawerOnCash),
          }).catch((printErr) => {
            onNotify(
              printErr instanceof Error
                ? printErr.message
                : isAr
                  ? 'تعذرت الطباعة المباشرة على الطابعة الحرارية'
                  : 'Silent thermal print failed',
              'error'
            );
          });
        } else {
          onStateRefresh(res.state, res.invoice);
          window.setTimeout(() => window.print(), 220);
        }
      } else {
        onStateRefresh(res.state);
        setCompletedSale({ invoice: res.invoice, changeMinor });
      }
      onNotify(
        changeMinor > 0
          ? isAr
            ? `تم إصدار الفاتورة ${res.invoice.invoiceNumber} · الباقي للعميل ${formatMoney(changeMinor, state.config.currency, lang)}`
            : `Invoice ${res.invoice.invoiceNumber} issued · Change: ${formatMoney(changeMinor, state.config.currency, lang)}`
          : isAr
            ? `تم إصدار الفاتورة ${res.invoice.invoiceNumber} وترحيل القيود تلقائياً`
            : `Invoice ${res.invoice.invoiceNumber} finalized & posted to ledger`,
        'ok'
      );
    } catch (err) {
      onNotify(
        err instanceof Error ? err.message : isAr ? 'تعذر إتمام الدفع. أعد المحاولة.' : 'Checkout failed. Please try again.',
        'error'
      );
    } finally {
      busyRef.current = false;
      setBusyAction(null);
    }
  };

  const handleHoldCart = async () => {
    if (cart.length === 0 || busyRef.current) return;
    busyRef.current = true;
    setBusyAction('hold');
    try {
      const label =
        orderType === 'DINE_IN' && tableNo
          ? `${isAr ? 'طاولة' : 'Table'} ${tableNo}`
          : selectedCustomer
            ? selectedCustomer.name
            : isAr
              ? `طلب معلق (${totalItemsCount} أصناف)`
              : `Held Order (${totalItemsCount} items)`;
      const res = await apiPost<{ state: ErpState }>('/api/held-carts', {
        label,
        customerId: customerId || undefined,
        orderType,
        tableNo: tableNo || undefined,
        discountMinor: effectiveManualDiscountMinor,
        items: cart.map((l) => ({
          productId: l.productId,
          qty: l.qty,
          lineDiscountMinor: l.lineDiscountMinor,
          modifiers: l.modifiers,
          notes: l.notes,
        })),
      });
      resetCartState();
      onStateRefresh(res.state);
      onNotify(isAr ? 'تم تعليق الفاتورة بنجاح' : 'Order parked successfully', 'ok');
    } catch (err) {
      onNotify(
        err instanceof Error ? err.message : isAr ? 'تعذر تعليق الطلب. أعد المحاولة.' : 'Unable to park order. Please try again.',
        'error'
      );
    } finally {
      busyRef.current = false;
      setBusyAction(null);
    }
  };

  const handleResumeHeld = async (holdId: string) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusyAction('resume');
    try {
      const res = await apiPost<{
        held: {
          customerId?: string;
          orderType: OrderType;
          tableNo?: string;
          discountMinor: number;
          items: PosCartItem[];
        };
        state: ErpState;
      }>(`/api/held-carts/${holdId}/resume`);
      setCart(
        res.held.items.map((it) => ({
          productId: it.productId,
          qty: it.qty,
          lineDiscountMinor: it.lineDiscountMinor ?? 0,
          modifiers: it.modifiers,
          notes: it.notes,
        }))
      );
      setCustomerId(res.held.customerId ?? '');
      setOrderType(res.held.orderType);
      setTableNo(res.held.tableNo ?? '');
      setManualDiscountStr(res.held.discountMinor ? (res.held.discountMinor / 100).toString() : '');
      setSelectedCashTender(null);
      setShowHeldModal(false);
      onStateRefresh(res.state);
      onNotify(isAr ? 'تم استرجاع الطلب المعلق' : 'Parked order resumed', 'ok');
    } catch (err) {
      onNotify(
        err instanceof Error ? err.message : isAr ? 'تعذر استرجاع الطلب المعلق. أعد المحاولة.' : 'Unable to resume parked order. Please try again.',
        'error'
      );
    } finally {
      busyRef.current = false;
      setBusyAction(null);
    }
  };

  const handleSaveAsQuotation = async () => {
    if (cart.length === 0 || busyRef.current) return;
    busyRef.current = true;
    setBusyAction('quote');
    try {
      const res = await apiPost<{ quotation: { quoteNumber: string }; state: ErpState }>(
        '/api/quotations',
        {
          customerId: customerId || undefined,
          items: cart.map((c) => ({ productId: c.productId, qty: c.qty })),
          discountMinor: effectiveManualDiscountMinor,
          notes: isAr ? 'أُنشئ مباشرة من شاشة نقطة البيع' : 'Created from POS register',
        }
      );
      onStateRefresh(res.state);
      onNotify(
        isAr
          ? `تم حفظ عرض السعر ${res.quotation.quoteNumber} في قسم المبيعات`
          : `Quotation ${res.quotation.quoteNumber} saved`,
        'ok'
      );
    } catch (err) {
      onNotify(
        err instanceof Error ? err.message : isAr ? 'تعذر حفظ عرض السعر. أعد المحاولة.' : 'Unable to save quotation. Please try again.',
        'error'
      );
    } finally {
      busyRef.current = false;
      setBusyAction(null);
    }
  };

  const handleQuickCreateCustomer = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busyRef.current) return;
    busyRef.current = true;
    setBusyAction('customer');
    try {
      const res = await apiPost<{ customer: { id: string; name: string }; state: ErpState }>(
        '/api/customers',
        { name: qcName.trim(), phone: qcPhone.trim(), vatNumber: qcVat.trim() }
      );
      setCustomerId(res.customer.id);
      if (qcVat.trim()) {
        setBuyerName(res.customer.name);
        setBuyerVat(qcVat.trim());
      }
      setQcName('');
      setQcPhone('');
      setQcVat('');
      setShowQuickCustModal(false);
      onStateRefresh(res.state);
      onNotify(isAr ? `تم تسجيل العميل ${res.customer.name}` : `Customer ${res.customer.name} added`, 'ok');
    } catch (err) {
      onNotify(
        err instanceof Error ? err.message : isAr ? 'تعذر إضافة العميل. أعد المحاولة.' : 'Unable to add customer. Please try again.',
        'error'
      );
    } finally {
      busyRef.current = false;
      setBusyAction(null);
    }
  };

  const parseSplitMinor = (val: string) => Math.max(0, Math.round((parseFloat(val) || 0) * 100));
  const splitCashMinor = parseSplitMinor(splitCashStr);
  const splitCardMinor = parseSplitMinor(splitCardStr);
  const splitInstapayMinor = parseSplitMinor(splitInstapayStr);
  const splitTotalMinor = splitCashMinor + splitCardMinor + splitInstapayMinor;
  const splitDiffMinor = splitTotalMinor - totals.grandTotalMinor;

  const openSplitPayment = () => {
    if (cart.length === 0 || busyRef.current) return;
    const half = Math.floor(totals.grandTotalMinor / 2);
    setSplitCashStr((half / 100).toFixed(2));
    setSplitCardStr(((totals.grandTotalMinor - half) / 100).toFixed(2));
    setSplitInstapayStr('0.00');
    setShowSplitModal(true);
  };

  const submitSplitPayment = (e: React.FormEvent) => {
    e.preventDefault();
    if (busyRef.current) return;
    if (splitCardMinor + splitInstapayMinor > totals.grandTotalMinor) {
      onNotify(
        isAr
          ? 'مجموع الدفعات غير النقدية يتجاوز إجمالي الفاتورة'
          : 'Non-cash tenders exceed invoice total',
        'error'
      );
      return;
    }
    const payments: TenderPayment[] = [];
    if (splitCashMinor > 0) payments.push({ method: 'CASH', amountMinor: splitCashMinor });
    if (splitCardMinor > 0) payments.push({ method: 'CARD_MADA', amountMinor: splitCardMinor });
    if (splitInstapayMinor > 0) payments.push({ method: 'INSTAPAY', amountMinor: splitInstapayMinor });
    if (splitTotalMinor < totals.grandTotalMinor) {
      onNotify(isAr ? 'مجموع الدفعات أقل من إجمالي الفاتورة' : 'Split total is less than invoice total', 'error');
      return;
    }
    handleCheckout('CASH', payments);
  };

  const qtyByProduct = useMemo(() => {
    const map = new Map<string, number>();
    cart.forEach((c) => map.set(c.productId, c.qty));
    return map;
  }, [cart]);

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      <div className="flex border-b border-border bg-card p-2 lg:hidden">
        <div className="grid w-full grid-cols-2 gap-1 rounded-xl bg-muted p-1">
          <button
            type="button"
            onClick={() => setMobilePane('catalog')}
            className={`rounded-lg py-2 text-xs font-bold transition-colors ${
              mobilePane === 'catalog'
                ? 'bg-primary text-primary-foreground shadow-2xs'
                : 'text-muted-foreground'
            }`}
          >
            {isAr ? 'كتالوج المنتجات' : 'Product Catalog'}
          </button>
          <button
            type="button"
            onClick={() => setMobilePane('cart')}
            className={`rounded-lg py-2 text-xs font-bold transition-colors ${
              mobilePane === 'cart'
                ? 'bg-primary text-primary-foreground shadow-2xs'
                : 'text-muted-foreground'
            }`}
          >
            {isAr ? `سلة الفاتورة (${totalItemsCount})` : `Cart (${totalItemsCount})`}
          </button>
        </div>
      </div>

      <div className="grid min-h-0 flex-1 grid-cols-1 lg:grid-cols-[minmax(0,1fr)_375px] xl:grid-cols-[minmax(0,1fr)_410px] 2xl:grid-cols-[minmax(0,1fr)_435px]">
        <div
          className={`flex min-h-0 flex-col overflow-hidden p-3 sm:p-4 lg:p-4 ${
            mobilePane === 'cart' ? 'hidden lg:flex' : 'flex'
          }`}
        >
          <div className="flex flex-col gap-2.5 sm:gap-3">
            {!openShift && !shiftDismissed && (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-300/80 bg-amber-50/90 px-3 py-2 text-xs text-amber-900 dark:border-amber-800/70 dark:bg-amber-950/35 dark:text-amber-200">
                <span className="flex items-center gap-2 font-semibold">
                  <Clock className="h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400" aria-hidden="true" />
                  {isAr ? 'لا توجد وردية مفتوحة حالياً' : 'No active shift is currently open'}
                </span>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    disabled={openingShift}
                    onClick={handleQuickOpenShift}
                    className="rounded-lg bg-primary px-2.5 py-1 text-[11px] font-bold text-primary-foreground hover:bg-[#9ee22d] disabled:opacity-50"
                  >
                    {openingShift
                      ? isAr
                        ? 'جاري الفتح...'
                        : 'Opening...'
                      : isAr
                        ? 'فتح وردية الآن'
                        : 'Open Shift'}
                  </button>
                  <button
                    type="button"
                    onClick={() => setShiftDismissed(true)}
                    aria-label={isAr ? 'إخفاء التنبيه' : 'Dismiss'}
                    className="rounded-lg p-1 text-amber-700 hover:bg-amber-200/50 dark:text-amber-300 dark:hover:bg-amber-900/40"
                  >
                    <X className="h-3.5 w-3.5" aria-hidden="true" />
                  </button>
                </div>
              </div>
            )}
            <div className="flex items-center gap-2">
              <div className="relative flex-1">
                <Search className="pointer-events-none absolute top-1/2 start-3.5 h-4 w-4 -translate-y-1/2 text-muted-foreground stroke-[2.2]" />
                <input
                  ref={searchRef}
                  type="search"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  onKeyDown={handleBarcodeEnter}
                  aria-label={isAr ? 'ابحث بالاسم أو امسح الباركود' : 'Search product or scan barcode'}
                  placeholder={
                    isAr
                      ? 'ابحث بالاسم أو امسح الباركود...'
                      : 'Search by name, SKU, or barcode...'
                  }
                  className="h-10.5 w-full rounded-xl border border-input bg-card ps-10 pe-10 text-sm text-foreground placeholder-muted-foreground transition-colors focus:border-primary focus:outline-none focus:ring-2 focus:ring-ring/35 sm:pe-14"
                />
                <span className="pointer-events-none absolute top-1/2 end-3 hidden -translate-y-1/2 font-mono-num text-[11px] text-muted-foreground sm:inline">
                  /
                </span>
              </div>
              {search && (
                <button
                  type="button"
                  onClick={() => {
                    setSearch('');
                    searchRef.current?.focus();
                  }}
                  className="h-10.5 shrink-0 rounded-xl border border-border bg-card px-3.5 text-xs font-bold text-foreground hover:bg-muted"
                >
                  {isAr ? 'مسح' : 'Clear'}
                </button>
              )}
              <button
                type="button"
                onClick={handleToggleAutoPrint}
                aria-pressed={autoPrint}
                title={isAr ? 'طباعة تلقائية بعد الدفع' : 'Auto-print receipt after checkout'}
                className={`flex h-10.5 shrink-0 items-center gap-1.5 rounded-xl border px-3 text-xs font-bold transition-colors ${
                  autoPrint
                    ? 'border-primary bg-accent text-accent-foreground'
                    : 'border-border bg-card text-muted-foreground hover:bg-muted hover:text-foreground'
                }`}
              >
                <Printer className="h-3.5 w-3.5" aria-hidden="true" />
                <span className="hidden xl:inline">{isAr ? 'طباعة تلقائية' : 'Auto Print'}</span>
              </button>
              <button
                type="button"
                onClick={handleToggleSound}
                aria-pressed={!soundMuted}
                aria-label={isAr ? 'صوت الباركود والتنبيهات' : 'Toggle POS sound'}
                title={soundMuted ? (isAr ? 'تفعيل الصوت' : 'Unmute sound') : isAr ? 'كتم الصوت' : 'Mute sound'}
                className={`flex h-10.5 w-10.5 shrink-0 items-center justify-center rounded-xl border transition-colors ${
                  !soundMuted
                    ? 'border-border bg-card text-foreground hover:bg-muted'
                    : 'border-border bg-muted/60 text-muted-foreground hover:bg-muted'
                }`}
              >
                {soundMuted ? (
                  <VolumeX className="h-4 w-4" aria-hidden="true" />
                ) : (
                  <Volume2 className="h-4 w-4 text-accent-foreground" aria-hidden="true" />
                )}
              </button>
            </div>

            <div className="flex items-center justify-between gap-3">
              <div
                className="no-scrollbar flex max-w-full items-center gap-1 overflow-x-auto rounded-xl border border-border bg-card p-1"
                role="tablist"
                aria-label={isAr ? 'تصنيفات المنتجات' : 'Product Categories'}
              >
                {categories.map((cat) => {
                  const active = category === cat;
                  return (
                    <button
                      key={cat}
                      type="button"
                      role="tab"
                      aria-selected={active}
                      onClick={() => setCategory(cat)}
                      className={`shrink-0 whitespace-nowrap rounded-lg px-3.5 py-1.5 text-xs font-bold transition-colors ${
                        active
                          ? 'bg-primary text-primary-foreground shadow-2xs'
                          : 'text-muted-foreground hover:bg-muted hover:text-foreground'
                      }`}
                    >
                      {cat === 'ALL' ? (isAr ? 'جميع الأصناف' : 'All Items') : cat}
                      <span
                        className={`ms-1.5 font-mono-num text-[10px] ${
                          active ? 'opacity-80' : 'opacity-65'
                        }`}
                      >
                        {categoryCounts.get(cat) ?? 0}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          </div>

          <div className="mt-4 min-h-0 flex-1 overflow-y-auto px-0.5 pe-1.5 pt-0.5 pb-6">
            {filteredProducts.length === 0 ? (
              <div className="flex h-64 flex-col items-center justify-center rounded-[var(--radius)] border border-dashed border-border bg-card p-8 text-center">
                <p className="text-sm font-bold text-foreground">
                  {isAr ? 'لا توجد منتجات مطابقة' : 'No matching products'}
                </p>
                <p className="mt-1 text-xs text-muted-foreground">
                  {isAr ? 'امسح البحث أو اختر تصنيفاً آخر.' : 'Clear the search filter or select another category.'}
                </p>
              </div>
            ) : (
              <div className="grid grid-cols-2 gap-3.5 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-3 xl:grid-cols-4 2xl:grid-cols-5">
                {filteredProducts.map((product) => {
                  const inCartQty = qtyByProduct.get(product.id) ?? 0;
                  const imgUrl = product.imageKey ? PRODUCT_IMAGES[product.imageKey] : undefined;
                  const isOut = product.stockQty <= 0;
                  const isLow = !isOut && product.stockQty <= product.minStockQty;
                  const catType = product.category.includes('القهوة')
                    ? 'coffee'
                    : product.category.includes('المخبوزات')
                      ? 'bakery'
                      : product.category.includes('الساندويتشات')
                        ? 'food'
                        : 'retail';

                  return (
                    <button
                      key={product.id}
                      type="button"
                      disabled={isOut}
                      onClick={() => addProductToCart(product)}
                      className={`group shadow-surface relative flex flex-col overflow-hidden rounded-[var(--radius)] border text-start transition-colors duration-150 ${
                        inCartQty > 0
                          ? 'border-primary bg-card ring-2 ring-primary/45'
                          : 'border-border bg-card hover:border-secondary/40 dark:hover:border-primary/40'
                      } ${isOut ? 'cursor-not-allowed opacity-55' : 'cursor-pointer active:scale-[0.985]'}`}
                    >
                      <div className="relative aspect-[16/11] w-full overflow-hidden border-b border-border bg-muted">
                        {imgUrl && !brokenImgs[product.id] ? (
                          <img
                            src={imgUrl}
                            alt={isAr ? product.nameAr : product.nameEn}
                            referrerPolicy="no-referrer"
                            onError={() => setBrokenImgs((prev) => ({ ...prev, [product.id]: true }))}
                            className="h-full w-full object-cover transition-transform duration-200 group-hover:scale-[1.03]"
                          />
                        ) : (
                          <div className="flex h-full w-full flex-col justify-between bg-gradient-to-br from-background via-card to-muted p-3">
                            <div className="flex items-center justify-between">
                              <span className="flex h-9 w-9 items-center justify-center rounded-xl border border-border bg-card text-foreground shadow-2xs">
                                <CategoryGlyph category={catType} className="h-5 w-5" />
                              </span>
                              <span className="font-mono-num text-[10px] font-semibold text-muted-foreground">
                                {product.sku}
                              </span>
                            </div>
                            <div className="truncate text-[11px] font-semibold text-muted-foreground">
                              {isAr ? product.nameEn : product.nameAr}
                            </div>
                          </div>
                        )}

                        {inCartQty > 0 && (
                          <span
                            key={inCartQty}
                            aria-label={isAr ? `في السلة ${inCartQty}` : `${inCartQty} in cart`}
                            className="animate-badge-pop absolute top-2 end-2 flex h-7 min-w-7 items-center justify-center rounded-xl bg-primary px-2 font-mono-num text-xs font-bold text-primary-foreground shadow-md ring-2 ring-card"
                          >
                            {inCartQty}
                          </span>
                        )}
                      </div>

                      <div
                        className={`flex flex-1 flex-col justify-between p-3 transition-colors ${
                          inCartQty > 0 ? 'bg-accent/55 dark:bg-accent/25' : ''
                        }`}
                      >
                        <div>
                          <div className="line-clamp-2 text-[13px] font-bold leading-snug text-foreground">
                            {isAr ? product.nameAr : product.nameEn}
                          </div>
                          <div className="mt-1 flex items-center gap-1.5 text-[11px] text-muted-foreground">
                            <span className="font-mono-num">{product.sku}</span>
                            <span aria-hidden="true">·</span>
                            <span
                              className={
                                isOut
                                  ? 'font-semibold text-destructive dark:text-rose-400'
                                  : isLow
                                    ? 'font-semibold text-amber-600 dark:text-amber-400'
                                    : ''
                              }
                            >
                              {isOut
                                ? isAr
                                  ? 'نفد المخزون'
                                  : 'Out of stock'
                                : isAr
                                  ? `متبقي ${product.stockQty}`
                                  : `${product.stockQty} left`}
                            </span>
                          </div>
                        </div>

                        <div className="mt-2.5 flex items-baseline justify-between border-t border-border/70 pt-2">
                          <span className="font-mono-num text-[13.5px] font-bold text-foreground">
                            {formatMoney(product.priceMinor, state.config.currency, lang)}
                          </span>
                          <span
                            className={`inline-flex items-center gap-1 text-[11px] font-bold transition-opacity ${
                              inCartQty > 0
                                ? 'text-accent-foreground opacity-100'
                                : 'text-accent-foreground opacity-0 group-hover:opacity-100'
                            }`}
                          >
                            {inCartQty > 0 ? (
                              <>
                                <Check className="h-3 w-3 shrink-0 stroke-[2.8]" aria-hidden="true" />
                                <span>{isAr ? 'محدد (+1)' : 'Selected'}</span>
                              </>
                            ) : isAr ? (
                              '+ إضافة'
                            ) : (
                              '+ Add'
                            )}
                          </span>
                        </div>
                      </div>
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          {cart.length > 0 && (
            <div className="mt-2 flex shrink-0 items-center justify-between gap-3 rounded-[var(--radius)] border border-primary/40 bg-secondary px-4 py-2.5 text-secondary-foreground shadow-lg lg:hidden">
              <div className="min-w-0">
                <div className="text-[11px] font-medium text-slate-300">
                  {isAr ? `${totalItemsCount} أصناف في السلة` : `${totalItemsCount} items in cart`}
                </div>
                <div className="font-mono-num text-sm font-bold text-secondary-foreground">
                  {formatMoney(totals.grandTotalMinor, state.config.currency, lang)}
                </div>
              </div>
              <button
                type="button"
                onClick={() => setMobilePane('cart')}
                className="shrink-0 whitespace-nowrap rounded-xl bg-primary px-4 py-2 text-xs font-bold text-primary-foreground shadow-xs hover:bg-[#9ee22d]"
              >
                {isAr ? 'مراجعة والدفع' : 'Review & Pay'}
              </button>
            </div>
          )}
        </div>

        <aside
          className={`flex min-h-0 flex-col border-s border-border bg-card ${
            mobilePane === 'catalog' ? 'hidden lg:flex' : 'flex'
          }`}
        >
          <div className="space-y-2.5 border-b border-border p-3.5">
            <div className="flex items-center justify-between gap-2">
              <div className="grid flex-1 grid-cols-3 gap-1 rounded-xl bg-muted p-1">
                {(
                  [
                    { id: 'TAKEAWAY', label: isAr ? 'سفري' : 'Takeaway', icon: ShoppingBag },
                    { id: 'DINE_IN', label: isAr ? 'محلي' : 'Dine-in', icon: Utensils },
                    { id: 'DELIVERY', label: isAr ? 'توصيل' : 'Delivery', icon: Truck },
                  ] as const
                ).map((t) => {
                  const Icon = t.icon;
                  const active = orderType === t.id;
                  return (
                    <button
                      key={t.id}
                      type="button"
                      onClick={() => {
                        setOrderType(t.id);
                        if (t.id === 'DINE_IN' && !tableNo) setShowTablesModal(true);
                      }}
                      className={`inline-flex items-center justify-center gap-1.5 rounded-lg py-1.5 text-xs font-bold transition-colors ${
                        active
                          ? 'bg-card text-foreground shadow-2xs'
                          : 'text-muted-foreground hover:text-foreground'
                      }`}
                    >
                      <Icon className="h-3.5 w-3.5 stroke-[2.2]" />
                      {t.label}
                    </button>
                  );
                })}
              </div>

              {orderType === 'DINE_IN' && (
                <button
                  type="button"
                  onClick={() => setShowTablesModal(true)}
                  className="h-8.5 shrink-0 rounded-xl border border-primary/50 bg-accent px-2.5 text-xs font-bold text-accent-foreground hover:bg-primary hover:text-primary-foreground"
                >
                  {tableNo ? `${isAr ? 'طاولة' : 'T'} ${tableNo}` : isAr ? 'اختر طاولة' : 'Table'}
                </button>
              )}
            </div>

            {orderType === 'DELIVERY' && (
              <div className="flex flex-wrap items-center gap-1.5 rounded-xl border border-border bg-muted/50 p-1.5">
                {(
                  [
                    { id: 'DIRECT', label: isAr ? 'توصيل مباشر' : 'Direct' },
                    { id: 'JAHEZ', label: isAr ? 'جاهز' : 'Jahez' },
                    { id: 'HUNGERSTATION', label: isAr ? 'هنقرستيشن' : 'HungerStation' },
                    { id: 'KEETA', label: isAr ? 'كيتا' : 'Keeta' },
                  ] as const
                ).map((ch) => (
                  <button
                    key={ch.id}
                    type="button"
                    onClick={() => setDeliveryChannel(ch.id)}
                    className={`rounded-lg px-2 py-1 text-[11px] font-bold transition-colors ${
                      deliveryChannel === ch.id
                        ? 'bg-primary text-primary-foreground'
                        : 'text-muted-foreground hover:bg-card hover:text-foreground'
                    }`}
                  >
                    {ch.label}
                  </button>
                ))}
                <input
                  value={deliveryRef}
                  onChange={(e) => setDeliveryRef(e.target.value)}
                  placeholder={isAr ? 'رقم الطلب #' : 'Order #'}
                  aria-label={isAr ? 'رقم طلب التوصيل' : 'Delivery Reference'}
                  className="ms-auto h-7 w-24 rounded-lg border border-input bg-card px-2 font-mono-num text-[11px] text-foreground"
                />
              </div>
            )}

            <div className="flex items-center gap-2">
              <select
                value={customerId}
                onChange={(e) => {
                  const nextId = e.target.value;
                  setCustomerId(nextId);
                  const found = state.customers.find((c) => c.id === nextId);
                  if (found) {
                    setBuyerName(found.name);
                    setBuyerVat(found.vatNumber);
                  } else {
                    setBuyerName('');
                    setBuyerVat('');
                    setRedeemPointsStr('');
                  }
                }}
                aria-label={isAr ? 'اختيار العميل' : 'Select Customer'}
                className="h-9 min-w-0 flex-1 rounded-xl border border-input bg-muted/60 px-2.5 text-xs font-medium text-foreground focus:border-primary focus:bg-card focus:outline-none"
              >
                <option value="">{isAr ? 'عميل نقدي عابر (Walk-in)' : 'Walk-in Customer'}</option>
                {state.customers.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name} ({c.loyaltyPoints} {isAr ? 'نقطة' : 'pts'})
                  </option>
                ))}
              </select>

              <button
                type="button"
                onClick={() => setShowQuickCustModal(true)}
                aria-label={isAr ? 'إضافة عميل جديد سريع' : 'Quick add customer'}
                title={isAr ? 'عميل جديد سريع' : 'Quick add customer'}
                className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-border bg-card text-muted-foreground hover:bg-muted hover:text-foreground"
              >
                <UserPlus className="h-4 w-4 stroke-[2.1]" />
              </button>

              <button
                type="button"
                onClick={handleHoldCart}
                disabled={cart.length === 0 || isBusy}
                title={isAr ? 'تعليق الفاتورة (F8)' : 'Hold Order (F8)'}
                className="inline-flex h-9 shrink-0 items-center gap-1 rounded-xl border border-border bg-card px-2.5 text-xs font-bold text-foreground hover:bg-muted disabled:opacity-40"
              >
                <PauseCircle className="h-3.5 w-3.5 stroke-[2.1]" />
                {isAr ? 'تعليق' : 'Hold'}
              </button>

              <button
                type="button"
                onClick={() => setShowHeldModal(true)}
                className="inline-flex h-9 shrink-0 items-center gap-1 rounded-xl border border-border bg-card px-2.5 text-xs font-bold text-foreground hover:bg-muted"
              >
                <PlayCircle className="h-3.5 w-3.5 stroke-[2.1]" />
                <span className="font-mono-num">{state.heldCarts.length}</span>
              </button>
            </div>
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto p-3">
            {cartLinesEnriched.length === 0 ? (
              <div className="flex h-full min-h-[180px] flex-col items-center justify-center text-center">
                <div className="flex h-12 w-12 items-center justify-center rounded-2xl bg-muted text-muted-foreground">
                  <ShoppingBag className="h-5 w-5" />
                </div>
                <p className="mt-3 text-sm font-bold text-foreground">
                  {isAr ? 'الفاتورة فارغة' : 'Order is empty'}
                </p>
                <p className="mt-1 max-w-[230px] text-xs text-muted-foreground">
                  {isAr
                    ? 'اختر منتجاً من القائمة أو امسح الباركود للبدء.'
                    : 'Select a product or scan a barcode to start an order.'}
                </p>
              </div>
            ) : (
              <div className="space-y-2">
                {cartLinesEnriched.map((line) => {
                  const modDelta = computeModifierDeltaMinor(line.modifiers);
                  const unitPrice = line.product.priceMinor + modDelta;
                  const lineTotal = Math.max(0, unitPrice * line.qty - line.lineDiscountMinor);
                  const isEditing = editingLineId === line.productId;
                  const hasModifiers = (line.product.modifierGroups?.length ?? 0) > 0;

                  const toggleModifier = (
                    group: NonNullable<Product['modifierGroups']>[number],
                    opt: NonNullable<Product['modifierGroups']>[number]['options'][number]
                  ) => {
                    setCart((prev) =>
                      prev.map((c) => {
                        if (c.productId !== line.productId) return c;
                        const existing = c.modifiers ?? [];
                        const isSelected = existing.some((m) => m.optionId === opt.id);
                        let nextMods: SelectedModifier[];
                        if (isSelected) {
                          nextMods = existing.filter((m) => m.optionId !== opt.id);
                        } else if (group.multiSelect) {
                          nextMods = [
                            ...existing,
                            {
                              optionId: opt.id,
                              nameAr: opt.nameAr,
                              nameEn: opt.nameEn,
                              priceDeltaMinor: opt.priceDeltaMinor,
                            },
                          ];
                        } else {
                          const groupOptIds = new Set(group.options.map((o) => o.id));
                          nextMods = [
                            ...existing.filter((m) => !groupOptIds.has(m.optionId)),
                            {
                              optionId: opt.id,
                              nameAr: opt.nameAr,
                              nameEn: opt.nameEn,
                              priceDeltaMinor: opt.priceDeltaMinor,
                            },
                          ];
                        }
                        return { ...c, modifiers: nextMods };
                      })
                    );
                    setSelectedCashTender(null);
                  };

                  return (
                    <div
                      key={line.productId}
                      className={`animate-line-pop rounded-xl border p-2.5 transition-colors duration-150 ${
                        isEditing
                          ? 'border-primary bg-accent/60 ring-1 ring-primary/35 dark:bg-accent/20'
                          : 'border-border bg-muted/35 hover:border-secondary/30'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <button
                          type="button"
                          onClick={() => setEditingLineId(isEditing ? null : line.productId)}
                          className="min-w-0 flex-1 text-start"
                        >
                          <div className="flex items-center gap-1.5">
                            <span className="truncate text-[13px] font-bold text-foreground">
                              {isAr ? line.product.nameAr : line.product.nameEn}
                            </span>
                            {hasModifiers && (
                              <span className="shrink-0 rounded-md bg-accent px-1.5 py-0.5 text-[10px] font-bold text-accent-foreground">
                                {isEditing ? (isAr ? 'إخفاء' : 'Hide') : isAr ? 'إضافات' : 'Options'}
                              </span>
                            )}
                          </div>
                          <div className="mt-0.5 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[11px] text-muted-foreground">
                            <span className="font-mono-num">
                              {formatMoney(unitPrice, state.config.currency, lang)}
                            </span>
                            {line.modifiers && line.modifiers.length > 0 && (
                              <>
                                <span>·</span>
                                <span className="font-semibold text-accent-foreground">
                                  {line.modifiers.map((m) => (isAr ? m.nameAr : m.nameEn)).join('، ')}
                                </span>
                              </>
                            )}
                            {line.lineDiscountMinor > 0 && (
                              <>
                                <span>·</span>
                                <span className="text-accent-foreground">
                                  -{formatMoney(line.lineDiscountMinor, state.config.currency, lang)}
                                </span>
                              </>
                            )}
                            {line.notes && (
                              <>
                                <span>·</span>
                                <span className="truncate text-amber-600 dark:text-amber-400">
                                  {line.notes}
                                </span>
                              </>
                            )}
                          </div>
                        </button>

                        <div className="flex shrink-0 items-center gap-1">
                          <button
                            type="button"
                            onClick={() => updateLineQty(line.productId, -1)}
                            aria-label={`${isAr ? 'إنقاص' : 'Decrease'} ${line.product.nameAr}`}
                            className="flex h-7 w-7 items-center justify-center rounded-lg border border-border bg-card text-foreground transition-transform hover:bg-muted active:scale-95"
                          >
                            <Minus className="h-3.5 w-3.5" />
                          </button>
                          <span className="w-7 text-center font-mono-num text-xs font-bold text-foreground">
                            {line.qty}
                          </span>
                          <button
                            type="button"
                            onClick={() => updateLineQty(line.productId, 1)}
                            aria-label={`${isAr ? 'زيادة' : 'Increase'} ${line.product.nameAr}`}
                            className="flex h-7 w-7 items-center justify-center rounded-lg border border-border bg-card text-foreground transition-transform hover:bg-muted active:scale-95"
                          >
                            <Plus className="h-3.5 w-3.5" />
                          </button>
                        </div>

                        <div className="min-w-[74px] text-end font-mono-num text-[13px] font-bold text-foreground">
                          {formatMoney(lineTotal, state.config.currency, lang)}
                        </div>
                      </div>

                      {isEditing && (
                        <div className="animate-line-pop mt-2.5 space-y-2.5 border-t border-border pt-2.5">
                          {line.product.modifierGroups && line.product.modifierGroups.length > 0 && (
                            <div className="space-y-2">
                              {line.product.modifierGroups.map((grp) => (
                                <div key={grp.id}>
                                  <div className="mb-1 text-[11px] font-semibold text-muted-foreground">
                                    {isAr ? grp.nameAr : grp.nameEn}
                                  </div>
                                  <div className="flex flex-wrap gap-1.5">
                                    {grp.options.map((opt) => {
                                      const active = (line.modifiers ?? []).some(
                                        (m) => m.optionId === opt.id
                                      );
                                      return (
                                        <button
                                          key={opt.id}
                                          type="button"
                                          onClick={() => toggleModifier(grp, opt)}
                                          className={`inline-flex items-center gap-1 rounded-lg border px-2.5 py-1 text-[11px] font-bold transition-colors active:scale-95 ${
                                            active
                                              ? 'border-primary bg-primary text-primary-foreground shadow-2xs'
                                              : 'border-border bg-card text-foreground hover:border-primary/60'
                                          }`}
                                        >
                                          {active && <Check className="h-3 w-3 shrink-0 stroke-[3]" />}
                                          <span>{isAr ? opt.nameAr : opt.nameEn}</span>
                                          {opt.priceDeltaMinor !== 0 && (
                                            <span className="font-mono-num opacity-85">
                                              {opt.priceDeltaMinor > 0 ? '+' : '-'}
                                              {(Math.abs(opt.priceDeltaMinor) / 100).toFixed(
                                                Math.abs(opt.priceDeltaMinor) % 100 === 0 ? 0 : 2
                                              )}
                                            </span>
                                          )}
                                        </button>
                                      );
                                    })}
                                  </div>
                                </div>
                              ))}
                            </div>
                          )}

                          <div className="grid grid-cols-2 gap-2">
                            <input
                              type="number"
                              min="0"
                              max={(unitPrice * line.qty) / 100}
                              step="0.5"
                              placeholder={isAr ? 'خصم السطر' : 'Line discount'}
                              value={line.lineDiscountMinor ? line.lineDiscountMinor / 100 : ''}
                              onChange={(e) => {
                                const maxDisc = unitPrice * line.qty;
                                const rawVal = Math.max(0, Math.round((parseFloat(e.target.value) || 0) * 100));
                                const val = Math.min(rawVal, maxDisc);
                                if (rawVal > maxDisc) {
                                  onNotify(
                                    isAr ? 'خصم السطر لا يمكن أن يتجاوز قيمة الصنف' : 'Line discount cannot exceed line total',
                                    'error'
                                  );
                                }
                                setCart((prev) =>
                                  prev.map((c) =>
                                    c.productId === line.productId
                                      ? { ...c, lineDiscountMinor: val }
                                      : c
                                  )
                                );
                                setSelectedCashTender(null);
                              }}
                              className="h-8 rounded-lg border border-input bg-card px-2 text-xs text-foreground"
                            />
                            <input
                              type="text"
                              placeholder={isAr ? 'ملاحظة للمطبخ (بدون سكر...)' : 'Kitchen note...'}
                              value={line.notes ?? ''}
                              onChange={(e) => {
                                const notes = e.target.value;
                                setCart((prev) =>
                                  prev.map((c) =>
                                    c.productId === line.productId ? { ...c, notes } : c
                                  )
                                );
                              }}
                              className="h-8 rounded-lg border border-input bg-card px-2 text-xs text-foreground"
                            />
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          <div className="no-scrollbar flex items-center justify-between gap-1 overflow-x-auto border-t border-border px-3 py-2">
            <div className="flex shrink-0 items-center gap-1">
              <button
                type="button"
                onClick={() => setShowExtras((v) => !v)}
                className={`inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-lg px-2 py-1.5 text-xs font-bold transition-colors ${
                  showExtras || appliedCouponCode || manualDiscountMinor > 0
                    ? 'bg-accent text-accent-foreground'
                    : 'text-muted-foreground hover:bg-muted hover:text-foreground'
                }`}
              >
                <Tag className="h-3.5 w-3.5 shrink-0" />
                {isAr ? 'خصم / كوبون' : 'Discounts'}
              </button>

              <button
                type="button"
                onClick={() => {
                  const next: InvoiceSubtype = invoiceSubtype === 'B2C' ? 'B2B' : 'B2C';
                  setInvoiceSubtype(next);
                  if (next === 'B2B') setShowExtras(true);
                }}
                className={`inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-lg px-2 py-1.5 text-xs font-bold transition-colors ${
                  invoiceSubtype === 'B2B'
                    ? 'bg-accent text-accent-foreground'
                    : 'text-muted-foreground hover:bg-muted hover:text-foreground'
                }`}
              >
                <Building2 className="h-3.5 w-3.5 shrink-0" />
                {invoiceSubtype}
              </button>

              <button
                type="button"
                disabled={cart.length === 0 || isBusy}
                onClick={handleSaveAsQuotation}
                className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-lg px-2 py-1.5 text-xs font-bold text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-40"
              >
                <FileText className="h-3.5 w-3.5 shrink-0" />
                {isAr ? 'عرض سعر' : 'Quote'}
              </button>
            </div>

            <button
              type="button"
              disabled={cart.length === 0}
              onClick={resetCartState}
              aria-label={isAr ? 'مسح السلة' : 'Clear Cart'}
              className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-lg px-2 py-1.5 text-xs font-bold text-destructive hover:bg-destructive/10 disabled:opacity-35 dark:text-rose-400 dark:hover:bg-rose-500/15"
            >
              <Trash2 className="h-3.5 w-3.5 shrink-0" />
              {isAr ? 'مسح' : 'Clear'}
            </button>
          </div>

          {showExtras && (
            <div className="space-y-2.5 border-t border-border bg-muted/45 px-3.5 py-3 text-xs">
              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className="mb-1 block text-[11px] font-semibold text-muted-foreground">
                    {isAr ? `خصم إضافي (${state.config.currency})` : `Discount (${state.config.currency})`}
                  </label>
                  <input
                    type="number"
                    min="0"
                    max={maxManualDiscountMinor / 100}
                    step="0.5"
                    value={manualDiscountStr}
                    onChange={(e) => {
                      setManualDiscountStr(e.target.value);
                      setSelectedCashTender(null);
                    }}
                    placeholder="0.00"
                    className="h-8 w-full rounded-lg border border-input bg-card px-2.5 text-xs text-foreground"
                  />
                  {manualDiscountExceedsSubtotal && (
                    <p className="mt-1 text-[10px] font-semibold text-amber-600 dark:text-amber-400">
                      {isAr
                        ? `تم تقييد الخصم بالحد الأقصى (${formatMoney(maxManualDiscountMinor, state.config.currency, lang)})`
                        : `Capped at subtotal (${formatMoney(maxManualDiscountMinor, state.config.currency, lang)})`}
                    </p>
                  )}
                </div>
                <div>
                  <label className="mb-1 block text-[11px] font-semibold text-muted-foreground">
                    {isAr ? 'كود الكوبون' : 'Coupon Code'}
                  </label>
                  <div className="flex gap-1">
                    <input
                      value={couponInput}
                      onChange={(e) => setCouponInput(e.target.value)}
                      placeholder={isAr ? 'أدخل الكود' : 'Enter code'}
                      className="h-8 min-w-0 flex-1 rounded-lg border border-input bg-card px-2 text-xs uppercase text-foreground"
                    />
                    <button
                      type="button"
                      onClick={handleApplyCoupon}
                      className="h-8 rounded-lg bg-primary px-2.5 text-[11px] font-bold text-primary-foreground hover:bg-[#9ee22d]"
                    >
                      {isAr ? 'تطبيق' : 'Apply'}
                    </button>
                  </div>
                </div>
              </div>

              {selectedCustomer && selectedCustomer.loyaltyPoints > 0 && (
                <div className="flex items-center justify-between gap-2 rounded-lg border border-border bg-card p-2">
                  <span className="flex items-center gap-1.5 text-[11px] font-medium text-foreground">
                    <Sparkles className="h-3.5 w-3.5 text-amber-500" />
                    {isAr
                      ? `نقاط العميل: ${selectedCustomer.loyaltyPoints} (1 نقطة = ${formatMoney(state.config.loyaltyPointValueMinor, state.config.currency, lang)})`
                      : `Available Points: ${selectedCustomer.loyaltyPoints}`}
                  </span>
                  <input
                    type="number"
                    min="0"
                    max={selectedCustomer.loyaltyPoints}
                    value={redeemPointsStr}
                    onChange={(e) => setRedeemPointsStr(e.target.value)}
                    placeholder={isAr ? 'استبدال' : 'Redeem'}
                    className="h-7 w-20 rounded-md border border-input bg-background px-2 text-xs text-foreground"
                  />
                </div>
              )}

              {invoiceSubtype === 'B2B' && (
                <div className="grid grid-cols-2 gap-2">
                  <input
                    value={buyerName}
                    onChange={(e) => setBuyerName(e.target.value)}
                    placeholder={isAr ? 'اسم المنشأة المشتري' : 'Buyer Company Name'}
                    className="h-8 rounded-lg border border-input bg-card px-2.5 text-xs text-foreground"
                  />
                  <input
                    value={buyerVat}
                    onChange={(e) => setBuyerVat(e.target.value)}
                    placeholder={isAr ? 'الرقم الضريبي (15 رقم)' : 'Buyer VAT Number'}
                    className="h-8 rounded-lg border border-input bg-card px-2.5 font-mono-num text-xs text-foreground"
                  />
                </div>
              )}
            </div>
          )}

          <div className="border-t border-border bg-muted/40 p-3.5">
            <div className="space-y-1 text-xs">
              <div className="flex justify-between text-muted-foreground">
                <span>{isAr ? 'المجموع الفرعي' : 'Subtotal'}</span>
                <span className="font-mono-num">
                  {formatMoney(totals.grossSubtotalMinor, state.config.currency, lang)}
                </span>
              </div>
              {totals.totalDiscountMinor > 0 && (
                <div className="flex justify-between font-semibold text-accent-foreground">
                  <span>
                    {isAr ? 'إجمالي الخصم' : 'Total Discount'}
                    {activeCoupon ? ` (${activeCoupon.code})` : ''}
                  </span>
                  <span className="font-mono-num">
                    -{formatMoney(totals.totalDiscountMinor, state.config.currency, lang)}
                  </span>
                </div>
              )}
              <div className="flex justify-between text-muted-foreground">
                <span>
                  {isAr
                    ? `ضريبة القيمة المضافة (${(state.config.vatBps / 100).toFixed(0)}%)`
                    : `VAT (${(state.config.vatBps / 100).toFixed(0)}%)`}
                </span>
                <span className="font-mono-num">
                  {formatMoney(totals.vatMinor, state.config.currency, lang)}
                </span>
              </div>
              <div className="flex items-baseline justify-between border-t border-border pt-2">
                <span className="text-sm font-bold text-foreground">
                  {isAr ? 'الإجمالي المستحق' : 'Total Due'}
                </span>
                <span
                  data-testid="pos-grand-total"
                  className="font-mono-num text-xl font-bold text-foreground"
                >
                  {formatMoney(totals.grandTotalMinor, state.config.currency, lang)}
                </span>
              </div>
            </div>

            {cashTenders.length > 0 && (
              <div className="no-scrollbar mt-2.5 flex items-center gap-1.5 overflow-x-auto">
                {cashTenders.map((amt) => {
                  const active = selectedCashTender === amt;
                  return (
                    <button
                      key={amt}
                      type="button"
                      onClick={() => setSelectedCashTender(active ? null : amt)}
                      className={`shrink-0 rounded-lg border px-2.5 py-1 font-mono-num text-[11px] font-bold transition-colors ${
                        active
                          ? 'border-primary bg-primary text-primary-foreground'
                          : 'border-border bg-card text-muted-foreground hover:border-secondary/40 hover:text-foreground'
                      }`}
                    >
                      {(amt / 100).toFixed(amt % 100 === 0 ? 0 : 2)}
                    </button>
                  );
                })}
                {selectedCashTender && selectedCashTender > totals.grandTotalMinor && (
                  <span className="ms-auto shrink-0 text-[11px] font-bold text-accent-foreground">
                    {isAr ? 'الباقي: ' : 'Change: '}
                    <span className="font-mono-num">
                      {formatMoney(selectedCashTender - totals.grandTotalMinor, state.config.currency, lang)}
                    </span>
                  </span>
                )}
              </div>
            )}

            <div className="mt-3 grid grid-cols-[1.25fr_1fr] gap-2">
              <button
                type="button"
                disabled={cart.length === 0 || isBusy}
                onClick={() => handleCheckout('CASH')}
                className="flex h-12 items-center justify-center gap-2 rounded-xl bg-primary px-4 text-sm font-bold text-primary-foreground shadow-[0_4px_14px_rgba(175,243,62,0.35)] transition-colors hover:bg-[#9ee22d] active:scale-[0.985] disabled:cursor-not-allowed disabled:opacity-45"
              >
                <Banknote className="h-4 w-4 stroke-[2.3]" />
                <span>{isAr ? 'دفع نقدي' : 'Pay Cash'}</span>
              </button>
              <button
                type="button"
                disabled={cart.length === 0 || isBusy}
                onClick={() => handleCheckout('CARD_MADA')}
                className="flex h-12 items-center justify-center gap-2 rounded-xl bg-secondary px-3 text-sm font-bold text-secondary-foreground shadow-xs transition-colors hover:bg-secondary/90 active:scale-[0.985] disabled:cursor-not-allowed disabled:opacity-45 dark:border dark:border-border dark:hover:bg-muted"
              >
                <CreditCard className="h-4 w-4 stroke-[2.2]" />
                <span>{isAr ? 'مدى / بطاقة' : 'Card'}</span>
              </button>
            </div>

            <div className="mt-2 grid grid-cols-3 gap-1.5">
              <button
                type="button"
                disabled={cart.length === 0 || isBusy}
                onClick={() => handleCheckout('INSTAPAY')}
                className="h-9 rounded-xl border border-border bg-card text-xs font-bold text-foreground hover:bg-muted disabled:opacity-45"
              >
                InstaPay
              </button>
              <button
                type="button"
                disabled={cart.length === 0 || isBusy}
                onClick={openSplitPayment}
                className="inline-flex h-9 items-center justify-center gap-1 rounded-xl border border-border bg-card text-xs font-bold text-foreground hover:bg-muted disabled:opacity-45"
              >
                <SplitSquareVertical className="h-3.5 w-3.5" />
                {isAr ? 'مقسّم' : 'Split'}
              </button>
              <button
                type="button"
                disabled={cart.length === 0 || isBusy}
                onClick={() => handleCheckout('CREDIT')}
                className="h-9 rounded-xl border border-border bg-card text-xs font-bold text-foreground hover:bg-muted disabled:opacity-45"
              >
                {isAr ? 'آجل (ذمم)' : 'Credit'}
              </button>
            </div>
          </div>
        </aside>
      </div>

      {showHeldModal && (
        <div
          className="animate-backdrop-enter fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4"
          onClick={() => setShowHeldModal(false)}
          role="dialog"
          aria-modal="true"
        >
          <div
            className="animate-modal-enter shadow-surface w-full max-w-md rounded-[var(--radius)] border border-border bg-card p-5 text-card-foreground"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b border-border pb-3">
              <h3 className="text-base font-bold text-foreground">
                {isAr ? 'الفواتير المعلّقة' : 'Parked Orders'}
              </h3>
              <button
                type="button"
                onClick={() => setShowHeldModal(false)}
                className="rounded-xl p-1 text-muted-foreground hover:bg-muted"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="mt-4 space-y-2.5">
              {state.heldCarts.length === 0 ? (
                <p className="py-8 text-center text-sm text-muted-foreground">
                  {isAr ? 'لا توجد طلبات معلّقة حالياً' : 'No parked orders'}
                </p>
              ) : (
                state.heldCarts.map((h) => (
                  <div
                    key={h.id}
                    className="flex items-center justify-between rounded-xl border border-border p-3"
                  >
                    <div>
                      <div className="text-sm font-bold text-foreground">{h.label}</div>
                      <div className="text-xs text-muted-foreground">
                        {h.items.length} {isAr ? 'أصناف' : 'lines'} ·{' '}
                        {new Date(h.createdAt).toLocaleTimeString(isAr ? 'ar-SA' : 'en-GB', {
                          hour: '2-digit',
                          minute: '2-digit',
                        })}
                      </div>
                    </div>
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => handleResumeHeld(h.id)}
                      className="rounded-xl bg-primary px-3 py-1.5 text-xs font-bold text-primary-foreground hover:bg-[#9ee22d] disabled:cursor-not-allowed disabled:opacity-45"
                    >
                      {isAr ? 'استرجاع' : 'Resume'}
                    </button>
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      )}

      {showTablesModal && (
        <div
          className="animate-backdrop-enter fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4"
          onClick={() => setShowTablesModal(false)}
          role="dialog"
          aria-modal="true"
        >
          <div
            className="animate-modal-enter shadow-surface w-full max-w-lg rounded-[var(--radius)] border border-border bg-card p-5 text-card-foreground"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b border-border pb-3">
              <h3 className="text-base font-bold text-foreground">
                {isAr ? 'خريطة الطاولات (الصالة)' : 'Floor Plan & Tables'}
              </h3>
              <button
                type="button"
                onClick={() => setShowTablesModal(false)}
                className="rounded-xl p-1 text-muted-foreground hover:bg-muted"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="mt-4 grid grid-cols-2 gap-3 sm:grid-cols-3">
              {state.tables.map((t) => {
                const selected = tableNo === t.number;
                return (
                  <div
                    key={t.id}
                    className={`flex flex-col justify-between rounded-xl border p-3 transition-colors ${
                      selected
                        ? 'border-primary bg-accent ring-1 ring-primary/40'
                        : t.status === 'OCCUPIED'
                          ? 'border-amber-300 bg-amber-50/70 dark:border-amber-800 dark:bg-amber-950/30'
                          : 'border-border bg-card hover:border-secondary/40'
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => {
                        setTableNo(t.number);
                        setOrderType('DINE_IN');
                        setShowTablesModal(false);
                      }}
                      className="flex w-full flex-col items-start text-start"
                    >
                      <div className="flex w-full items-center justify-between">
                        <span className="font-mono-num text-base font-bold text-foreground">
                          {t.number}
                        </span>
                        <span
                          className={`text-[11px] font-bold ${
                            t.status === 'OCCUPIED'
                              ? 'text-amber-700 dark:text-amber-400'
                              : t.status === 'RESERVED'
                                ? 'text-secondary dark:text-slate-300'
                                : 'text-accent-foreground'
                          }`}
                        >
                          {t.status === 'OCCUPIED'
                            ? isAr ? 'مشغولة' : 'Occupied'
                            : t.status === 'RESERVED'
                              ? isAr ? 'محجوزة' : 'Reserved'
                              : isAr ? 'متاحة' : 'Available'}
                        </span>
                      </div>
                      <div className="mt-1 text-xs text-muted-foreground">
                        {t.zone} · {t.seats} {isAr ? 'مقاعد' : 'seats'}
                      </div>
                    </button>
                    <div className="mt-2.5 flex items-center gap-1.5 border-t border-border/60 pt-2">
                      {t.status !== 'AVAILABLE' ? (
                        <button
                          type="button"
                          onClick={async () => {
                            try {
                              const res = await apiPost<{ state: ErpState }>(`/api/tables/${t.id}/status`, { status: 'AVAILABLE' });
                              onStateRefresh(res.state);
                              onNotify(isAr ? `تم تفريغ الطاولة ${t.number}` : `Table ${t.number} cleared`, 'ok');
                            } catch (err) {
                              onNotify(err instanceof Error ? err.message : isAr ? 'تعذر تحديث حالة الطاولة. أعد المحاولة.' : 'Unable to update table. Try again.', 'error');
                            }
                          }}
                          className="w-full rounded-lg border border-border bg-card px-2 py-1 text-[11px] font-semibold text-foreground transition-colors hover:bg-muted"
                        >
                          {isAr ? 'تفريغ الطاولة' : 'Mark Free'}
                        </button>
                      ) : (
                        <button
                          type="button"
                          onClick={async () => {
                            try {
                              const res = await apiPost<{ state: ErpState }>(`/api/tables/${t.id}/status`, { status: 'RESERVED' });
                              onStateRefresh(res.state);
                              onNotify(isAr ? `تم حجز الطاولة ${t.number}` : `Table ${t.number} reserved`, 'ok');
                            } catch (err) {
                              onNotify(err instanceof Error ? err.message : isAr ? 'تعذر حجز الطاولة. أعد المحاولة.' : 'Unable to reserve table. Try again.', 'error');
                            }
                          }}
                          className="w-full rounded-lg border border-border bg-muted/60 px-2 py-1 text-[11px] font-semibold text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                        >
                          {isAr ? 'حجز' : 'Reserve'}
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      )}

      {showSplitModal && (
        <div
          className="animate-backdrop-enter fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4"
          onClick={() => setShowSplitModal(false)}
          role="dialog"
          aria-modal="true"
        >
          <form
            onSubmit={submitSplitPayment}
            className="animate-modal-enter shadow-surface w-full max-w-md rounded-[var(--radius)] border border-border bg-card p-5 text-card-foreground"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b border-border pb-3">
              <h3 className="text-base font-bold text-foreground">
                {isAr ? 'الدفع المقسّم (متعدد الوسائل)' : 'Split Tender Payment'}
              </h3>
              <button
                type="button"
                onClick={() => setShowSplitModal(false)}
                className="rounded-xl p-1 text-muted-foreground hover:bg-muted"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="mt-4 space-y-3">
              <div className="flex justify-between rounded-xl bg-muted p-3 text-sm font-bold">
                <span>{isAr ? 'إجمالي الفاتورة' : 'Invoice Total'}</span>
                <span className="font-mono-num text-accent-foreground">
                  {formatMoney(totals.grandTotalMinor, state.config.currency, lang)}
                </span>
              </div>
              <div>
                <label className="mb-1 block text-xs font-semibold text-muted-foreground">
                  {isAr ? 'نقدي (Cash)' : 'Cash'}
                </label>
                <input
                  type="number"
                  step="0.01"
                  min="0"
                  value={splitCashStr}
                  onChange={(e) => setSplitCashStr(e.target.value)}
                  className="h-10 w-full rounded-xl border border-input bg-background px-3 font-mono-num text-sm text-foreground"
                />
              </div>
              <div>
                <label className="mb-1 block text-xs font-semibold text-muted-foreground">
                  {isAr ? 'بطاقة / مدى (Card)' : 'Card / Mada'}
                </label>
                <input
                  type="number"
                  step="0.01"
                  min="0"
                  value={splitCardStr}
                  onChange={(e) => setSplitCardStr(e.target.value)}
                  className="h-10 w-full rounded-xl border border-input bg-background px-3 font-mono-num text-sm text-foreground"
                />
              </div>
              <div>
                <label className="mb-1 block text-xs font-semibold text-muted-foreground">
                  InstaPay
                </label>
                <input
                  type="number"
                  step="0.01"
                  min="0"
                  value={splitInstapayStr}
                  onChange={(e) => setSplitInstapayStr(e.target.value)}
                  className="h-10 w-full rounded-xl border border-input bg-background px-3 font-mono-num text-sm text-foreground"
                />
              </div>
              <div className="flex items-center justify-between rounded-xl border border-border bg-muted/50 px-3 py-2 text-xs font-bold">
                <span className="text-muted-foreground">
                  {splitDiffMinor < 0
                    ? isAr ? 'المتبقي للسداد' : 'Remaining'
                    : splitDiffMinor > 0
                      ? isAr ? 'الباقي للعميل' : 'Change Due'
                      : isAr ? 'مطابق للإجمالي' : 'Exact Match'}
                </span>
                <span
                  className={`font-mono-num ${
                    splitDiffMinor < 0
                      ? 'text-destructive dark:text-rose-400'
                      : 'text-accent-foreground'
                  }`}
                >
                  {formatMoney(Math.abs(splitDiffMinor), state.config.currency, lang)}
                </span>
              </div>
              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  disabled={isBusy}
                  onClick={() => setShowSplitModal(false)}
                  className="rounded-xl border border-border bg-card px-4 py-2 text-xs font-bold text-foreground disabled:opacity-45"
                >
                  {isAr ? 'إلغاء' : 'Cancel'}
                </button>
                <button
                  type="submit"
                  disabled={isBusy || splitDiffMinor < 0}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-primary px-4 py-2 text-xs font-bold text-primary-foreground hover:bg-[#9ee22d] disabled:cursor-not-allowed disabled:opacity-45"
                >
                  <Check className="h-4 w-4 stroke-[2.5]" />
                  {isAr ? 'اعتماد وإصدار الفاتورة' : 'Confirm & Issue'}
                </button>
              </div>
            </div>
          </form>
        </div>
      )}

      {showQuickCustModal && (
        <div
          className="animate-backdrop-enter fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4"
          onClick={() => setShowQuickCustModal(false)}
          role="dialog"
          aria-modal="true"
        >
          <form
            onSubmit={handleQuickCreateCustomer}
            className="animate-modal-enter shadow-surface w-full max-w-md rounded-[var(--radius)] border border-border bg-card p-5 text-card-foreground"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b border-border pb-3">
              <h3 className="text-base font-bold text-foreground">
                {isAr ? 'إضافة عميل جديد سريع' : 'Quick Add Customer'}
              </h3>
              <button
                type="button"
                onClick={() => setShowQuickCustModal(false)}
                className="rounded-xl p-1 text-muted-foreground hover:bg-muted"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="mt-4 space-y-3">
              <div>
                <label className="mb-1 block text-xs font-semibold text-muted-foreground">
                  {isAr ? 'اسم العميل أو المنشأة *' : 'Customer Name *'}
                </label>
                <input
                  required
                  value={qcName}
                  onChange={(e) => setQcName(e.target.value)}
                  className="h-10 w-full rounded-xl border border-input bg-background px-3 text-sm text-foreground"
                />
              </div>
              <div>
                <label className="mb-1 block text-xs font-semibold text-muted-foreground">
                  {isAr ? 'رقم الجوال *' : 'Phone Number *'}
                </label>
                <input
                  required
                  value={qcPhone}
                  onChange={(e) => setQcPhone(e.target.value)}
                  className="h-10 w-full rounded-xl border border-input bg-background px-3 font-mono-num text-sm text-foreground"
                />
              </div>
              <div>
                <label className="mb-1 block text-xs font-semibold text-muted-foreground">
                  {isAr ? 'الرقم الضريبي (اختياري لـ B2B)' : 'VAT Number (Optional)'}
                </label>
                <input
                  value={qcVat}
                  onChange={(e) => setQcVat(e.target.value)}
                  className="h-10 w-full rounded-xl border border-input bg-background px-3 font-mono-num text-sm text-foreground"
                />
              </div>
              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setShowQuickCustModal(false)}
                  className="rounded-xl border border-border bg-card px-4 py-2 text-xs font-bold text-foreground"
                >
                  {isAr ? 'إلغاء' : 'Cancel'}
                </button>
                <button
                  type="submit"
                  disabled={isBusy}
                  className="rounded-xl bg-primary px-4 py-2 text-xs font-bold text-primary-foreground hover:bg-[#9ee22d] disabled:cursor-not-allowed disabled:opacity-45"
                >
                  {isAr ? 'حفظ وربط بالفاتورة' : 'Save & Attach'}
                </button>
              </div>
            </div>
          </form>
        </div>
      )}

      <TransactionSuccessOverlay
        invoice={completedSale?.invoice ?? null}
        changeDueMinor={completedSale?.changeMinor ?? 0}
        config={state.config}
        lang={lang}
        onViewReceipt={(inv) => {
          setCompletedSale(null);
          onStateRefresh(state, inv);
        }}
        onNewSale={() => {
          setCompletedSale(null);
          if (focusTimerRef.current !== null) window.clearTimeout(focusTimerRef.current);
          focusTimerRef.current = window.setTimeout(() => {
            focusTimerRef.current = null;
            searchRef.current?.focus();
          }, 40);
        }}
      />
    </div>
  );
};
