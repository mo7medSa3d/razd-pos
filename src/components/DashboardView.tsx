import React, { useMemo, useState } from 'react';
import {
  ResponsiveContainer,
  AreaChart,
  Area,
  XAxis,
  YAxis,
  Tooltip,
  CartesianGrid,
} from 'recharts';
import {
  ArrowUpLeft,
  AlertTriangle,
  ShieldCheck,
  Package,
  Clock,
  Receipt,
  CheckCircle2,
} from 'lucide-react';
import type { ErpState } from '../types/erp';
import type { ProfitAndLossSummary, TrialBalanceReport } from '../lib/erpEngine';
import {
  computeCategorySalesAnalytics,
  computeTopProductsAnalytics,
  formatMoney,
} from '../lib/erpEngine';
import type { WorkspaceTab } from './CommandPalette';
import {
  localizeActiveBranch,
  localizeCategory,
  localizeCustomerName,
  localizeSellerName,
  localizeStaffName,
} from '../lib/i18n';

interface DashboardViewProps {
  state: ErpState;
  summary: ProfitAndLossSummary;
  trialBalance: TrialBalanceReport;
  lang: 'ar' | 'en';
  onNavigate: (tab: WorkspaceTab) => void;
  onDrainTax: () => void;
}

export const DashboardView: React.FC<DashboardViewProps> = ({
  state,
  summary,
  trialBalance,
  lang,
  onNavigate,
  onDrainTax,
}) => {
  const isAr = lang === 'ar';
  const [roleView, setRoleView] = useState<'OWNER' | 'OPERATIONS' | 'ACCOUNTANT'>('OWNER');
  const [drainingTax, setDrainingTax] = useState(false);
  const safeNum = (v: number): number => (Number.isFinite(v) ? v : 0);

  const chartData = useMemo(() => {
    const days: Array<{ key: string; label: string; sales: number; profit: number }> = [];
    for (let i = 6; i >= 0; i--) {
      const d = new Date();
      d.setUTCDate(d.getUTCDate() - i);
      const key = d.toISOString().slice(0, 10);
      const label = isAr
        ? d.toLocaleDateString('en-GB', { day: '2-digit', month: '2-digit' })
        : d.toLocaleDateString('en-GB', { month: 'short', day: 'numeric' });
      days.push({ key, label, sales: 0, profit: 0 });
    }
    const byKey = new Map(days.map((d) => [d.key, d]));
    for (const inv of state.invoices) {
      const bucket = byKey.get((inv.createdAt ?? '').slice(0, 10));
      if (!bucket) continue;
      const sign = inv.docType === 'INVOICE' ? 1 : -1;
      const net = safeNum(inv.totalMinor) - safeNum(inv.vatMinor);
      bucket.sales += (sign * net) / 100;
      bucket.profit += (sign * (net - safeNum(inv.cogsMinor))) / 100;
    }
    return days.map((d) => ({
      ...d,
      sales: Math.round(d.sales * 100) / 100,
      profit: Math.round(d.profit * 100) / 100,
    }));
  }, [state.invoices, isAr]);

  const hasChartData = useMemo(
    () => chartData.some((d) => d.sales !== 0 || d.profit !== 0),
    [chartData]
  );

  const paymentMix = useMemo(() => {
    const map: Record<string, number> = { CASH: 0, CARD_MADA: 0, INSTAPAY: 0, CREDIT: 0 };
    for (const inv of state.invoices) {
      const sign = inv.docType === 'INVOICE' ? 1 : -1;
      for (const p of inv.payments) {
        map[p.method] = (map[p.method] ?? 0) + sign * safeNum(p.amountMinor);
      }
    }
    // Clamp after aggregating all invoices so newest-first credit notes don't get zeroed out early
    for (const k of Object.keys(map)) {
      map[k] = Math.max(0, map[k]);
    }
    const total = Object.values(map).reduce((s, v) => s + v, 0);
    const pct = (amt: number) => (total > 0 ? Math.round((amt / total) * 100) : 0);
    return [
      { key: 'CARD_MADA', label: isAr ? 'بطاقة / مدى' : 'Card / Mada', amount: map.CARD_MADA, pct: pct(map.CARD_MADA), color: 'bg-[var(--chart-2)]' },
      { key: 'CASH', label: isAr ? 'نقدي' : 'Cash', amount: map.CASH, pct: pct(map.CASH), color: 'bg-[var(--chart-1)]' },
      { key: 'INSTAPAY', label: 'InstaPay', amount: map.INSTAPAY, pct: pct(map.INSTAPAY), color: 'bg-[var(--chart-3)]' },
      { key: 'CREDIT', label: isAr ? 'آجل (ذمم)' : 'Credit (AR)', amount: map.CREDIT, pct: pct(map.CREDIT), color: 'bg-[var(--chart-4)]' },
    ];
  }, [state.invoices, isAr]);

  const lowStockProducts = useMemo(
    () => state.products.filter((p) => p.active && p.stockQty <= p.minStockQty),
    [state.products]
  );

  const pendingTaxCount = useMemo(
    () => state.invoices.filter((i) => i.taxStatus !== 'SUBMITTED').length,
    [state.invoices]
  );

  const activeKdsCount = useMemo(
    () => state.kdsOrders.filter((k) => k.status !== 'SERVED').length,
    [state.kdsOrders]
  );

  const activeShift = useMemo(
    () => state.shifts.find((s) => s.status === 'OPEN'),
    [state.shifts]
  );
  const totalArMinor = useMemo(
    () => state.customers.reduce((s, c) => s + safeNum(c.creditBalanceMinor), 0),
    [state.customers]
  );

  const handleDrainTaxClick = async () => {
    if (drainingTax) return;
    setDrainingTax(true);
    try {
      await Promise.resolve(onDrainTax());
    } finally {
      setDrainingTax(false);
    }
  };

  const topProducts = useMemo(
    () => computeTopProductsAnalytics(state.invoices, state.products).slice(0, 5),
    [state.invoices, state.products]
  );
  const categoryMix = useMemo(
    () => computeCategorySalesAnalytics(state.invoices, state.products),
    [state.invoices, state.products]
  );

  const categoryBarColors = [
    'bg-[var(--chart-1)]',
    'bg-[var(--chart-2)]',
    'bg-[var(--chart-3)]',
    'bg-[var(--chart-4)]',
    'bg-[var(--chart-5)]',
  ];

  return (
    <div className="flex h-full flex-col overflow-hidden bg-background">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border bg-card px-5 py-3 lg:px-6">
        <div>
          <h1 className="text-base font-bold tracking-tight text-foreground sm:text-lg">
            {isAr ? 'لوحة التحكم التنفيذية' : 'Executive Overview'}
          </h1>
          <p className="text-xs text-muted-foreground">
            {localizeSellerName(state, lang)} · {localizeActiveBranch(state, lang)}
          </p>
        </div>

        <div className="flex items-center gap-1 rounded-xl border border-border bg-muted p-1">
          {(
            [
              { id: 'OWNER', label: isAr ? 'منظور المالك' : 'Owner' },
              { id: 'OPERATIONS', label: isAr ? 'التشغيل والمخزون' : 'Operations' },
              { id: 'ACCOUNTANT', label: isAr ? 'المحاسبة والضرائب' : 'Accounting' },
            ] as const
          ).map((r) => (
            <button
              key={r.id}
              type="button"
              onClick={() => setRoleView(r.id)}
              className={`rounded-lg px-3.5 py-1.5 text-xs font-bold transition-colors ${
                roleView === r.id
                  ? 'bg-primary text-primary-foreground shadow-2xs'
                  : 'text-muted-foreground hover:text-foreground'
              }`}
            >
              {r.label}
            </button>
          ))}
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto p-4 lg:p-6">
        <div className="w-full space-y-5">
          <section className="grid grid-cols-1 divide-y divide-border overflow-hidden rounded-[var(--radius)] border border-border bg-card shadow-surface sm:grid-cols-2 sm:divide-y-0 lg:grid-cols-4 lg:divide-x rtl:lg:divide-x-reverse">
            <div className="p-5">
              <div className="text-xs font-semibold text-muted-foreground">
                {isAr ? 'صافي الإيرادات (قبل الضريبة)' : 'Net Revenue (Excl. VAT)'}
              </div>
              <div className="mt-2 font-mono-num text-2xl font-bold text-foreground">
                {formatMoney(summary.netRevenueMinor, state.config.currency, lang)}
              </div>
              <div className="mt-2 text-xs text-muted-foreground">
                {summary.invoicesCount} {isAr ? 'فاتورة بيع' : 'invoices'} · {summary.returnsCount}{' '}
                {isAr ? 'مرتجع' : 'returns'}
              </div>
            </div>

            <div className="p-5">
              <div className="text-xs font-semibold text-muted-foreground">
                {isAr ? 'مجمل الربح (Gross Profit)' : 'Gross Profit'}
              </div>
              <div className="mt-2 font-mono-num text-2xl font-bold text-accent-foreground">
                {formatMoney(summary.grossProfitMinor, state.config.currency, lang)}
              </div>
              <div className="mt-2 text-xs text-muted-foreground">
                {isAr ? 'هامش الربح الإجمالي' : 'Gross Margin'}:{' '}
                <span className="font-mono-num font-bold text-foreground">
                  {safeNum(summary.grossMarginPct)}%
                </span>
              </div>
            </div>

            <div className="p-5">
              <div className="text-xs font-semibold text-muted-foreground">
                {roleView === 'ACCOUNTANT'
                  ? isAr
                    ? 'صافي ضريبة القيمة المضافة المستحقة'
                    : 'Net VAT Payable'
                  : isAr
                    ? 'صافي الربح التشغيلي'
                    : 'Net Operating Profit'}
              </div>
              <div className="mt-2 font-mono-num text-2xl font-bold text-foreground">
                {formatMoney(
                  roleView === 'ACCOUNTANT' ? summary.netVatPayableMinor : summary.netProfitMinor,
                  state.config.currency,
                  lang
                )}
              </div>
              <div className="mt-2 text-xs text-muted-foreground">
                {roleView === 'ACCOUNTANT'
                  ? `${isAr ? 'مخرجات' : 'Out'}: ${formatMoney(summary.outputVatMinor, state.config.currency, lang)}`
                  : `${isAr ? 'بعد خصم مصروفات' : 'After expenses'} ${formatMoney(summary.operatingExpensesMinor, state.config.currency, lang)}`}
              </div>
            </div>

            <div className="p-5">
              <div className="text-xs font-semibold text-muted-foreground">
                {roleView === 'OPERATIONS'
                  ? isAr
                    ? 'أصناف بحاجة لإعادة طلب'
                    : 'Low-Stock Alerts'
                  : isAr
                    ? 'متوسط قيمة الفاتورة (AOV)'
                    : 'Average Order Value'}
              </div>
              <div className="mt-2 font-mono-num text-2xl font-bold text-foreground">
                {roleView === 'OPERATIONS'
                  ? lowStockProducts.length
                  : formatMoney(summary.avgOrderValueMinor, state.config.currency, lang)}
              </div>
              <div className="mt-2 text-xs text-muted-foreground">
                {roleView === 'OPERATIONS'
                  ? `${activeKdsCount} ${isAr ? 'طلبات نشطة بالمطبخ' : 'active KDS orders'}`
                  : `${isAr ? 'ميزان المراجعة:' : 'Trial Balance:'} ${
                      trialBalance.isBalanced
                        ? isAr
                          ? 'متوازن 100%'
                          : 'Balanced 100%'
                        : isAr
                          ? 'غير متوازن'
                          : 'Unbalanced'
                    }`}
              </div>
            </div>
          </section>

          <div className="grid grid-cols-1 gap-5 xl:grid-cols-12">
            <div className="rounded-[var(--radius)] border border-border bg-card p-5 shadow-surface xl:col-span-8">
              <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h2 className="text-sm font-bold text-foreground">
                    {isAr ? 'أداء المبيعات والربحية (آخر 7 أيام)' : '7-Day Revenue & Gross Profit'}
                  </h2>
                  <p className="text-xs text-muted-foreground">
                    {isAr ? 'بيانات حية مرتبطة مباشرة بدفتر الأستاذ العام' : 'Live figures synchronized with the General Ledger'}
                  </p>
                </div>
                <div className="flex items-center gap-4 text-xs font-medium text-muted-foreground">
                  <span className="flex items-center gap-1.5">
                    <span className="h-2.5 w-2.5 rounded-xs bg-[var(--chart-2)]" />
                    {isAr ? 'المبيعات' : 'Revenue'}
                  </span>
                  <span className="flex items-center gap-1.5">
                    <span className="h-2.5 w-2.5 rounded-xs border border-[#22c55e] bg-[var(--chart-1)]" />
                    {isAr ? 'مجمل الربح' : 'Gross Profit'}
                  </span>
                </div>
              </div>

              <div className="h-64 w-full min-w-0" dir="ltr">
                {!hasChartData ? (
                  <div className="flex h-full items-center justify-center rounded-xl border border-dashed border-border bg-muted/30 text-xs text-muted-foreground">
                    {isAr ? 'لا توجد مبيعات مسجلة خلال آخر 7 أيام' : 'No sales recorded in the last 7 days'}
                  </div>
                ) : (
                <ResponsiveContainer width="100%" height="100%" minWidth={0} minHeight={256}>
                  <AreaChart data={chartData} margin={{ top: 8, right: 12, left: 0, bottom: 0 }}>
                    <defs>
                      <linearGradient id="revGrad" x1="0" y1="0" x2="0" y2="1">
                        <stop offset="5%" stopColor="var(--chart-2)" stopOpacity={0.22} />
                        <stop offset="95%" stopColor="var(--chart-2)" stopOpacity={0} />
                      </linearGradient>
                      <linearGradient id="limeGrad" x1="0" y1="0" x2="0" y2="1">
                        <stop offset="5%" stopColor="var(--chart-1)" stopOpacity={0.42} />
                        <stop offset="95%" stopColor="var(--chart-1)" stopOpacity={0} />
                      </linearGradient>
                    </defs>
                    <CartesianGrid strokeDasharray="3 3" stroke="var(--border)" vertical={false} />
                    <XAxis dataKey="label" tick={{ fontSize: 11, fill: 'var(--muted-foreground)' }} axisLine={false} tickLine={false} />
                    <YAxis tick={{ fontSize: 11, fill: 'var(--muted-foreground)' }} axisLine={false} tickLine={false} width={48} />
                    <Tooltip
                      wrapperStyle={{ direction: isAr ? 'rtl' : 'ltr' }}
                      contentStyle={{
                        backgroundColor: 'var(--popover)',
                        color: 'var(--popover-foreground)',
                        borderRadius: '12px',
                        border: '1px solid var(--border)',
                        fontSize: '12px',
                      }}
                    />
                    <Area
                      type="monotone"
                      dataKey="sales"
                      name={isAr ? 'المبيعات' : 'Sales'}
                      stroke="var(--chart-2)"
                      strokeWidth={2.4}
                      fill="url(#revGrad)"
                      animationDuration={450}
                    />
                    <Area
                      type="monotone"
                      dataKey="profit"
                      name={isAr ? 'مجمل الربح' : 'Gross Profit'}
                      stroke="var(--chart-3)"
                      strokeWidth={2.4}
                      fill="url(#limeGrad)"
                      animationDuration={450}
                    />
                  </AreaChart>
                </ResponsiveContainer>
                )}
              </div>

              <div className="mt-5 grid grid-cols-2 gap-4 border-t border-border pt-4 sm:grid-cols-4">
                {paymentMix.map((pm) => (
                  <div key={pm.key}>
                    <div className="flex items-center justify-between text-xs text-muted-foreground">
                      <span>{pm.label}</span>
                      <span className="font-mono-num font-bold text-foreground">
                        {pm.pct}%
                      </span>
                    </div>
                    <div className="mt-1 font-mono-num text-sm font-bold text-foreground">
                      {formatMoney(pm.amount, state.config.currency, lang)}
                    </div>
                    <div className="mt-1.5 h-2 w-full overflow-hidden rounded-full bg-muted">
                      <div
                        className={`h-full rounded-full ${pm.color}`}
                        style={{ width: `${Math.min(100, Math.max(pm.pct, pm.amount > 0 ? 6 : 0))}%` }}
                      />
                    </div>
                  </div>
                ))}
              </div>
            </div>

            <div className="rounded-[var(--radius)] border border-border bg-card p-5 shadow-surface xl:col-span-4">
              <div className="mb-4 flex items-center justify-between border-b border-border pb-3">
                <h2 className="text-sm font-bold text-foreground">
                  {isAr ? 'تنبيهات وإجراءات تحتاج متابعة' : 'Operational Alerts'}
                </h2>
                <span className="inline-flex items-center gap-1.5 rounded-lg bg-accent px-2 py-0.5 text-[11px] font-bold text-accent-foreground">
                  <span className="h-1.5 w-1.5 rounded-full bg-[#22c55e]" />
                  {isAr ? 'مباشر' : 'Live'}
                </span>
              </div>

              <div className="divide-y divide-border">
                <div className="flex items-start justify-between gap-3 py-3 first:pt-0">
                  <div className="flex items-start gap-2.5">
                    {pendingTaxCount > 0 ? (
                      <AlertTriangle strokeWidth={2.1} className="mt-0.5 h-4 w-4 shrink-0 text-amber-500" />
                    ) : (
                      <ShieldCheck strokeWidth={2.1} className="mt-0.5 h-4 w-4 shrink-0 text-[#22c55e]" />
                    )}
                    <div>
                      <div className="text-xs font-semibold text-foreground">
                        {pendingTaxCount > 0
                          ? isAr
                            ? `${pendingTaxCount} فواتير بانتظار الإرسال لهيئة الضرائب`
                            : `${pendingTaxCount} invoices queued for tax reporting`
                          : isAr
                            ? 'جميع الفواتير مُبلّغة لهيئة الزكاة والضريبة'
                            : 'All tax invoices reported'}
                      </div>
                      <div className="mt-0.5 text-[11px] text-muted-foreground">
                        {state.config.country === 'KSA' ? 'ZATCA Phase 2 UBL' : 'ETA e-Receipt'}
                      </div>
                    </div>
                  </div>
                  {pendingTaxCount > 0 && (
                    <button
                      type="button"
                      disabled={drainingTax}
                      onClick={handleDrainTaxClick}
                      className="shrink-0 rounded-lg bg-primary px-2.5 py-1 text-[11px] font-bold text-primary-foreground shadow-2xs transition-colors hover:bg-[#9ee22d] disabled:opacity-50"
                    >
                      {drainingTax ? (isAr ? 'جاري الإرسال...' : 'Submitting...') : isAr ? 'إرسال الآن' : 'Submit Now'}
                    </button>
                  )}
                </div>

                <div className="flex items-start justify-between gap-3 py-3">
                  <div className="flex items-start gap-2.5">
                    <Package
                      strokeWidth={2.1}
                      className={`mt-0.5 h-4 w-4 shrink-0 ${
                        lowStockProducts.length > 0 ? 'text-amber-500' : 'text-[#22c55e]'
                      }`}
                    />
                    <div>
                      <div className="text-xs font-semibold text-foreground">
                        {lowStockProducts.length > 0
                          ? isAr
                            ? `${lowStockProducts.length} أصناف وصلت لحد إعادة الطلب`
                            : `${lowStockProducts.length} products below reorder level`
                          : isAr
                            ? 'مستويات المخزون سليمة بالكامل'
                            : 'All stock levels healthy'}
                      </div>
                      {lowStockProducts.length > 0 && (
                        <div className="mt-0.5 text-[11px] text-muted-foreground">
                          {lowStockProducts
                            .slice(0, 2)
                            .map((p) => `${isAr ? p.nameAr : p.nameEn} (${p.stockQty})`)
                            .join(' · ')}
                        </div>
                      )}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => onNavigate('inventory')}
                    className="inline-flex shrink-0 items-center gap-1 text-xs font-bold text-accent-foreground hover:underline"
                  >
                    {isAr ? 'طلب شراء' : 'Reorder'}
                    <ArrowUpLeft strokeWidth={2.2} className="h-3.5 w-3.5" />
                  </button>
                </div>

                <div className="flex items-start justify-between gap-3 py-3">
                  <div className="flex items-start gap-2.5">
                    <Clock strokeWidth={2.1} className="mt-0.5 h-4 w-4 shrink-0 text-accent-foreground" />
                    <div>
                      <div className="text-xs font-semibold text-foreground">
                        {activeShift
                          ? isAr
                            ? `الوردية مفتوحة · ${localizeStaffName(activeShift.cashierName, lang)}`
                            : `Shift Open · ${localizeStaffName(activeShift.cashierName, lang)}`
                          : isAr
                            ? 'لا توجد وردية مفتوحة حالياً'
                            : 'No active cashier shift'}
                      </div>
                      <div className="mt-0.5 text-[11px] text-muted-foreground">
                        {activeShift
                          ? `${isAr ? 'عهدة الافتتاح:' : 'Opening Float:'} ${formatMoney(activeShift.openingCashMinor, state.config.currency, lang)}`
                          : isAr
                            ? 'افتح وردية لتتبع عهدة الصندوق وتقرير Z'
                            : 'Open a shift to track drawer balance'}
                      </div>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => onNavigate('finance')}
                    className="inline-flex shrink-0 items-center gap-1 text-xs font-bold text-accent-foreground hover:underline"
                  >
                    {isAr ? 'إدارة' : 'Manage'}
                    <ArrowUpLeft strokeWidth={2.2} className="h-3.5 w-3.5" />
                  </button>
                </div>

                <div className="flex items-start justify-between gap-3 py-3">
                  <div className="flex items-start gap-2.5">
                    <Receipt strokeWidth={2.1} className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" />
                    <div>
                      <div className="text-xs font-semibold text-foreground">
                        {isAr ? 'ذمم العملاء المستحقة (الآجل)' : 'Accounts Receivable Balance'}
                      </div>
                      <div className="mt-0.5 font-mono-num text-[11px] font-bold text-foreground/80">
                        {formatMoney(totalArMinor, state.config.currency, lang)}
                      </div>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => onNavigate('sales')}
                    className="inline-flex shrink-0 items-center gap-1 text-xs font-bold text-accent-foreground hover:underline"
                  >
                    {isAr ? 'تحصيل' : 'Collect'}
                    <ArrowUpLeft strokeWidth={2.2} className="h-3.5 w-3.5" />
                  </button>
                </div>

                <div className="flex items-start justify-between gap-3 pt-3">
                  <div className="flex items-start gap-2.5">
                    {trialBalance.isBalanced ? (
                      <CheckCircle2 strokeWidth={2.1} className="mt-0.5 h-4 w-4 shrink-0 text-[#22c55e]" />
                    ) : (
                      <AlertTriangle strokeWidth={2.1} className="mt-0.5 h-4 w-4 shrink-0 text-destructive" />
                    )}
                    <div>
                      <div className="text-xs font-semibold text-foreground">
                        {isAr ? 'سلامة القيود المحاسبية (القيد المزدوج)' : 'General Ledger Integrity'}
                      </div>
                      <div className="mt-0.5 text-[11px] text-muted-foreground">
                        {state.journalEntries.length}{' '}
                        {trialBalance.isBalanced
                          ? isAr
                            ? 'قيد مرحّل · ميزان المراجعة متوازن'
                            : 'entries posted · Trial Balance matched'
                          : isAr
                            ? 'قيد مرحّل · ميزان المراجعة غير متوازن!'
                            : 'entries posted · Trial Balance unbalanced!'}
                      </div>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => onNavigate('finance')}
                    className="inline-flex shrink-0 items-center gap-1 text-xs font-bold text-accent-foreground hover:underline"
                  >
                    {isAr ? 'الميزان' : 'Ledger'}
                    <ArrowUpLeft strokeWidth={2.2} className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>
            </div>
          </div>

          <div className="grid grid-cols-1 gap-5 xl:grid-cols-12">
            <div className="rounded-[var(--radius)] border border-border bg-card p-5 shadow-surface xl:col-span-4">
              <div className="flex items-center justify-between border-b border-border pb-3">
                <h2 className="text-sm font-bold text-foreground">
                  {isAr ? 'الأصناف الأكثر مبيعاً' : 'Top Selling Products'}
                </h2>
                <span className="text-xs text-muted-foreground">{isAr ? 'صافي المبيعات' : 'Net Sales'}</span>
              </div>
              <div className="mt-2 divide-y divide-border">
                {topProducts.length === 0 ? (
                  <p className="py-8 text-center text-xs text-muted-foreground">
                    {isAr ? 'لا توجد مبيعات أصناف بعد' : 'No product sales yet'}
                  </p>
                ) : topProducts.map((p, idx) => (
                  <div key={p.productId} className="flex items-center justify-between gap-3 py-2.5">
                    <div className="flex min-w-0 items-center gap-2.5">
                      <span
                        className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-lg font-mono-num text-xs font-bold ${
                          idx === 0
                            ? 'bg-primary text-primary-foreground'
                            : 'bg-accent text-accent-foreground'
                        }`}
                      >
                        {idx + 1}
                      </span>
                      <div className="min-w-0">
                        <div className="truncate text-xs font-bold text-foreground">
                          {isAr ? p.nameAr : p.nameEn}
                        </div>
                        <div className="text-[11px] text-muted-foreground">
                          {p.qtySold} {isAr ? 'وحدة' : 'sold'} · {isAr ? `هامش ${safeNum(p.marginPct)}%` : `${safeNum(p.marginPct)}%`}
                        </div>
                      </div>
                    </div>
                    <div className="shrink-0 text-end font-mono-num">
                      <div className="text-xs font-bold text-foreground">
                        {formatMoney(p.revenueMinor, state.config.currency, lang)}
                      </div>
                      <div className="text-[11px] font-bold text-accent-foreground">
                        +{formatMoney(p.profitMinor, state.config.currency, lang)}
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            </div>

            <div className="rounded-[var(--radius)] border border-border bg-card p-5 shadow-surface xl:col-span-3">
              <div className="flex items-center justify-between border-b border-border pb-3">
                <h2 className="text-sm font-bold text-foreground">
                  {isAr ? 'المبيعات بالتصنيف' : 'By Category'}
                </h2>
                <span className="text-xs text-muted-foreground">{isAr ? 'الحصة %' : 'Share %'}</span>
              </div>
              <div className="mt-4 space-y-4">
                {categoryMix.length === 0 ? (
                  <p className="py-8 text-center text-xs text-muted-foreground">
                    {isAr ? 'لا توجد مبيعات بالتصنيف بعد' : 'No category sales yet'}
                  </p>
                ) : categoryMix.map((c, idx) => (
                  <div key={c.category}>
                    <div className="flex items-center justify-between text-xs">
                      <span className="truncate font-semibold text-foreground">
                        {localizeCategory(c.category, lang)}
                      </span>
                      <span className="shrink-0 font-mono-num font-bold text-foreground">
                        {safeNum(c.sharePct)}%
                      </span>
                    </div>
                    <div className="mt-1.5 h-2 w-full overflow-hidden rounded-full bg-muted">
                      <div
                        className={`h-full rounded-full ${categoryBarColors[idx % categoryBarColors.length]}`}
                        style={{ width: `${Math.min(100, Math.max(4, safeNum(c.sharePct)))}%` }}
                      />
                    </div>
                    <div className="mt-1 font-mono-num text-[11px] text-muted-foreground">
                      {formatMoney(c.revenueMinor, state.config.currency, lang)}
                    </div>
                  </div>
                ))}
              </div>
            </div>

            <div className="overflow-hidden rounded-[var(--radius)] border border-border bg-card shadow-surface xl:col-span-5">
              <div className="flex items-center justify-between border-b border-border px-5 py-3.5">
                <h2 className="text-sm font-bold text-foreground">
                  {isAr ? 'أحدث العمليات والفواتير' : 'Latest Transactions'}
                </h2>
                <button
                  type="button"
                  onClick={() => onNavigate('sales')}
                  className="text-xs font-bold text-accent-foreground hover:underline"
                >
                  {isAr ? 'عرض الكل' : 'View all'}
                </button>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead>
                    <tr className="border-b border-border bg-muted/45 text-muted-foreground">
                      <th className="px-4 py-2.5 text-start font-semibold">{isAr ? 'الرقم' : 'Number'}</th>
                      <th className="px-4 py-2.5 text-start font-semibold">{isAr ? 'العميل' : 'Customer'}</th>
                      <th className="px-4 py-2.5 text-start font-semibold">{isAr ? 'النوع' : 'Type'}</th>
                      <th className="px-4 py-2.5 text-end font-semibold">{isAr ? 'الإجمالي' : 'Total'}</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border">
                    {state.invoices.length === 0 ? (
                      <tr>
                        <td colSpan={4} className="px-4 py-8 text-center text-xs text-muted-foreground">
                          {isAr ? 'لا توجد فواتير مسجلة بعد' : 'No transactions recorded yet'}
                        </td>
                      </tr>
                    ) : state.invoices.slice(0, 5).map((inv) => (
                      <tr key={inv.id} className="transition-colors hover:bg-accent/45">
                        <td className="px-4 py-2.5 font-mono-num font-bold text-foreground">
                          {inv.invoiceNumber}
                        </td>
                        <td className="max-w-[140px] truncate px-4 py-2.5 text-foreground/85">
                          {inv.customerName ? localizeCustomerName(inv.customerName, lang) : isAr ? 'عميل نقدي' : 'Walk-in'}
                        </td>
                        <td className="px-4 py-2.5">
                          <span
                            className={
                              inv.docType === 'CREDIT_NOTE'
                                ? 'font-bold text-destructive dark:text-rose-400'
                                : 'font-medium text-muted-foreground'
                            }
                          >
                            {inv.docType === 'CREDIT_NOTE'
                              ? isAr
                                ? 'إشعار دائن'
                                : 'Credit Note'
                              : inv.invoiceSubtype}
                          </span>
                        </td>
                        <td className="px-4 py-2.5 text-end font-mono-num font-bold text-foreground">
                          {inv.docType === 'CREDIT_NOTE' ? '-' : ''}
                          {formatMoney(inv.totalMinor, state.config.currency, lang)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
