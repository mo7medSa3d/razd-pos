import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ChefHat, Monitor, CheckCircle2, Clock, Flame, BellRing, CheckCheck, ExternalLink, Minimize2 } from 'lucide-react';
import type { CustomerDisplayState, ErpState, KdsOrder, KdsStatus } from '../types/erp';
import { formatMoney } from '../lib/erpEngine';
import { QrCodeSvg } from './QrCodeSvg';
import { apiPost, apiRequest, type BootstrapResponse } from '../lib/api';
import { LifecycleBar } from './LifecycleBar';
import { RazdLogoMark } from './OdooIcons';
import { localizeActiveBranch, localizeItemName, localizeSellerName } from '../lib/i18n';
import { playKdsAlert } from '../lib/sound';

interface LiveScreensViewProps {
  state: ErpState;
  lang: 'ar' | 'en';
  initialScreen?: 'kds' | 'customer';
  standalone?: boolean;
  onExitStandalone?: () => void;
  onStateRefresh: (nextState: ErpState) => void;
  onNotify: (msg: string, tone?: 'ok' | 'error') => void;
}

export const LiveScreensView: React.FC<LiveScreensViewProps> = ({
  state,
  lang,
  initialScreen = 'kds',
  standalone = false,
  onExitStandalone,
  onStateRefresh,
  onNotify,
}) => {
  const isAr = lang === 'ar';
  const [screen, setScreen] = useState<'kds' | 'customer'>(initialScreen);
  const [stationFilter, setStationFilter] = useState<'ALL' | 'KITCHEN' | 'BAR'>('ALL');
  const [showServed, setShowServed] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [bumpingIds, setBumpingIds] = useState<Record<string, boolean>>({});
  const [liveDisplayOverride, setLiveDisplayOverride] = useState<Partial<CustomerDisplayState> | null>(null);
  const prevNewCountRef = useRef<number | null>(null);

  useEffect(() => {
    setScreen(initialScreen);
  }, [initialScreen]);

  useEffect(() => {
    setLiveDisplayOverride(null);
  }, [state.customerDisplay.updatedAt, state.customerDisplay.mode]);

  useEffect(() => {
    if (typeof BroadcastChannel === 'undefined') return;
    const bc = new BroadcastChannel('razd_live_display');
    bc.onmessage = (ev) => {
      const data = ev.data as { type?: string; payload?: Partial<CustomerDisplayState> } | null;
      if (!data) return;
      if (data.type === 'CUSTOMER_DISPLAY' && data.payload) {
        setLiveDisplayOverride(data.payload);
      } else if (data.type === 'CHECKOUT_DONE') {
        setLiveDisplayOverride(null);
        apiRequest<BootstrapResponse>('/api/bootstrap')
          .then((res) => onStateRefresh(res.state))
          .catch(() => {});
      }
    };
    return () => bc.close();
  }, [onStateRefresh]);

  useEffect(() => {
    const id = window.setInterval(() => {
      apiRequest<BootstrapResponse>('/api/bootstrap')
        .then((res) => onStateRefresh(res.state))
        .catch(() => {});
    }, 4500);
    return () => window.clearInterval(id);
  }, [onStateRefresh]);

  const visibleOrders = useMemo(() => {
    return state.kdsOrders.filter((ord) => {
      if (!showServed && ord.status === 'SERVED') return false;
      if (stationFilter === 'ALL') return true;
      return ord.items.some((i) => i.station === stationFilter);
    });
  }, [state.kdsOrders, stationFilter, showServed]);

  const { newOrders, prepOrders, readyOrders } = useMemo(() => {
    const nextNew: KdsOrder[] = [];
    const nextPrep: KdsOrder[] = [];
    const nextReady: KdsOrder[] = [];
    for (const ord of visibleOrders) {
      if (ord.status === 'NEW') nextNew.push(ord);
      else if (ord.status === 'PREPARING') nextPrep.push(ord);
      else if (ord.status === 'READY' || (showServed && ord.status === 'SERVED')) nextReady.push(ord);
    }
    return { newOrders: nextNew, prepOrders: nextPrep, readyOrders: nextReady };
  }, [visibleOrders, showServed]);

  useEffect(() => {
    if (prevNewCountRef.current !== null && newOrders.length > prevNewCountRef.current && screen === 'kds') {
      playKdsAlert();
    }
    prevNewCountRef.current = newOrders.length;
  }, [newOrders.length, screen]);

  useEffect(() => {
    if (screen !== 'kds' || visibleOrders.length === 0) return;
    setNowMs(Date.now());
    const id = window.setInterval(() => setNowMs(Date.now()), 30_000);
    return () => window.clearInterval(id);
  }, [screen, visibleOrders.length]);

  const handleBump = async (orderId: string, nextStatus: KdsStatus) => {
    if (bumpingIds[orderId]) return;
    setBumpingIds((prev) => ({ ...prev, [orderId]: true }));
    try {
      const res = await apiPost<{ state: ErpState }>(`/api/kds/${orderId}/status`, {
        status: nextStatus,
      });
      onStateRefresh(res.state);
      onNotify(
        nextStatus === 'READY'
          ? isAr
            ? 'الطلب جاهز للتسليم'
            : 'Order marked ready'
          : nextStatus === 'SERVED'
            ? isAr
              ? 'تم تسليم الطلب وأرشفته'
              : 'Order served & archived'
            : isAr
              ? 'بدأ تحضير الطلب'
              : 'Order preparing',
        'ok'
      );
    } catch (err) {
      onNotify(err instanceof Error ? err.message : isAr ? 'تعذر تحديث حالة الطلب' : 'Failed to update order status', 'error');
    } finally {
      setBumpingIds((prev) => {
        const next = { ...prev };
        delete next[orderId];
        return next;
      });
    }
  };

  const renderTicket = (ord: KdsOrder) => {
    const createdMs = Date.parse(ord.createdAt);
    const elapsedMins = Number.isFinite(createdMs)
      ? Math.max(0, Math.floor((nowMs - createdMs) / 60000))
      : 0;
    const isBumping = Boolean(bumpingIds[ord.id]);
    const filteredItems =
      stationFilter === 'ALL' ? ord.items : ord.items.filter((i) => i.station === stationFilter);

    return (
      <div
        key={ord.id}
        className="animate-line-pop shadow-surface flex flex-col justify-between rounded-[var(--radius)] border border-border bg-card p-4 transition-all hover:border-primary/60"
      >
        <div>
          <div className="flex items-start justify-between border-b border-border pb-3">
            <div>
              <div className="font-mono-num text-base font-extrabold text-foreground">
                {ord.invoiceNumber}
              </div>
              <div className="mt-0.5 text-xs text-muted-foreground">
                {ord.orderType === 'DINE_IN'
                  ? `${isAr ? 'محلي · طاولة' : 'Dine-in · Table'} ${ord.tableNo || '-'}`
                  : ord.orderType === 'DELIVERY'
                    ? `${isAr ? 'توصيل' : 'Delivery'}${
                        ord.deliveryChannel
                          ? ` · ${
                              ord.deliveryChannel === 'JAHEZ'
                                ? isAr
                                  ? 'جاهز'
                                  : 'Jahez'
                                : ord.deliveryChannel === 'HUNGERSTATION'
                                  ? isAr
                                    ? 'هنقرستيشن'
                                    : 'HungerStation'
                                  : ord.deliveryChannel === 'KEETA'
                                    ? isAr
                                      ? 'كيتا'
                                      : 'Keeta'
                                    : isAr
                                      ? 'مباشر'
                                      : 'Direct'
                            }`
                          : ''
                      }${ord.deliveryRef ? ` #${ord.deliveryRef}` : ''}`
                    : isAr
                      ? 'سفري'
                      : 'Takeaway'}
              </div>
            </div>
            <div className="text-end">
              <span
                className={`inline-flex items-center gap-1 text-xs font-bold ${
                  ord.status === 'READY' || ord.status === 'SERVED'
                    ? 'text-accent-foreground'
                    : ord.status === 'PREPARING'
                      ? 'text-amber-600 dark:text-amber-400'
                      : 'text-foreground'
                }`}
              >
                {ord.status === 'PREPARING' && <Flame className="h-3.5 w-3.5" />}
                {ord.status === 'NEW'
                  ? isAr
                    ? 'جديد'
                    : 'New'
                  : ord.status === 'PREPARING'
                    ? isAr
                      ? 'قيد التحضير'
                      : 'Preparing'
                    : ord.status === 'READY'
                      ? isAr
                        ? 'جاهز'
                        : 'Ready'
                      : isAr
                        ? 'تم التسليم'
                        : 'Served'}
              </span>
              <div className="mt-0.5 flex items-center justify-end gap-1 font-mono-num text-[11px] text-muted-foreground">
                <Clock className="h-3 w-3" />
                {elapsedMins} {isAr ? 'د' : 'm'}
              </div>
            </div>
          </div>

          <div className="mt-2.5">
            <LifecycleBar
              compact
              stages={[
                {
                  id: 'new',
                  label: isAr ? 'جديد' : 'New',
                  status: ord.status === 'NEW' ? 'current' : 'done',
                },
                {
                  id: 'prep',
                  label: isAr ? 'تحضير' : 'Prep',
                  status:
                    ord.status === 'PREPARING'
                      ? 'current'
                      : ord.status === 'READY' || ord.status === 'SERVED'
                        ? 'done'
                        : 'upcoming',
                },
                {
                  id: 'ready',
                  label: isAr ? 'جاهز' : 'Ready',
                  status:
                    ord.status === 'READY'
                      ? 'current'
                      : ord.status === 'SERVED'
                        ? 'done'
                        : 'upcoming',
                },
              ]}
            />
          </div>

          <ul className="my-3.5 space-y-2.5">
            {filteredItems.map((it, idx) => (
              <li key={idx} className="flex items-start justify-between gap-2 text-sm">
                <div>
                  <div className="font-bold text-foreground">
                    <span className="font-mono-num rounded-md bg-accent px-1.5 py-0.5 text-xs font-extrabold text-accent-foreground">
                      {it.qty}×
                    </span>{' '}
                    {localizeItemName(state, it.nameAr, it.nameEn, lang)}
                  </div>
                  {it.modifiers && it.modifiers.length > 0 && (
                    <div className="mt-0.5 text-xs font-semibold text-accent-foreground">
                      {it.modifiers.map((m) => (isAr ? m.nameAr : m.nameEn)).join(' · ')}
                    </div>
                  )}
                  {it.notes && (
                    <div className="mt-0.5 text-xs font-medium text-amber-600 dark:text-amber-400">
                      {it.notes}
                    </div>
                  )}
                </div>
                <span className="text-[11px] font-semibold text-muted-foreground">
                  {isAr ? (it.station === 'BAR' ? 'البار' : 'المطبخ') : it.station}
                </span>
              </li>
            ))}
          </ul>
        </div>

        <div className="pt-2">
          {ord.status === 'NEW' && (
            <button
              type="button"
              disabled={isBumping}
              onClick={() => handleBump(ord.id, 'PREPARING')}
              className="h-10.5 w-full rounded-xl bg-secondary text-xs font-bold text-secondary-foreground shadow-2xs transition-colors hover:bg-[#1e293b] active:scale-[0.985] disabled:opacity-50"
            >
              {isAr ? 'بدء التحضير' : 'Start Preparing'}
            </button>
          )}
          {ord.status === 'PREPARING' && (
            <button
              type="button"
              disabled={isBumping}
              onClick={() => handleBump(ord.id, 'READY')}
              className="h-10.5 w-full rounded-xl bg-primary text-xs font-extrabold text-primary-foreground shadow-[0_3px_12px_rgba(175,243,62,0.3)] transition-colors hover:bg-[#9ee22d] active:scale-[0.985] disabled:opacity-50"
            >
              {isAr ? 'تم التحضير (جاهز)' : 'Mark Ready'}
            </button>
          )}
          {ord.status === 'READY' && (
            <button
              type="button"
              disabled={isBumping}
              onClick={() => handleBump(ord.id, 'SERVED')}
              className="h-10.5 w-full rounded-xl border border-border bg-muted text-xs font-bold text-foreground transition-colors hover:border-primary/60 hover:bg-accent hover:text-accent-foreground disabled:opacity-50"
            >
              {isAr ? 'تأكيد التسليم للعميل' : 'Mark Served'}
            </button>
          )}
        </div>
      </div>
    );
  };

  const display: CustomerDisplayState = liveDisplayOverride
    ? { ...state.customerDisplay, ...liveDisplayOverride }
    : state.customerDisplay;

  return (
    <div className="flex h-full flex-col overflow-hidden bg-background">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border bg-card px-5 py-3 lg:px-6">
        <div className="flex min-w-0 max-w-full flex-wrap items-center gap-3">
          <h1 className="shrink-0 text-base font-extrabold text-foreground sm:text-lg">
            {isAr ? 'شاشات التشغيل الحية' : 'Live Operational Screens'}
          </h1>
          <div className="no-scrollbar flex max-w-full items-center gap-1 overflow-x-auto rounded-xl border border-border bg-muted p-1">
            <button
              type="button"
              onClick={() => setScreen('kds')}
              className={`inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg px-3 py-1.5 text-xs font-bold transition-all ${
                screen === 'kds'
                  ? 'bg-primary text-primary-foreground shadow-2xs'
                  : 'text-muted-foreground hover:text-foreground'
              }`}
            >
              <ChefHat className="h-3.5 w-3.5 stroke-[2.2]" />
              {isAr ? 'شاشة المطبخ والبار (KDS)' : 'Kitchen Display (KDS)'}
            </button>
            <button
              type="button"
              onClick={() => setScreen('customer')}
              className={`inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg px-3 py-1.5 text-xs font-bold transition-all ${
                screen === 'customer'
                  ? 'bg-primary text-primary-foreground shadow-2xs'
                  : 'text-muted-foreground hover:text-foreground'
              }`}
            >
              <Monitor className="h-3.5 w-3.5 stroke-[2.2]" />
              {isAr ? 'شاشة العميل' : 'Customer Display'}
            </button>
          </div>
        </div>

        {screen === 'kds' && (
          <div className="flex max-w-full flex-wrap items-center gap-2.5">
            <div className="no-scrollbar flex max-w-full items-center gap-1 overflow-x-auto rounded-xl border border-border bg-card p-1">
              {(
                [
                  { id: 'ALL', label: isAr ? 'كل المحطات' : 'All Stations' },
                  { id: 'KITCHEN', label: isAr ? 'المطبخ' : 'Kitchen' },
                  { id: 'BAR', label: isAr ? 'البار والقهوة' : 'Bar' },
                ] as const
              ).map((s) => (
                <button
                  key={s.id}
                  type="button"
                  onClick={() => setStationFilter(s.id)}
                  className={`shrink-0 whitespace-nowrap rounded-lg px-2.5 py-1 text-xs font-bold transition-colors ${
                    stationFilter === s.id
                      ? 'bg-primary text-primary-foreground'
                      : 'text-muted-foreground hover:bg-muted hover:text-foreground'
                  }`}
                >
                  {s.label}
                </button>
              ))}
            </div>
            <label className="flex cursor-pointer items-center gap-1.5 text-xs font-semibold text-muted-foreground">
              <input
                type="checkbox"
                checked={showServed}
                onChange={(e) => setShowServed(e.target.checked)}
                className="h-3.5 w-3.5 accent-[#166534] dark:accent-[#aff33e]"
              />
              {isAr ? 'عرض المكتملة' : 'Show Served'}
            </label>
          </div>
        )}

        <div className="flex items-center gap-2">
          {standalone ? (
            <button
              type="button"
              onClick={onExitStandalone}
              className="inline-flex h-8.5 items-center gap-1.5 rounded-xl border border-border bg-card px-3 text-xs font-bold text-foreground hover:bg-muted"
            >
              <Minimize2 className="h-3.5 w-3.5" aria-hidden="true" />
              {isAr ? 'العودة للنظام' : 'Exit Kiosk'}
            </button>
          ) : (
            <button
              type="button"
              onClick={() => {
                const url = `${window.location.origin}/?screen=${screen}`;
                window.open(url, `razd_${screen}`, 'noopener,noreferrer');
              }}
              className="inline-flex h-8.5 items-center gap-1.5 rounded-xl border border-border bg-card px-3 text-xs font-bold text-foreground transition-colors hover:border-primary/60 hover:bg-accent hover:text-accent-foreground"
            >
              <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
              {isAr ? 'فتح في شاشة مستقلة' : 'Open Standalone'}
            </button>
          )}
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto p-4 lg:p-6">
        {screen === 'kds' ? (
          <div className="grid min-h-full w-full grid-cols-1 gap-4 lg:grid-cols-3">
            <section className="shadow-surface flex flex-col overflow-hidden rounded-[var(--radius)] border border-border border-t-[3px] border-t-secondary bg-card dark:border-t-primary">
              <div
                aria-live="polite"
                aria-atomic="true"
                className="flex items-center justify-between border-b border-border bg-card px-4 py-3"
              >
                <div className="flex items-center gap-2">
                  <BellRing className="h-4 w-4 text-foreground stroke-[2.2]" />
                  <h2 className="text-sm font-extrabold text-foreground">
                    {isAr ? 'طلبات جديدة' : 'New Incoming'}
                  </h2>
                </div>
                <span className="font-mono-num rounded-lg bg-muted px-2 py-0.5 text-xs font-extrabold text-foreground">
                  {newOrders.length}
                </span>
              </div>
              <div className="flex-1 space-y-3 p-3.5">
                {newOrders.length === 0 ? (
                  <div className="flex h-44 flex-col items-center justify-center rounded-2xl border border-dashed border-border bg-background p-4 text-center">
                    <CheckCircle2 className="h-6 w-6 text-muted-foreground/45" />
                    <p className="mt-2 text-xs font-semibold text-muted-foreground">
                      {isAr ? 'لا توجد تذاكر جديدة معلّقة' : 'No new incoming tickets'}
                    </p>
                  </div>
                ) : (
                  newOrders.map(renderTicket)
                )}
              </div>
            </section>

            <section className="shadow-surface flex flex-col overflow-hidden rounded-[var(--radius)] border border-border border-t-[3px] border-t-amber-500 bg-card">
              <div
                aria-live="polite"
                aria-atomic="true"
                className="flex items-center justify-between border-b border-border bg-card px-4 py-3"
              >
                <div className="flex items-center gap-2">
                  <Flame className="h-4 w-4 text-amber-500 stroke-[2.2]" />
                  <h2 className="text-sm font-extrabold text-foreground">
                    {isAr ? 'قيد التحضير' : 'In Preparation'}
                  </h2>
                </div>
                <span className="font-mono-num rounded-lg bg-amber-500/15 px-2 py-0.5 text-xs font-extrabold text-amber-700 dark:text-amber-300">
                  {prepOrders.length}
                </span>
              </div>
              <div className="flex-1 space-y-3 p-3.5">
                {prepOrders.length === 0 ? (
                  <div className="flex h-44 flex-col items-center justify-center rounded-2xl border border-dashed border-border bg-background p-4 text-center">
                    <Flame className="h-6 w-6 text-muted-foreground/45" />
                    <p className="mt-2 text-xs font-semibold text-muted-foreground">
                      {isAr ? 'لا توجد طلبات قيد التحضير حالياً' : 'No orders currently preparing'}
                    </p>
                  </div>
                ) : (
                  prepOrders.map(renderTicket)
                )}
              </div>
            </section>

            <section className="shadow-surface flex flex-col overflow-hidden rounded-[var(--radius)] border border-border border-t-[3px] border-t-[#22c55e] bg-card">
              <div
                aria-live="polite"
                aria-atomic="true"
                className="flex items-center justify-between border-b border-border bg-card px-4 py-3"
              >
                <div className="flex items-center gap-2">
                  <CheckCheck className="h-4 w-4 text-accent-foreground stroke-[2.3]" />
                  <h2 className="text-sm font-extrabold text-foreground">
                    {isAr ? 'جاهز للتسليم' : 'Ready for Pickup'}
                  </h2>
                </div>
                <span className="font-mono-num rounded-lg bg-accent px-2 py-0.5 text-xs font-extrabold text-accent-foreground">
                  {readyOrders.length}
                </span>
              </div>
              <div className="flex-1 space-y-3 p-3.5">
                {readyOrders.length === 0 ? (
                  <div className="flex h-44 flex-col items-center justify-center rounded-2xl border border-dashed border-border bg-background p-4 text-center">
                    <CheckCheck className="h-6 w-6 text-muted-foreground/45" />
                    <p className="mt-2 text-xs font-semibold text-muted-foreground">
                      {isAr ? 'الطلبات الجاهزة للتسليم ستظهر هنا' : 'Completed orders ready for handoff appear here'}
                    </p>
                  </div>
                ) : (
                  readyOrders.map(renderTicket)
                )}
              </div>
            </section>
          </div>
        ) : (
          <div className="flex min-h-[540px] w-full flex-col overflow-hidden rounded-[var(--radius)] border border-slate-800 bg-[#020617] text-white shadow-2xl">
            <div className="flex items-center justify-between border-b border-slate-800 px-8 py-5">
              <div className="flex items-center gap-3">
                <RazdLogoMark size="md" />
                <div>
                  <div className="text-lg font-extrabold tracking-tight">
                    {localizeSellerName(state, lang)}
                  </div>
                  <div className="text-xs text-slate-400">
                    {localizeActiveBranch(state, lang)}
                  </div>
                </div>
              </div>
              <div className="rounded-xl border border-primary/30 bg-primary/10 px-3 py-1.5 text-xs font-bold text-primary">
                {display.mode === 'RECEIPT'
                  ? isAr
                    ? 'شكراً لزيارتكم'
                    : 'Thank you for visiting'
                  : display.mode === 'CART'
                    ? isAr
                      ? 'طلبك الحالي'
                      : 'Your Current Order'
                    : isAr
                      ? 'أهلاً بك'
                      : 'Welcome'}
              </div>
            </div>

            <div className="grid flex-1 grid-cols-1 divide-y divide-slate-800 md:grid-cols-[1.45fr_1fr] md:divide-x md:divide-y-0 rtl:md:divide-x-reverse">
              <div className="flex flex-col justify-between p-8">
                {display.items.length === 0 ? (
                  <div className="flex h-full flex-col items-center justify-center text-center">
                    <div className="text-2xl font-extrabold text-white">
                      {isAr
                        ? `مرحباً بكم في ${localizeSellerName(state, lang)}`
                        : `Welcome to ${localizeSellerName(state, lang)}`}
                    </div>
                    <p className="mt-2 text-sm text-slate-400">
                      {isAr
                        ? 'ستظهر تفاصيل طلبك والإجمالي هنا لحظياً أثناء مسح الأصناف.'
                        : 'Your items and total will appear here live as we scan.'}
                    </p>
                  </div>
                ) : (
                  <>
                    <div className="space-y-3">
                      <div className="flex items-center justify-between text-xs font-semibold text-slate-400">
                        <span>{isAr ? 'تفاصيل الطلب' : 'Order Items'}</span>
                        <span className="font-mono-num">
                          {display.items.reduce((s, it) => s + it.qty, 0)}{' '}
                          {isAr ? 'أصناف' : 'items'}
                        </span>
                      </div>
                      <div className="divide-y divide-slate-800/80">
                        {display.items.map((item, idx) => (
                          <div key={idx} className="flex items-center justify-between gap-4 py-3.5 text-base">
                            <div className="flex min-w-0 items-center gap-2.5">
                              <span className="font-mono-num shrink-0 rounded-lg bg-primary/15 px-2 py-0.5 text-xs font-extrabold text-primary">
                                {item.qty}×
                              </span>
                              <span className="truncate font-semibold text-white">
                                {localizeItemName(state, item.nameAr, item.nameEn, lang)}
                              </span>
                            </div>
                            <span className="font-mono-num shrink-0 font-bold text-white">
                              {formatMoney(item.lineTotalMinor, state.config.currency, lang)}
                            </span>
                          </div>
                        ))}
                      </div>
                    </div>

                    <div className="mt-6 space-y-2 border-t border-slate-800 pt-4 text-sm">
                      <div className="flex items-center justify-between text-slate-400">
                        <span>{isAr ? 'المجموع الفرعي' : 'Subtotal'}</span>
                        <span className="font-mono-num font-semibold text-slate-200">
                          {formatMoney(display.subtotalMinor, state.config.currency, lang)}
                        </span>
                      </div>
                      {display.discountMinor > 0 && (
                        <div className="flex items-center justify-between text-primary">
                          <span>{isAr ? 'الخصم' : 'Discount'}</span>
                          <span className="font-mono-num font-semibold">
                            -{formatMoney(display.discountMinor, state.config.currency, lang)}
                          </span>
                        </div>
                      )}
                      <div className="flex items-center justify-between text-slate-400">
                        <span>
                          {isAr
                            ? `ضريبة القيمة المضافة (${(state.config.vatBps / 100).toFixed(0)}%)`
                            : `VAT (${(state.config.vatBps / 100).toFixed(0)}%)`}
                        </span>
                        <span className="font-mono-num font-semibold text-slate-200">
                          {formatMoney(display.vatMinor, state.config.currency, lang)}
                        </span>
                      </div>
                    </div>
                  </>
                )}
              </div>

              <div className="flex flex-col items-center justify-center bg-[#0f172a] p-8 text-center">
                <div className="text-xs font-semibold text-slate-400">
                  {isAr ? 'الإجمالي شامل الضريبة' : 'Total Incl. VAT'}
                </div>
                <div className="mt-2 font-mono-num text-5xl font-extrabold tracking-tight text-primary">
                  {formatMoney(display.totalMinor, state.config.currency, lang)}
                </div>
                <div className="mt-2 font-mono-num text-xs text-slate-400">
                  {isAr ? 'الضريبة:' : 'VAT:'}{' '}
                  {formatMoney(display.vatMinor, state.config.currency, lang)}
                </div>
                {display.mode === 'RECEIPT' && display.lastQrCodeBase64 && (
                  <div className="mt-6 flex flex-col items-center gap-2">
                    <div className="rounded-2xl bg-white p-2.5 shadow-lg">
                      <QrCodeSvg value={display.lastQrCodeBase64} size={144} />
                    </div>
                    <div className="font-mono-num text-xs text-slate-300">
                      {display.lastInvoiceNumber}
                    </div>
                  </div>
                )}
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
