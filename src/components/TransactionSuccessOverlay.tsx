import React, { useEffect, useRef } from 'react';
import {
  Printer,
  PlusCircle,
  CheckCircle2,
  Receipt,
  PackageCheck,
  BookOpenCheck,
  ChefHat,
  Banknote,
  CreditCard,
  Smartphone,
  SplitSquareVertical,
  Clock,
  X,
} from 'lucide-react';
import type { Invoice, TerminalConfig } from '../types/erp';
import { formatMoney } from '../lib/erpEngine';

interface TransactionSuccessOverlayProps {
  invoice: Invoice | null;
  changeDueMinor: number;
  config: TerminalConfig;
  lang: 'ar' | 'en';
  onViewReceipt: (inv: Invoice) => void;
  onNewSale: () => void;
}

export function playRegisterSuccessChime(): () => void {
  try {
    if (typeof window === 'undefined') return () => {};
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return () => {};
    const AudioCtx =
      window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return () => {};
    const ctx = new AudioCtx();
    const now = ctx.currentTime;

    const notes = [
      { freq: 880, start: 0, dur: 0.14 },
      { freq: 1318.5, start: 0.09, dur: 0.24 },
    ];
    for (const n of notes) {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(n.freq, now + n.start);
      gain.gain.setValueAtTime(0.0001, now + n.start);
      gain.gain.exponentialRampToValueAtTime(0.06, now + n.start + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + n.start + n.dur);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now + n.start);
      osc.stop(now + n.start + n.dur + 0.02);
    }
    const timer = window.setTimeout(() => {
      if (ctx.state !== 'closed') ctx.close().catch(() => {});
    }, 500);
    return () => {
      window.clearTimeout(timer);
      if (ctx.state !== 'closed') ctx.close().catch(() => {});
    };
  } catch {
    // Ignore browser autoplay restrictions; confirmation audio is optional
    return () => {};
  }
}

export const TransactionSuccessOverlay: React.FC<TransactionSuccessOverlayProps> = ({
  invoice,
  changeDueMinor,
  config,
  lang,
  onViewReceipt,
  onNewSale,
}) => {
  const isAr = lang === 'ar';
  const onNewSaleRef = useRef(onNewSale);
  onNewSaleRef.current = onNewSale;

  const invoiceId = invoice?.id ?? null;

  useEffect(() => {
    if (!invoiceId) return;
    const stopChime = playRegisterSuccessChime();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onNewSaleRef.current();
        return;
      }
      if (e.key === 'Enter' || e.key === ' ') {
        const tag = (e.target as HTMLElement | null)?.tagName;
        if (tag === 'BUTTON' || tag === 'A' || tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
          return;
        }
        e.preventDefault();
        onNewSaleRef.current();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => {
      stopChime();
      window.removeEventListener('keydown', onKey);
    };
  }, [invoiceId]);

  if (!invoice) return null;

  const primaryMethod = invoice.payments.length > 1 ? 'SPLIT' : invoice.payments[0]?.method ?? 'CASH';
  const methodMeta: Record<string, { labelAr: string; labelEn: string; icon: React.ReactNode }> = {
    CASH: { labelAr: 'دفع نقدي', labelEn: 'Cash Payment', icon: <Banknote className="h-4 w-4" /> },
    CARD_MADA: { labelAr: 'مدى / بطاقة', labelEn: 'Card / Mada', icon: <CreditCard className="h-4 w-4" /> },
    INSTAPAY: { labelAr: 'InstaPay', labelEn: 'InstaPay', icon: <Smartphone className="h-4 w-4" /> },
    CREDIT: { labelAr: 'آجل (ذمم عملاء)', labelEn: 'Account Credit', icon: <Clock className="h-4 w-4" /> },
    SPLIT: { labelAr: 'دفع مقسّم', labelEn: 'Split Tender', icon: <SplitSquareVertical className="h-4 w-4" /> },
  };
  const m = methodMeta[primaryMethod] ?? methodMeta.CASH;

  const lifecycleEvents = [
    {
      icon: Receipt,
      title: isAr ? `إصدار فاتورة ZATCA (${invoice.invoiceNumber})` : `ZATCA Invoice Issued (${invoice.invoiceNumber})`,
      sub: isAr ? 'توليد رمز QR TLV وتوقيع التسلسل ICV' : 'TLV QR encoded & ICV sequenced',
      delay: '120ms',
    },
    {
      icon: PackageCheck,
      title: isAr ? 'خصم المخزون والمواد الخام (BOM)' : 'Inventory & BOM Ingredients Deducted',
      sub: isAr
        ? `تحديث أرصدة ${invoice.items.length} أصناف ومكوناتها لحظياً`
        : `Updated ${invoice.items.length} product(s) & recipe stock`,
      delay: '220ms',
    },
    {
      icon: BookOpenCheck,
      title: isAr ? 'ترحيل القيد المحاسبي المزدوج (GL)' : 'Double-Entry GL Journal Posted',
      sub: isAr ? 'متوازن 100%: إيرادات + ضريبة + تكلفة البضاعة' : '100% balanced: Revenue, VAT & COGS',
      delay: '320ms',
    },
    {
      icon: ChefHat,
      title: isAr ? 'توجيه فوري لشاشة المطبخ والعميل' : 'Dispatched to Kitchen KDS & Display',
      sub: invoice.deliveryChannel
        ? isAr
          ? `قناة التوصيل: ${invoice.deliveryChannel}${invoice.deliveryRef ? ` #${invoice.deliveryRef}` : ''}`
          : `Delivery: ${invoice.deliveryChannel}${invoice.deliveryRef ? ` #${invoice.deliveryRef}` : ''}`
        : isAr
          ? 'تحديث عداد الطلبات الحية ونقاط الولاء'
          : 'Live KDS ticket & loyalty synced',
      delay: '420ms',
    },
  ];

  return (
    <div
      className="animate-backdrop-enter fixed inset-0 z-50 flex items-center justify-center bg-slate-950/75 p-4"
      role="dialog"
      aria-modal="true"
      aria-label={isAr ? 'تمت المعاملة بنجاح' : 'Transaction Completed'}
    >
      <div className="animate-modal-enter shadow-surface relative w-full max-w-md overflow-hidden rounded-[var(--radius)] border border-border bg-card text-card-foreground">
        <button
          type="button"
          onClick={onNewSale}
          aria-label={isAr ? 'إغلاق' : 'Close'}
          className="absolute top-3.5 end-3.5 flex h-8 w-8 items-center justify-center rounded-xl text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
        >
          <X className="h-4 w-4" />
        </button>

        <div className="flex flex-col items-center border-b border-border bg-gradient-to-b from-accent to-card px-6 pt-7 pb-5 text-center">
          <div className="relative flex h-16 w-16 items-center justify-center">
            <span
              aria-hidden="true"
              className="animate-ripple-ring absolute inset-0 rounded-full border-2 border-primary"
            />
            <span className="flex h-15 w-15 items-center justify-center rounded-full bg-primary shadow-[0_6px_22px_rgba(175,243,62,0.45)]">
              <svg viewBox="0 0 56 56" className="h-14 w-14" aria-hidden="true">
                <circle
                  cx="28"
                  cy="28"
                  r="24"
                  fill="none"
                  stroke="#000000"
                  strokeOpacity="0.18"
                  strokeWidth="2.5"
                  strokeLinecap="round"
                  className="animate-check-circle"
                />
                <path
                  d="M17 28.5L24.5 36L39.5 21"
                  fill="none"
                  stroke="#000000"
                  strokeWidth="4"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  className="animate-check-mark"
                />
              </svg>
            </span>
          </div>

          <h2 className="mt-3.5 text-lg font-extrabold text-foreground">
            {isAr ? 'تم إتمام البيع بنجاح' : 'Payment Confirmed'}
          </h2>
          <div className="mt-1 inline-flex items-center gap-1.5 text-xs font-semibold text-muted-foreground">
            <span className="text-accent-foreground">{m.icon}</span>
            <span>{isAr ? m.labelAr : m.labelEn}</span>
            <span aria-hidden="true">·</span>
            <span className="font-mono-num font-bold text-foreground">
              {invoice.invoiceNumber}
            </span>
          </div>

          <div className="font-mono-num mt-3 text-3xl font-extrabold tracking-tight text-foreground">
            {formatMoney(invoice.totalMinor, config.currency, lang)}
          </div>

          {changeDueMinor > 0 && (
            <div className="mt-3 flex items-center gap-2 rounded-xl border border-primary/50 bg-accent px-3.5 py-1.5 text-xs font-bold text-accent-foreground">
              <span>{isAr ? 'الباقي المستحق للعميل:' : 'Change Due:'}</span>
              <span className="font-mono-num text-sm">
                {formatMoney(changeDueMinor, config.currency, lang)}
              </span>
            </div>
          )}
        </div>

        <div className="space-y-2.5 px-6 py-4">
          <div className="text-[11px] font-bold text-muted-foreground">
            {isAr ? 'العمليات المنفّذة تلقائياً في النظام' : 'Automated ERP Lifecycle Actions'}
          </div>
          {lifecycleEvents.map((ev, idx) => {
            const Icon = ev.icon;
            return (
              <div
                key={idx}
                style={{ animationDelay: ev.delay }}
                className="animate-step-reveal flex items-start gap-3 rounded-xl border border-border bg-muted/45 px-3 py-2.5"
              >
                <span className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-border bg-card text-foreground">
                  <Icon className="h-3.5 w-3.5 stroke-[2.2]" />
                </span>
                <div className="min-w-0 flex-1">
                  <div className="truncate text-xs font-bold text-foreground">
                    {ev.title}
                  </div>
                  <div className="truncate text-[11px] text-muted-foreground">{ev.sub}</div>
                </div>
                <CheckCircle2 className="mt-1 h-4 w-4 shrink-0 text-[#22c55e] dark:text-primary" />
              </div>
            );
          })}
        </div>

        <div className="grid grid-cols-2 gap-2.5 border-t border-border bg-muted/40 p-4">
          <button
            type="button"
            onClick={() => onViewReceipt(invoice)}
            className="inline-flex h-11 items-center justify-center gap-2 rounded-xl border border-border bg-card px-4 text-xs font-bold text-foreground transition-all hover:border-primary/60 hover:bg-accent hover:text-accent-foreground active:scale-[0.98]"
          >
            <Printer className="h-4 w-4 stroke-[2.2]" />
            {isAr ? 'طباعة الفاتورة' : 'Print Receipt'}
          </button>
          <button
            type="button"
            onClick={onNewSale}
            className="inline-flex h-11 items-center justify-center gap-2 rounded-xl bg-primary px-4 text-xs font-extrabold text-primary-foreground shadow-[0_3px_12px_rgba(175,243,62,0.35)] transition-all hover:bg-[#9ee22d] active:scale-[0.98]"
          >
            <PlusCircle className="h-4 w-4 stroke-[2.3]" />
            {isAr ? 'عملية بيع جديدة' : 'New Sale'}
          </button>
        </div>
      </div>
    </div>
  );
};
