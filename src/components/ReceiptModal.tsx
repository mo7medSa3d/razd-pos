import React, { useEffect, useRef, useState } from 'react';
import { Printer, X, RotateCcw, FileText, Receipt } from 'lucide-react';
import type { Invoice, TerminalConfig } from '../types/erp';
import { formatMoney } from '../lib/erpEngine';
import { apiPost } from '../lib/api';
import { QrCodeSvg } from './QrCodeSvg';
import { LifecycleBar } from './LifecycleBar';

interface ReceiptModalProps {
  invoice: Invoice | null;
  config: TerminalConfig;
  lang: 'ar' | 'en';
  alreadyReturned?: boolean;
  onClose: () => void;
  onRequestReturn?: (invoice: Invoice) => void;
}

const METHOD_LABELS: Record<string, { ar: string; en: string }> = {
  CASH: { ar: 'نقدي', en: 'Cash' },
  CARD_MADA: { ar: 'بطاقة / مدى', en: 'Card / Mada' },
  INSTAPAY: { ar: 'InstaPay / تحويل', en: 'InstaPay' },
  CREDIT: { ar: 'آجل (ذمم)', en: 'Credit (AR)' },
};

const DELIVERY_CHANNEL_LABELS: Record<string, { ar: string; en: string }> = {
  DIRECT: { ar: 'توصيل مباشر', en: 'Direct' },
  JAHEZ: { ar: 'جاهز (Jahez)', en: 'Jahez' },
  HUNGERSTATION: { ar: 'هنقرستيشن', en: 'HungerStation' },
  KEETA: { ar: 'كيتا (Keeta)', en: 'Keeta' },
};

export const ReceiptModal: React.FC<ReceiptModalProps> = ({
  invoice,
  config,
  lang,
  alreadyReturned,
  onClose,
  onRequestReturn,
}) => {
  const [format, setFormat] = useState<'thermal' | 'a4'>('thermal');
  const [isReturning, setIsReturning] = useState(false);
  const [thermalPrinting, setThermalPrinting] = useState(false);
  const [thermalMsg, setThermalMsg] = useState<string | null>(null);
  const returningRef = useRef(false);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!invoice) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !returningRef.current) {
        e.preventDefault();
        onCloseRef.current();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [invoice?.id]);

  if (!invoice) return null;

  const handleRequestReturn = async () => {
    if (!onRequestReturn || returningRef.current) return;
    returningRef.current = true;
    setIsReturning(true);
    try {
      await Promise.resolve(onRequestReturn(invoice));
    } finally {
      returningRef.current = false;
      setIsReturning(false);
    }
  };

  const isAr = lang === 'ar';
  const isCreditNote = invoice.docType === 'CREDIT_NOTE';
  const vatPct = (config.vatBps / 100).toFixed(0);
  const formattedDate = new Date(invoice.createdAt).toLocaleString(isAr ? 'ar-SA' : 'en-GB', {
    dateStyle: 'medium',
    timeStyle: 'short',
  });

  const handleThermalPrint = async () => {
    if (!invoice || thermalPrinting) return;
    setThermalPrinting(true);
    setThermalMsg(null);
    try {
      await apiPost('/api/print/receipt', { invoiceId: invoice.id });
      setThermalMsg(isAr ? 'تم الإرسال للطابعة الحرارية' : 'Sent to thermal printer');
    } catch (err) {
      setThermalMsg(err instanceof Error ? err.message : isAr ? 'فشل الاتصال بالطابعة' : 'Printer failed');
    } finally {
      setThermalPrinting(false);
    }
  };

  return (
    <div
      className="animate-backdrop-enter fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4"
      onClick={() => {
        if (!returningRef.current) onClose();
      }}
      role="dialog"
      aria-modal="true"
      aria-label={isAr ? 'معاينة الفاتورة' : 'Invoice Preview'}
    >
      <div
        className="animate-modal-enter shadow-surface flex max-h-[92vh] w-full max-w-2xl flex-col overflow-hidden rounded-[var(--radius)] border border-border bg-card text-card-foreground"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border px-5 py-3.5 print:hidden">
          <div className="flex flex-wrap items-center gap-3">
            <h2 className="text-base font-bold text-foreground">
              {isCreditNote
                ? isAr
                  ? `إشعار دائن ${invoice.invoiceNumber}`
                  : `Credit Note ${invoice.invoiceNumber}`
                : isAr
                  ? `فاتورة ضريبية ${invoice.invoiceNumber}`
                  : `Tax Invoice ${invoice.invoiceNumber}`}
            </h2>
            <div className="flex items-center rounded-xl border border-border bg-muted p-0.5">
              <button
                type="button"
                onClick={() => setFormat('thermal')}
                className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-xs font-bold transition-colors ${
                  format === 'thermal'
                    ? 'bg-primary text-primary-foreground shadow-2xs'
                    : 'text-muted-foreground hover:text-foreground'
                }`}
              >
                <Receipt className="h-3.5 w-3.5" />
                {isAr ? 'حراري 80mm' : 'Thermal 80mm'}
              </button>
              <button
                type="button"
                onClick={() => setFormat('a4')}
                className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-xs font-bold transition-colors ${
                  format === 'a4'
                    ? 'bg-primary text-primary-foreground shadow-2xs'
                    : 'text-muted-foreground hover:text-foreground'
                }`}
              >
                <FileText className="h-3.5 w-3.5" />
                {isAr ? 'ضريبية A4' : 'Tax A4'}
              </button>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            aria-label={isAr ? 'إغلاق' : 'Close'}
            className="flex h-8 w-8 items-center justify-center rounded-xl text-muted-foreground hover:bg-muted hover:text-foreground"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="border-b border-border bg-muted/40 px-5 py-2 print:hidden">
          <LifecycleBar
            compact
            stages={
              isCreditNote
                ? [
                    { id: 'orig', label: isAr ? 'فاتورة أصلية' : 'Original', status: 'done' },
                    { id: 'cn', label: isAr ? 'إشعار دائن (مرتجع)' : 'Credit Note', status: 'danger' },
                    { id: 'gl', label: isAr ? 'عكس القيد والمخزون' : 'GL & Stock Reversed', status: 'done' },
                  ]
                : [
                    { id: 'issued', label: isAr ? 'صادرة ومُحصّلة' : 'Paid & Issued', status: 'done' },
                    { id: 'gl', label: isAr ? 'مُرحّلة للأستاذ العام' : 'Posted to GL', status: 'done' },
                    {
                      id: 'tax',
                      label:
                        invoice.taxStatus === 'SUBMITTED'
                          ? isAr
                            ? 'معتمدة بـ ZATCA'
                            : 'ZATCA Cleared'
                          : isAr
                            ? 'جاهزة للربط الضريبي'
                            : 'Queued for Tax',
                      status: invoice.taxStatus === 'SUBMITTED' ? 'done' : 'current',
                    },
                    ...(alreadyReturned
                      ? [{ id: 'ret', label: isAr ? 'مرتجعة بإشعار دائن' : 'Returned', status: 'danger' as const }]
                      : []),
                  ]
            }
          />
        </div>

        <div className="flex-1 overflow-y-auto bg-muted p-4 print:overflow-visible print:bg-white print:p-0">
          <div
            id="printable-document"
            className={`mx-auto rounded-lg border border-slate-200 bg-white text-slate-900 shadow-xs ${
              format === 'thermal'
                ? 'max-w-[360px] p-4 print:max-w-[80mm] print:p-2'
                : 'max-w-[680px] p-7 print:max-w-full print:p-4'
            }`}
          >
            <div className="border-b border-dashed border-slate-300 pb-3 text-center">
              <div className="text-lg font-bold tracking-tight text-slate-900">
                {config.sellerName}
              </div>
              <div className="mt-0.5 text-xs text-slate-500">
                {config.branchName} · {config.country === 'KSA' ? 'ZATCA Phase 2' : 'ETA e-Receipt'}
              </div>
              <div className="mt-1 font-mono-num text-xs text-slate-600">
                {isAr ? 'الرقم الضريبي: ' : 'VAT No: '}
                {config.vatNumber}
              </div>
              <div className="mt-2.5 text-sm font-bold text-slate-900">
                {isCreditNote
                  ? isAr
                    ? 'إشعار دائن (مرتجع فاتورة ضريبية)'
                    : 'Tax Credit Note'
                  : invoice.invoiceSubtype === 'B2B'
                    ? isAr
                      ? 'فاتورة ضريبية (B2B)'
                      : 'Standard Tax Invoice (B2B)'
                    : isAr
                      ? 'فاتورة ضريبية مبسطة (B2C)'
                      : 'Simplified Tax Invoice (B2C)'}
              </div>
            </div>

            <div className="grid grid-cols-2 gap-y-1.5 border-b border-dashed border-slate-300 py-3 text-xs">
              <div className="text-slate-500">{isAr ? 'رقم الفاتورة' : 'Invoice #'}</div>
              <div className="text-end font-mono-num font-semibold">{invoice.invoiceNumber}</div>
              <div className="text-slate-500">{isAr ? 'التاريخ والوقت' : 'Date & Time'}</div>
              <div className="text-end font-medium">{formattedDate}</div>
              <div className="text-slate-500">{isAr ? 'الكاشير' : 'Cashier'}</div>
              <div className="text-end font-medium">{invoice.cashierName}</div>
              {(invoice.customerName || invoice.buyerName) && (
                <>
                  <div className="text-slate-500">{isAr ? 'العميل' : 'Customer'}</div>
                  <div className="text-end font-medium">{invoice.buyerName || invoice.customerName}</div>
                </>
              )}
              {invoice.buyerVat && (
                <>
                  <div className="text-slate-500">{isAr ? 'الرقم الضريبي للمشتري' : 'Buyer VAT'}</div>
                  <div className="text-end font-mono-num">{invoice.buyerVat}</div>
                </>
              )}
              {invoice.deliveryChannel && (
                <>
                  <div className="text-slate-500">{isAr ? 'قناة التوصيل' : 'Delivery Channel'}</div>
                  <div className="text-end font-semibold text-[#166534]">
                    {DELIVERY_CHANNEL_LABELS[invoice.deliveryChannel]?.[lang] ?? invoice.deliveryChannel}
                    {invoice.deliveryRef ? ` #${invoice.deliveryRef}` : ''}
                  </div>
                </>
              )}
              {invoice.reason && (
                <>
                  <div className="text-slate-500">{isAr ? 'سبب المرتجع' : 'Return Reason'}</div>
                  <div className="text-end font-medium text-rose-700">{invoice.reason}</div>
                </>
              )}
            </div>

            <table className="my-3 w-full text-xs">
              <thead>
                <tr className="border-b border-slate-200 text-slate-500">
                  <th className="py-1.5 text-start font-semibold">{isAr ? 'الصنف' : 'Item'}</th>
                  <th className="py-1.5 text-center font-semibold">{isAr ? 'الكمية' : 'Qty'}</th>
                  <th className="py-1.5 text-end font-semibold">{isAr ? 'الإجمالي' : 'Total'}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-dotted divide-slate-200">
                {invoice.items.map((item, idx) => (
                  <tr key={`${item.productId}-${idx}`}>
                    <td className="py-2 pe-2">
                      <div className="font-semibold text-slate-900">
                        {isAr ? item.nameAr : item.nameEn}
                      </div>
                      {item.modifiers && item.modifiers.length > 0 && (
                        <div className="text-[11px] font-semibold text-[#166534]">
                          + {item.modifiers.map((m) => (isAr ? m.nameAr : m.nameEn)).join(' · ')}
                        </div>
                      )}
                      <div className="font-mono-num text-[11px] text-slate-500">
                        {formatMoney(item.unitPriceMinor, config.currency, lang)}
                        {item.lineDiscountMinor > 0
                          ? ` (-${formatMoney(item.lineDiscountMinor, config.currency, lang)})`
                          : ''}
                      </div>
                    </td>
                    <td className="py-2 text-center font-mono-num font-semibold">{item.qty}</td>
                    <td className="py-2 text-end font-mono-num font-semibold">
                      {formatMoney(item.lineTotalMinor, config.currency, lang)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>

            <div className="break-inside-avoid space-y-1.5 border-t border-dashed border-slate-300 pt-3 text-xs">
              <div className="flex justify-between text-slate-600">
                <span>{isAr ? 'المجموع الفرعي' : 'Subtotal'}</span>
                <span className="font-mono-num">
                  {formatMoney(invoice.subtotalMinor, config.currency, lang)}
                </span>
              </div>
              {invoice.discountMinor > 0 && (
                <div className="flex justify-between text-emerald-700">
                  <span>{isAr ? 'الخصم' : 'Discount'}</span>
                  <span className="font-mono-num">
                    -{formatMoney(invoice.discountMinor, config.currency, lang)}
                  </span>
                </div>
              )}
              <div className="flex justify-between text-slate-600">
                <span>
                  {isAr ? `ضريبة القيمة المضافة (${vatPct}%)` : `VAT (${vatPct}%)`}
                </span>
                <span className="font-mono-num">
                  {formatMoney(invoice.vatMinor, config.currency, lang)}
                </span>
              </div>
              <div className="flex justify-between border-t border-slate-300 pt-2 text-base font-bold text-slate-900">
                <span>{isAr ? 'الإجمالي المستحق' : 'Grand Total'}</span>
                <span className="font-mono-num">
                  {formatMoney(invoice.totalMinor, config.currency, lang)}
                </span>
              </div>
            </div>

            <div className="mt-3 border-t border-dashed border-slate-300 pt-2.5 text-xs text-slate-600">
              {invoice.payments.map((p, idx) => (
                <div key={idx} className="flex justify-between">
                  <span>{METHOD_LABELS[p.method]?.[lang] ?? p.method}</span>
                  <span className="font-mono-num font-medium">
                    {formatMoney(p.amountMinor, config.currency, lang)}
                  </span>
                </div>
              ))}
            </div>

            <div className="mt-4 flex break-inside-avoid flex-col items-center gap-2 border-t border-dashed border-slate-300 pt-3.5 text-center">
              <div className="inline-flex rounded-md border border-slate-300 bg-white p-2.5 shadow-2xs print:border-slate-400 print:shadow-none">
                <QrCodeSvg
                  value={invoice.qrCodeBase64}
                  size={format === 'a4' ? 152 : 140}
                  className="block [shape-rendering:crispEdges]"
                />
              </div>
              <div className="text-[11px] font-medium text-slate-600">
                ICV #{invoice.icv} · {invoice.taxStatus === 'SUBMITTED' ? (isAr ? 'مُبلّغة ضريبياً' : 'Reported') : (isAr ? 'جاهزة للربط الضريبي' : 'Queued for Tax Sync')}
              </div>
              {config.receiptFooter && (
                <div className="text-xs font-medium text-slate-800">{config.receiptFooter}</div>
              )}
            </div>
          </div>
        </div>

        <div className="flex items-center justify-between gap-3 border-t border-border px-5 py-3.5 print:hidden">
          <div>
            {!isCreditNote && onRequestReturn && !alreadyReturned && (
              <button
                type="button"
                disabled={isReturning}
                onClick={handleRequestReturn}
                className="inline-flex items-center gap-2 rounded-xl border border-destructive/30 bg-destructive/10 px-3.5 py-2 text-xs font-bold text-destructive hover:bg-destructive/15 disabled:cursor-not-allowed disabled:opacity-50 dark:border-rose-500/35 dark:bg-rose-500/15 dark:text-rose-400"
              >
                <RotateCcw className="h-3.5 w-3.5" />
                {isReturning
                  ? isAr
                    ? 'جارٍ إصدار المرتجع...'
                    : 'Issuing Credit Note...'
                  : isAr
                    ? 'إصدار مرتجع (إشعار دائن)'
                    : 'Issue Credit Note'}
              </button>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2.5">
            {thermalMsg && <span className="text-xs font-semibold text-muted-foreground">{thermalMsg}</span>}
            <button
              type="button"
              onClick={onClose}
              className="rounded-xl border border-border bg-card px-4 py-2 text-xs font-bold text-foreground hover:bg-muted"
            >
              {isAr ? 'إغلاق' : 'Close'}
            </button>
            {config.printerIp?.trim() && (
              <button
                type="button"
                disabled={thermalPrinting}
                onClick={handleThermalPrint}
                className="inline-flex items-center gap-2 rounded-xl border border-primary/40 bg-accent px-4 py-2 text-xs font-bold text-accent-foreground hover:bg-primary hover:text-primary-foreground disabled:opacity-50"
              >
                <Printer className="h-3.5 w-3.5 stroke-[2.3]" />
                {thermalPrinting
                  ? isAr
                    ? 'جاري الإرسال...'
                    : 'Sending...'
                  : isAr
                    ? 'طباعة صامتة (9100)'
                    : 'Silent ESC/POS'}
              </button>
            )}
            <button
              type="button"
              onClick={() => window.print()}
              className="inline-flex items-center gap-2 rounded-xl bg-primary px-4 py-2 text-xs font-bold text-primary-foreground shadow-xs hover:bg-[#9ee22d]"
            >
              <Printer className="h-3.5 w-3.5 stroke-[2.3]" />
              {isAr ? 'طباعة الفاتورة' : 'Print Invoice'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
