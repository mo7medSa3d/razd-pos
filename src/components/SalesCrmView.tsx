import React, { useMemo, useRef, useState } from 'react';
import {
  Search,
  Eye,
  RotateCcw,
  FileCheck,
  UserPlus,
  Wallet,
  X,
  Download,
  Upload,
} from 'lucide-react';
import type { ErpState, Invoice, PaymentMethod, StaffUser } from '../types/erp';
import { formatMoney } from '../lib/erpEngine';
import { downloadCsv, parseCsv } from '../lib/exportCsv';
import { apiPost } from '../lib/api';

interface SalesCrmViewProps {
  state: ErpState;
  activeUser: StaffUser;
  lang: 'ar' | 'en';
  onViewInvoice: (invoice: Invoice) => void;
  onStateRefresh: (nextState: ErpState, invoice?: Invoice) => void;
  onNotify: (msg: string, tone?: 'ok' | 'error') => void;
}

export const SalesCrmView: React.FC<SalesCrmViewProps> = ({
  state,
  activeUser,
  lang,
  onViewInvoice,
  onStateRefresh,
  onNotify,
}) => {
  const isAr = lang === 'ar';
  const custCsvRef = useRef<HTMLInputElement>(null);
  const [subTab, setSubTab] = useState<'invoices' | 'quotations' | 'customers'>('invoices');
  const [search, setSearch] = useState('');
  const [docFilter, setDocFilter] = useState<'ALL' | 'INVOICE' | 'CREDIT_NOTE' | 'B2B'>('ALL');
  const [busyKey, setBusyKey] = useState<string | null>(null);

  const [returnTarget, setReturnTarget] = useState<Invoice | null>(null);
  const [returnReason, setReturnReason] = useState('');
  const [returnMethod, setReturnMethod] = useState<PaymentMethod>('CASH');

  const [showCustModal, setShowCustModal] = useState(false);
  const [custName, setCustName] = useState('');
  const [custPhone, setCustPhone] = useState('');
  const [custVat, setCustVat] = useState('');
  const [custLimitStr, setCustLimitStr] = useState('1000');

  const [debtTargetId, setDebtTargetId] = useState<string | null>(null);
  const [debtPayStr, setDebtPayStr] = useState('');

  const returnedInvoiceIds = useMemo(() => {
    return new Set(
      state.invoices
        .filter((i) => i.docType === 'CREDIT_NOTE' && i.origInvoiceId)
        .map((i) => i.origInvoiceId!)
    );
  }, [state.invoices]);

  const filteredInvoices = useMemo(() => {
    const q = search.trim().toLowerCase();
    return state.invoices.filter((inv) => {
      if (docFilter === 'INVOICE' && inv.docType !== 'INVOICE') return false;
      if (docFilter === 'CREDIT_NOTE' && inv.docType !== 'CREDIT_NOTE') return false;
      if (docFilter === 'B2B' && inv.invoiceSubtype !== 'B2B') return false;
      if (!q) return true;
      return (
        inv.invoiceNumber.toLowerCase().includes(q) ||
        (inv.customerName ?? '').toLowerCase().includes(q) ||
        inv.cashierName.toLowerCase().includes(q)
      );
    });
  }, [state.invoices, search, docFilter]);

  const handleIssueReturn = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busyKey || !returnTarget) return;
    if (returnTarget.docType === 'CREDIT_NOTE' || returnedInvoiceIds.has(returnTarget.id)) {
      onNotify(isAr ? 'تم إصدار إشعار دائن لهذه الفاتورة مسبقاً. اختر فاتورة أخرى.' : 'Credit note already issued for this invoice. Select a different invoice.', 'error');
      setReturnTarget(null);
      return;
    }
    const reason = returnReason.trim();
    if (!reason) {
      onNotify(isAr ? 'أدخل سبب الإرجاع' : 'Enter a return reason', 'error');
      return;
    }

    setBusyKey('return');
    try {
      const res = await apiPost<{ creditNote: Invoice; state: ErpState }>(
        `/api/invoices/${returnTarget.id}/credit-note`,
        {
          reason,
          refundMethod: returnMethod,
          userId: activeUser.id,
        }
      );
      setReturnTarget(null);
      setReturnReason('');
      onStateRefresh(res.state, res.creditNote);
      onNotify(
        isAr
          ? `تم إصدار إشعار دائن ${res.creditNote.invoiceNumber} وإعادة الكميات للمخزون`
          : `Credit note ${res.creditNote.invoiceNumber} issued & stock restored`,
        'ok'
      );
    } catch (err) {
      onNotify(err instanceof Error ? err.message : isAr ? 'تعذر إصدار الإشعار الدائن. حاول مرة أخرى.' : 'Could not issue credit note. Try again.', 'error');
    } finally {
      setBusyKey(null);
    }
  };

  const handleConvertQuote = async (quoteId: string) => {
    if (busyKey) return;
    setBusyKey(`quote-${quoteId}`);
    try {
      const res = await apiPost<{ invoice: Invoice; state: ErpState }>(
        `/api/quotations/${quoteId}/convert`,
        { userId: activeUser.id, method: 'CARD_MADA' }
      );
      onStateRefresh(res.state, res.invoice);
      onNotify(
        isAr
          ? `تم تحويل عرض السعر إلى فاتورة ضريبية ${res.invoice.invoiceNumber}`
          : `Quotation converted to invoice ${res.invoice.invoiceNumber}`,
        'ok'
      );
    } catch (err) {
      onNotify(err instanceof Error ? err.message : isAr ? 'تعذر تحويل عرض السعر. حاول مرة أخرى.' : 'Could not convert quotation. Try again.', 'error');
    } finally {
      setBusyKey(null);
    }
  };

  const handleCreateCustomer = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busyKey) return;
    const name = custName.trim();
    const phone = custPhone.trim();
    const vatNumber = custVat.trim();
    const limit = custLimitStr.trim() === '' ? 0 : Number(custLimitStr);

    if (!name || !phone) {
      onNotify(isAr ? 'الاسم ورقم الجوال مطلوبان' : 'Customer name and phone are required', 'error');
      return;
    }
    if (!Number.isFinite(limit) || limit < 0) {
      onNotify(isAr ? 'أدخل حداً ائتمانياً صالحاً (0 أو أكبر)' : 'Enter a valid credit limit (0 or higher)', 'error');
      return;
    }

    setBusyKey('customer');
    try {
      const res = await apiPost<{ state: ErpState }>('/api/customers', {
        name,
        phone,
        vatNumber,
        creditLimitMinor: Math.round(limit * 100),
      });
      setShowCustModal(false);
      setCustName('');
      setCustPhone('');
      setCustVat('');
      setCustLimitStr('1000');
      onStateRefresh(res.state);
      onNotify(isAr ? 'تم حفظ بيانات العميل بنجاح' : 'Customer saved', 'ok');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : isAr ? 'تعذر حفظ بيانات العميل. حاول مرة أخرى.' : 'Could not save customer. Try again.', 'error');
    } finally {
      setBusyKey(null);
    }
  };

  const debtCustomer = useMemo(
    () => (debtTargetId ? state.customers.find((c) => c.id === debtTargetId) : undefined),
    [state.customers, debtTargetId]
  );

  const handleCollectDebt = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busyKey || !debtTargetId) return;
    const target = debtCustomer;
    const amount = Number(debtPayStr);
    const amountMinor = Math.round(amount * 100);
    if (!target || !Number.isFinite(amount) || amountMinor <= 0 || amountMinor > target.creditBalanceMinor) {
      onNotify(
        isAr ? 'أدخل مبلغ تحصيل أكبر من صفر ولا يتجاوز المديونية' : 'Enter an amount above 0 up to the outstanding balance',
        'error'
      );
      return;
    }

    setBusyKey('debt');
    try {
      const res = await apiPost<{ state: ErpState }>(`/api/customers/${debtTargetId}/pay-debt`, {
        amountMinor,
      });
      setDebtTargetId(null);
      setDebtPayStr('');
      onStateRefresh(res.state);
      onNotify(
        isAr ? 'تم تحصيل الدفعة وترحيل القيد المحاسبي تلقائياً' : 'Debt payment recorded & posted to GL',
        'ok'
      );
    } catch (err) {
      onNotify(err instanceof Error ? err.message : isAr ? 'تعذر تسجيل الدفعة. حاول مرة أخرى.' : 'Could not record payment. Try again.', 'error');
    } finally {
      setBusyKey(null);
    }
  };

  return (
    <div className="flex h-full flex-col overflow-hidden bg-background">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border bg-card px-5 py-3 lg:px-6">
        <div className="flex min-w-0 max-w-full flex-wrap items-center gap-3">
          <h1 className="shrink-0 text-base font-bold text-foreground sm:text-lg">
            {isAr ? 'المبيعات والعملاء' : 'Sales & CRM'}
          </h1>
          <div className="no-scrollbar flex max-w-full items-center gap-1 overflow-x-auto rounded-xl border border-border bg-muted p-1">
            {(
              [
                { id: 'invoices', label: isAr ? `الفواتير (${state.invoices.length})` : `Invoices (${state.invoices.length})` },
                { id: 'quotations', label: isAr ? `عروض الأسعار (${state.quotations.length})` : `Quotations (${state.quotations.length})` },
                { id: 'customers', label: isAr ? `العملاء (${state.customers.length})` : `Customers (${state.customers.length})` },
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

        <div className="flex items-center gap-2">
          {subTab === 'customers' && (
            <>
              <input
                ref={custCsvRef}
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
                    const hasHeader = first.some((c) => c.includes('name') || c.includes('الاسم') || c.includes('phone'));
                    const dataRows = hasHeader ? grid.slice(1) : grid;
                    const rows = dataRows
                      .filter((r) => r.length >= 2)
                      .map((r) => ({
                        name: r[0],
                        phone: r[1],
                        vatNumber: r[2] || undefined,
                        creditLimitMinor: Math.round((Number.parseFloat(r[3] || '0') || 0) * 100),
                      }));
                    const res = await apiPost<{ added: number; skipped: number; state: ErpState }>(
                      '/api/customers/import',
                      { rows }
                    );
                    onStateRefresh(res.state);
                    onNotify(
                      isAr
                        ? `تم استيراد ${res.added} عميل (تم تخطي ${res.skipped})`
                        : `Imported ${res.added} customers (${res.skipped} skipped)`,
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
                onClick={() => custCsvRef.current?.click()}
                title={isAr ? 'الأعمدة: name, phone, vatNumber, creditLimit' : 'Columns: name, phone, vatNumber, creditLimit'}
                className="inline-flex h-9 items-center gap-1.5 rounded-xl border border-border bg-card px-3 text-xs font-semibold text-foreground transition-colors hover:bg-muted"
              >
                <Upload strokeWidth={2.1} className="h-3.5 w-3.5" />
                {isAr ? 'استيراد CSV' : 'Import CSV'}
              </button>
            </>
          )}
          <button
            type="button"
            onClick={() => {
              const dateTag = new Date().toISOString().slice(0, 10);
              if (subTab === 'customers') {
                if (state.customers.length === 0) {
                  onNotify(isAr ? 'لا يوجد عملاء لتصديرهم. أضف عميلاً أولاً.' : 'No customers to export. Add a customer first.', 'error');
                  return;
                }
                downloadCsv(
                  `razd-customers-${dateTag}.csv`,
                  ['الاسم', 'الجوال', 'الرقم الضريبي', 'النقاط', 'الزيارات', 'إجمالي المشتريات', 'الذمم المدينة'],
                  state.customers.map((c) => [
                    c.name,
                    c.phone,
                    c.vatNumber,
                    c.loyaltyPoints,
                    c.visitsCount,
                    (c.totalSpentMinor / 100).toFixed(2),
                    (c.creditBalanceMinor / 100).toFixed(2),
                  ])
                );
              } else if (subTab === 'quotations') {
                if (state.quotations.length === 0) {
                  onNotify(isAr ? 'لا توجد عروض أسعار لتصديرها. أنشئ عرض سعر أولاً.' : 'No quotations to export. Create a quotation first.', 'error');
                  return;
                }
                downloadCsv(
                  `razd-quotations-${dateTag}.csv`,
                  ['رقم العرض', 'العميل', 'الحالة', 'المجموع الفرعي', 'الخصم', 'الضريبة', 'الإجمالي'],
                  state.quotations.map((q) => [
                    q.quoteNumber,
                    q.customerName,
                    q.status,
                    (q.subtotalMinor / 100).toFixed(2),
                    (q.discountMinor / 100).toFixed(2),
                    (q.vatMinor / 100).toFixed(2),
                    (q.totalMinor / 100).toFixed(2),
                  ])
                );
              } else {
                if (state.invoices.length === 0) {
                  onNotify(isAr ? 'لا توجد فواتير لتصديرها. سجّل فاتورة أولاً.' : 'No invoices to export. Record a sale first.', 'error');
                  return;
                }
                downloadCsv(
                  `razd-invoices-${dateTag}.csv`,
                  ['رقم المستند', 'النوع', 'التاريخ', 'الكاشير', 'العميل', 'المجموع الفرعي', 'الخصم', 'الضريبة', 'الإجمالي', 'الحالة الضريبية'],
                  state.invoices.map((i) => [
                    i.invoiceNumber,
                    i.docType,
                    i.createdAt,
                    i.cashierName,
                    i.customerName || 'عميل نقدي',
                    (i.subtotalMinor / 100).toFixed(2),
                    (i.discountMinor / 100).toFixed(2),
                    (i.vatMinor / 100).toFixed(2),
                    (i.totalMinor / 100).toFixed(2),
                    i.taxStatus,
                  ])
                );
              }
              onNotify(isAr ? 'تم تصدير البيانات بصيغة Excel CSV بنجاح' : 'Exported CSV successfully', 'ok');
            }}
            className="inline-flex h-9 items-center gap-1.5 rounded-xl border border-border bg-card px-3 text-xs font-semibold text-foreground transition-colors hover:bg-muted"
          >
            <Download strokeWidth={2.1} className="h-3.5 w-3.5" />
            {isAr ? 'تصدير CSV' : 'Export CSV'}
          </button>
          {subTab === 'customers' && (
            <button
              type="button"
              onClick={() => setShowCustModal(true)}
              className="inline-flex h-9 items-center gap-1.5 rounded-xl bg-primary px-3.5 text-xs font-bold text-primary-foreground shadow-2xs transition-colors hover:bg-[#9ee22d] active:scale-[0.98]"
            >
              <UserPlus strokeWidth={2.2} className="h-3.5 w-3.5" />
              {isAr ? 'إضافة عميل جديد' : 'Add Customer'}
            </button>
          )}
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto p-4 lg:p-6">
        <div className="w-full space-y-5">
          {subTab === 'invoices' && (
            <>
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="relative w-full max-w-sm">
                  <Search strokeWidth={2.1} className="pointer-events-none absolute top-1/2 start-3 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
                  <input
                    type="search"
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                    placeholder={isAr ? 'ابحث برقم الفاتورة أو اسم العميل...' : 'Search invoice # or customer...'}
                    className="h-10 w-full rounded-xl border border-input bg-card ps-9 pe-3 text-sm text-foreground placeholder:text-muted-foreground"
                  />
                </div>
                <div className="no-scrollbar flex max-w-full items-center gap-1 overflow-x-auto rounded-xl border border-border bg-card p-1">
                  {(
                    [
                      { id: 'ALL', label: isAr ? 'الكل' : 'All' },
                      { id: 'INVOICE', label: isAr ? 'فواتير بيع' : 'Sales' },
                      { id: 'CREDIT_NOTE', label: isAr ? 'مرتجعات' : 'Returns' },
                      { id: 'B2B', label: 'B2B' },
                    ] as const
                  ).map((f) => (
                    <button
                      key={f.id}
                      type="button"
                      onClick={() => setDocFilter(f.id)}
                      className={`shrink-0 whitespace-nowrap rounded-lg px-3 py-1 text-xs font-bold transition-colors ${
                        docFilter === f.id
                          ? 'bg-secondary text-secondary-foreground'
                          : 'text-muted-foreground hover:text-foreground'
                      }`}
                    >
                      {f.label}
                    </button>
                  ))}
                </div>
              </div>

              <div className="overflow-hidden rounded-[var(--radius)] border border-border bg-card shadow-surface">
                <div className="overflow-x-auto">
                  <table className="w-full min-w-[700px] text-sm">
                    <thead>
                      <tr className="border-b border-border bg-muted/45 text-xs text-muted-foreground">
                        <th className="whitespace-nowrap px-4 py-3 text-start font-semibold">{isAr ? 'رقم المستند' : 'Document #'}</th>
                        <th className="whitespace-nowrap px-4 py-3 text-start font-semibold">{isAr ? 'النوع' : 'Type'}</th>
                        <th className="whitespace-nowrap px-4 py-3 text-start font-semibold">{isAr ? 'العميل' : 'Customer'}</th>
                        <th className="whitespace-nowrap px-4 py-3 text-start font-semibold">{isAr ? 'الحالة الضريبية' : 'Tax Status'}</th>
                        <th className="whitespace-nowrap px-4 py-3 text-end font-semibold">{isAr ? 'الضريبة' : 'VAT'}</th>
                        <th className="whitespace-nowrap px-4 py-3 text-end font-semibold">{isAr ? 'الإجمالي' : 'Total'}</th>
                        <th className="whitespace-nowrap px-4 py-3 text-end font-semibold">{isAr ? 'إجراءات' : 'Actions'}</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-border">
                      {filteredInvoices.length === 0 && (
                        <tr>
                          <td colSpan={7} className="px-4 py-10 text-center text-xs text-muted-foreground">
                            {search.trim() || docFilter !== 'ALL'
                              ? isAr
                                ? 'لا توجد فواتير مطابقة لمعايير البحث أو التصفية'
                                : 'No invoices match the current search or filter'
                              : isAr
                                ? 'لا توجد فواتير مسجلة حالياً'
                                : 'No invoices recorded yet'}
                            {(search.trim() || docFilter !== 'ALL') && (
                              <button
                                type="button"
                                onClick={() => {
                                  setSearch('');
                                  setDocFilter('ALL');
                                }}
                                className="ms-2 font-bold text-primary underline"
                              >
                                {isAr ? 'إعادة تعيين' : 'Reset filters'}
                              </button>
                            )}
                          </td>
                        </tr>
                      )}
                      {filteredInvoices.map((inv) => {
                        const isReturn = inv.docType === 'CREDIT_NOTE';
                        const isAlreadyReturned = returnedInvoiceIds.has(inv.id);
                        return (
                          <tr key={inv.id} className="transition-colors hover:bg-accent/40">
                            <td className="px-4 py-3">
                              <div className="font-mono-num font-bold text-foreground">
                                {inv.invoiceNumber}
                              </div>
                              <div className="text-[11px] text-muted-foreground">
                                {new Date(inv.createdAt).toLocaleString(isAr ? 'ar-SA' : 'en-GB', {
                                  dateStyle: 'short',
                                  timeStyle: 'short',
                                })}
                              </div>
                            </td>
                            <td className="px-4 py-3 text-xs">
                              <span
                                className={
                                  isReturn
                                    ? 'font-bold text-destructive dark:text-rose-400'
                                    : 'font-medium text-foreground/85'
                                }
                              >
                                {isReturn
                                  ? isAr
                                    ? 'إشعار دائن (مرتجع)'
                                    : 'Credit Note'
                                  : `${isAr ? 'فاتورة' : 'Invoice'} ${inv.invoiceSubtype}`}
                              </span>
                            </td>
                            <td className="px-4 py-3 text-foreground/85">
                              {inv.customerName || (isAr ? 'عميل نقدي' : 'Walk-in')}
                            </td>
                            <td className="px-4 py-3 text-xs">
                              <span
                                className={
                                  inv.taxStatus === 'SUBMITTED'
                                    ? 'font-bold text-accent-foreground'
                                    : 'font-bold text-amber-600 dark:text-amber-400'
                                }
                              >
                                {inv.taxStatus === 'SUBMITTED'
                                  ? isAr
                                    ? 'مُبلّغة'
                                    : 'Reported'
                                  : isAr
                                    ? 'بانتظار الإرسال'
                                    : 'Queued'}
                              </span>
                            </td>
                            <td className="px-4 py-3 text-end font-mono-num text-xs text-muted-foreground">
                              {formatMoney(inv.vatMinor, state.config.currency, lang)}
                            </td>
                            <td className="px-4 py-3 text-end font-mono-num font-bold text-foreground">
                              {isReturn ? '-' : ''}
                              {formatMoney(inv.totalMinor, state.config.currency, lang)}
                            </td>
                            <td className="px-4 py-3 text-end">
                              <div className="inline-flex items-center gap-1.5">
                                <button
                                  type="button"
                                  onClick={() => onViewInvoice(inv)}
                                  className="inline-flex items-center gap-1 rounded-lg border border-border px-2.5 py-1 text-xs font-semibold text-foreground hover:bg-muted"
                                >
                                  <Eye strokeWidth={2.1} className="h-3.5 w-3.5" />
                                  {isAr ? 'معاينة' : 'View'}
                                </button>
                                {!isReturn && !isAlreadyReturned && (
                                  <button
                                    type="button"
                                    onClick={() => {
                                      setReturnTarget(inv);
                                      setReturnReason('');
                                      setReturnMethod(inv.payments[0]?.method ?? 'CASH');
                                    }}
                                    className="inline-flex items-center gap-1 rounded-lg border border-destructive/30 px-2.5 py-1 text-xs font-semibold text-destructive hover:bg-destructive/10 dark:border-rose-500/35 dark:text-rose-400 dark:hover:bg-rose-500/15"
                                  >
                                    <RotateCcw strokeWidth={2.1} className="h-3.5 w-3.5" />
                                    {isAr ? 'مرتجع' : 'Return'}
                                  </button>
                                )}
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

          {subTab === 'quotations' && (
            <div className="overflow-hidden rounded-[var(--radius)] border border-border bg-card shadow-surface">
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="border-b border-border bg-muted/45 text-xs text-muted-foreground">
                      <th className="px-4 py-3 text-start font-semibold">{isAr ? 'رقم العرض' : 'Quote #'}</th>
                      <th className="px-4 py-3 text-start font-semibold">{isAr ? 'العميل' : 'Customer'}</th>
                      <th className="px-4 py-3 text-start font-semibold">{isAr ? 'الأصناف' : 'Items'}</th>
                      <th className="px-4 py-3 text-start font-semibold">{isAr ? 'الحالة' : 'Status'}</th>
                      <th className="px-4 py-3 text-end font-semibold">{isAr ? 'الإجمالي' : 'Total'}</th>
                      <th className="px-4 py-3 text-end font-semibold">{isAr ? 'إجراء' : 'Action'}</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border">
                    {state.quotations.length === 0 && (
                      <tr>
                        <td colSpan={6} className="px-4 py-10 text-center text-xs text-muted-foreground">
                          {isAr ? 'لا توجد عروض أسعار حالياً' : 'No quotations yet'}
                        </td>
                      </tr>
                    )}
                    {state.quotations.map((q) => (
                      <tr key={q.id} className="transition-colors hover:bg-accent/40">
                        <td className="px-4 py-3 font-mono-num font-bold text-foreground">
                          {q.quoteNumber}
                        </td>
                        <td className="px-4 py-3 text-foreground/85">{q.customerName}</td>
                        <td className="px-4 py-3 text-xs text-muted-foreground">
                          {q.items.map((i) => `${i.nameAr} ×${i.qty}`).join(' · ')}
                        </td>
                        <td className="px-4 py-3 text-xs font-bold">
                          <span
                            className={
                              q.status === 'CONVERTED'
                                ? 'text-accent-foreground'
                                : 'text-foreground'
                            }
                          >
                            {q.status === 'CONVERTED'
                              ? isAr
                                ? 'تم التحويل لفاتورة'
                                : 'Converted'
                              : isAr
                                ? 'مرسل ومفتوح'
                                : 'Open Quote'}
                          </span>
                        </td>
                        <td className="px-4 py-3 text-end font-mono-num font-bold text-foreground">
                          {formatMoney(q.totalMinor, state.config.currency, lang)}
                        </td>
                        <td className="px-4 py-3 text-end">
                          {q.status !== 'CONVERTED' && (
                            <button
                              type="button"
                              disabled={busyKey !== null}
                              onClick={() => handleConvertQuote(q.id)}
                              className="inline-flex items-center gap-1.5 rounded-xl bg-primary px-3 py-1.5 text-xs font-bold text-primary-foreground shadow-2xs transition-colors hover:bg-[#9ee22d] disabled:opacity-50"
                            >
                              <FileCheck strokeWidth={2.2} className="h-3.5 w-3.5" />
                              {isAr ? 'تحويل لفاتورة' : 'Convert to Invoice'}
                            </button>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {subTab === 'customers' && (
            <div className="overflow-hidden rounded-[var(--radius)] border border-border bg-card shadow-surface">
              <div className="overflow-x-auto">
                <table className="w-full min-w-[640px] text-sm">
                  <thead>
                    <tr className="border-b border-border bg-muted/45 text-xs text-muted-foreground">
                      <th className="px-4 py-3 text-start font-semibold">{isAr ? 'العميل' : 'Customer'}</th>
                      <th className="px-4 py-3 text-start font-semibold">{isAr ? 'الجوال / الضريبي' : 'Phone / VAT'}</th>
                      <th className="px-4 py-3 text-end font-semibold">{isAr ? 'نقاط الولاء' : 'Loyalty Pts'}</th>
                      <th className="px-4 py-3 text-end font-semibold">{isAr ? 'إجمالي المشتريات' : 'Lifetime Spend'}</th>
                      <th className="px-4 py-3 text-end font-semibold">{isAr ? 'الرصيد الآجل (الذمم)' : 'Credit Balance'}</th>
                      <th className="px-4 py-3 text-end font-semibold">{isAr ? 'إجراء' : 'Action'}</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border">
                    {state.customers.length === 0 && (
                      <tr>
                        <td colSpan={6} className="px-4 py-10 text-center text-xs text-muted-foreground">
                          {isAr ? 'لا يوجد عملاء مسجلون حالياً' : 'No customers registered yet'}
                        </td>
                      </tr>
                    )}
                    {state.customers.map((c) => (
                      <tr key={c.id} className="transition-colors hover:bg-accent/40">
                        <td className="px-4 py-3">
                          <div className="font-semibold text-foreground">{c.name}</div>
                          <div className="text-[11px] text-muted-foreground">
                            {c.visitsCount} {isAr ? 'زيارة' : 'visits'}
                          </div>
                        </td>
                        <td className="px-4 py-3 font-mono-num text-xs text-muted-foreground">
                          <div>{c.phone}</div>
                          {c.vatNumber && <div className="opacity-80">VAT: {c.vatNumber}</div>}
                        </td>
                        <td className="px-4 py-3 text-end font-mono-num font-bold text-accent-foreground">
                          {c.loyaltyPoints}
                        </td>
                        <td className="px-4 py-3 text-end font-mono-num text-foreground/85">
                          {formatMoney(c.totalSpentMinor, state.config.currency, lang)}
                        </td>
                        <td className="px-4 py-3 text-end">
                          <span
                            className={`font-mono-num font-bold ${
                              c.creditBalanceMinor > 0
                                ? 'text-amber-600 dark:text-amber-400'
                                : 'text-muted-foreground'
                            }`}
                          >
                            {formatMoney(c.creditBalanceMinor, state.config.currency, lang)}
                          </span>
                        </td>
                        <td className="px-4 py-3 text-end">
                          {c.creditBalanceMinor > 0 && (
                            <button
                              type="button"
                              onClick={() => {
                                setDebtTargetId(c.id);
                                setDebtPayStr((c.creditBalanceMinor / 100).toFixed(2));
                              }}
                              className="inline-flex items-center gap-1 rounded-xl bg-primary px-3 py-1.5 text-xs font-bold text-primary-foreground shadow-2xs transition-colors hover:bg-[#9ee22d]"
                            >
                              <Wallet strokeWidth={2.2} className="h-3.5 w-3.5" />
                              {isAr ? 'تحصيل دفعة' : 'Collect Debt'}
                            </button>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>
      </div>

      {returnTarget && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4"
          onClick={() => setReturnTarget(null)}
          role="dialog"
          aria-modal="true"
        >
          <form
            onSubmit={handleIssueReturn}
            className="w-full max-w-md rounded-[var(--radius)] border border-border bg-popover p-5 shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b border-border pb-3">
              <h3 className="text-base font-bold text-popover-foreground">
                {isAr
                  ? `إصدار مرتجع للفاتورة ${returnTarget.invoiceNumber}`
                  : `Credit Note for ${returnTarget.invoiceNumber}`}
              </h3>
              <button
                type="button"
                onClick={() => setReturnTarget(null)}
                className="rounded-lg p-1 text-muted-foreground hover:bg-muted"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="mt-4 space-y-3">
              <p className="text-xs leading-relaxed text-muted-foreground">
                {isAr
                  ? 'سيتم إعادة الأصناف تلقائياً إلى المخزون، وعكس قيد الإيراد والضريبة في دفتر الأستاذ العام، وإصدار إشعار دائن متوافق مع ZATCA.'
                  : 'Stock will be restored automatically, revenue & VAT reversed in the General Ledger, and a compliant Credit Note issued.'}
              </p>
              <div>
                <label className="mb-1 block text-xs font-semibold text-muted-foreground">
                  {isAr ? 'سبب الإرجاع *' : 'Return Reason *'}
                </label>
                <input
                  required
                  value={returnReason}
                  onChange={(e) => setReturnReason(e.target.value)}
                  placeholder={isAr ? 'تبديل صنف / إلغاء طلب العميل' : 'Customer requested refund'}
                  className="h-10 w-full rounded-xl border border-input bg-card px-3 text-sm text-foreground"
                />
              </div>
              <div>
                <label className="mb-1 block text-xs font-semibold text-muted-foreground">
                  {isAr ? 'طريقة استرداد المبلغ' : 'Refund Method'}
                </label>
                <select
                  value={returnMethod}
                  onChange={(e) => setReturnMethod(e.target.value as PaymentMethod)}
                  className="h-10 w-full rounded-xl border border-input bg-card px-3 text-sm text-foreground"
                >
                  <option value="CASH">{isAr ? 'نقدي من الصندوق' : 'Cash'}</option>
                  <option value="CARD_MADA">{isAr ? 'استرداد للبطاقة / مدى' : 'Card / Mada'}</option>
                  <option value="INSTAPAY">InstaPay</option>
                  <option value="CREDIT">{isAr ? 'خصم من رصيد العميل الآجل' : 'Credit Balance'}</option>
                </select>
              </div>
              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setReturnTarget(null)}
                  className="rounded-xl border border-border px-4 py-2 text-xs font-semibold text-foreground hover:bg-muted"
                >
                  {isAr ? 'إلغاء' : 'Cancel'}
                </button>
                <button
                  type="submit"
                  disabled={busyKey !== null}
                  className="rounded-xl bg-destructive px-4 py-2 text-xs font-bold text-destructive-foreground hover:opacity-90 disabled:opacity-50"
                >
                  {isAr ? 'تأكيد وإصدار إشعار دائن' : 'Confirm Credit Note'}
                </button>
              </div>
            </div>
          </form>
        </div>
      )}

      {showCustModal && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4"
          onClick={() => setShowCustModal(false)}
          role="dialog"
          aria-modal="true"
        >
          <form
            onSubmit={handleCreateCustomer}
            className="w-full max-w-md rounded-[var(--radius)] border border-border bg-popover p-5 shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b border-border pb-3">
              <h3 className="text-base font-bold text-popover-foreground">
                {isAr ? 'تسجيل عميل جديد' : 'New Customer'}
              </h3>
              <button
                type="button"
                onClick={() => setShowCustModal(false)}
                className="rounded-lg p-1 text-muted-foreground hover:bg-muted"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="mt-4 space-y-3">
              <div>
                <label className="mb-1 block text-xs font-semibold text-muted-foreground">
                  {isAr ? 'الاسم *' : 'Name *'}
                </label>
                <input
                  required
                  value={custName}
                  onChange={(e) => setCustName(e.target.value)}
                  className="h-10 w-full rounded-xl border border-input bg-card px-3 text-sm text-foreground"
                />
              </div>
              <div>
                <label className="mb-1 block text-xs font-semibold text-muted-foreground">
                  {isAr ? 'رقم الجوال *' : 'Phone *'}
                </label>
                <input
                  required
                  value={custPhone}
                  onChange={(e) => setCustPhone(e.target.value)}
                  className="h-10 w-full rounded-xl border border-input bg-card px-3 font-mono-num text-sm text-foreground"
                />
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="mb-1 block text-xs font-semibold text-muted-foreground">
                    {isAr ? 'الرقم الضريبي' : 'VAT Number'}
                  </label>
                  <input
                    value={custVat}
                    onChange={(e) => setCustVat(e.target.value)}
                    className="h-10 w-full rounded-xl border border-input bg-card px-3 font-mono-num text-sm text-foreground"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-xs font-semibold text-muted-foreground">
                    {isAr ? 'الحد الائتماني' : 'Credit Limit'}
                  </label>
                  <input
                    type="number"
                    min="0"
                    value={custLimitStr}
                    onChange={(e) => setCustLimitStr(e.target.value)}
                    className="h-10 w-full rounded-xl border border-input bg-card px-3 font-mono-num text-sm text-foreground"
                  />
                </div>
              </div>
              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setShowCustModal(false)}
                  className="rounded-xl border border-border px-4 py-2 text-xs font-semibold text-foreground hover:bg-muted"
                >
                  {isAr ? 'إلغاء' : 'Cancel'}
                </button>
                <button
                  type="submit"
                  disabled={busyKey !== null}
                  className="rounded-xl bg-primary px-4 py-2 text-xs font-bold text-primary-foreground shadow-2xs hover:bg-[#9ee22d] disabled:opacity-50"
                >
                  {isAr ? 'حفظ العميل' : 'Save Customer'}
                </button>
              </div>
            </div>
          </form>
        </div>
      )}

      {debtCustomer && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4"
          onClick={() => setDebtTargetId(null)}
          role="dialog"
          aria-modal="true"
        >
          <form
            onSubmit={handleCollectDebt}
            className="w-full max-w-md rounded-[var(--radius)] border border-border bg-popover p-5 shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b border-border pb-3">
              <h3 className="text-base font-bold text-popover-foreground">
                {isAr ? `تحصيل دفعة · ${debtCustomer.name}` : `Collect Debt · ${debtCustomer.name}`}
              </h3>
              <button
                type="button"
                onClick={() => setDebtTargetId(null)}
                className="rounded-lg p-1 text-muted-foreground hover:bg-muted"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="mt-4 space-y-3">
              <div className="flex justify-between rounded-xl bg-muted p-3 text-xs">
                <span className="text-muted-foreground">{isAr ? 'المديونية الحالية' : 'Outstanding Balance'}</span>
                <span className="font-mono-num font-bold text-amber-600 dark:text-amber-400">
                  {formatMoney(debtCustomer.creditBalanceMinor, state.config.currency, lang)}
                </span>
              </div>
              <div>
                <label className="mb-1 block text-xs font-semibold text-muted-foreground">
                  {isAr ? `المبلغ المحصّل (${state.config.currency})` : `Amount Collected (${state.config.currency})`}
                </label>
                <input
                  required
                  type="number"
                  step="0.01"
                  min="0.01"
                  max={debtCustomer.creditBalanceMinor / 100}
                  value={debtPayStr}
                  onChange={(e) => setDebtPayStr(e.target.value)}
                  className="h-10 w-full rounded-xl border border-input bg-card px-3 font-mono-num text-sm text-foreground"
                />
              </div>
              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setDebtTargetId(null)}
                  className="rounded-xl border border-border px-4 py-2 text-xs font-semibold text-foreground hover:bg-muted"
                >
                  {isAr ? 'إلغاء' : 'Cancel'}
                </button>
                <button
                  type="submit"
                  disabled={busyKey !== null}
                  className="rounded-xl bg-primary px-4 py-2 text-xs font-bold text-primary-foreground shadow-2xs hover:bg-[#9ee22d] disabled:opacity-50"
                >
                  {isAr ? 'اعتماد التحصيل' : 'Confirm Collection'}
                </button>
              </div>
            </div>
          </form>
        </div>
      )}
    </div>
  );
};
