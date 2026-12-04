import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Plus,
  Clock,
  Lock,
  Play,
  Receipt,
  BookOpen,
  X,
  Download,
} from 'lucide-react';
import type { ErpState, StaffUser } from '../types/erp';
import type { ProfitAndLossSummary, TrialBalanceReport } from '../lib/erpEngine';
import { formatMoney } from '../lib/erpEngine';
import { downloadCsv } from '../lib/exportCsv';
import { apiPost } from '../lib/api';

interface FinanceViewProps {
  state: ErpState;
  activeUser: StaffUser;
  summary: ProfitAndLossSummary;
  trialBalance: TrialBalanceReport;
  lang: 'ar' | 'en';
  initialSubTab?: 'pnl' | 'ledger' | 'vat' | 'shifts';
  onStateRefresh: (nextState: ErpState) => void;
  onNotify: (msg: string, tone?: 'ok' | 'error') => void;
}

export const FinanceView: React.FC<FinanceViewProps> = ({
  state,
  activeUser,
  summary,
  trialBalance,
  lang,
  initialSubTab = 'pnl',
  onStateRefresh,
  onNotify,
}) => {
  const isAr = lang === 'ar';
  const [subTab, setSubTab] = useState<'pnl' | 'ledger' | 'vat' | 'shifts'>(initialSubTab);
  useEffect(() => {
    setSubTab(initialSubTab);
  }, [initialSubTab]);

  const [expCategory, setExpCategory] = useState('مرافق وتشغيل');
  const [expDesc, setExpDesc] = useState('');
  const [expAmount, setExpAmount] = useState('');
  const [expVat, setExpVat] = useState(true);

  const [showJeModal, setShowJeModal] = useState(false);
  const [jeMemo, setJeMemo] = useState('');
  const [jeDrAcc, setJeDrAcc] = useState('5100');
  const [jeCrAcc, setJeCrAcc] = useState('1010');
  const [jeAmount, setJeAmount] = useState('');

  const [showCloseShift, setShowCloseShift] = useState(false);
  const [decCash, setDecCash] = useState('');
  const [decCard, setDecCard] = useState('');
  const [decInsta, setDecInsta] = useState('0');
  const [openFloatStr, setOpenFloatStr] = useState('1000');
  const [mvType, setMvType] = useState<'IN' | 'OUT'>('OUT');
  const [mvAmountStr, setMvAmountStr] = useState('');
  const [mvReason, setMvReason] = useState('');
  const [submittingMv, setSubmittingMv] = useState(false);

  const [submittingExp, setSubmittingExp] = useState(false);
  const [submittingJe, setSubmittingJe] = useState(false);
  const [submittingShift, setSubmittingShift] = useState(false);

  const activeShift = useMemo(
    () => state.shifts.find((s) => s.status === 'OPEN'),
    [state.shifts]
  );
  const recentExpenses = useMemo(() => state.expenses.slice(0, 6), [state.expenses]);
  const recentJournalEntries = useMemo(
    () => state.journalEntries.slice(0, 12),
    [state.journalEntries]
  );
  const accountsByCode = useMemo(
    () => new Map(state.accounts.map((a) => [a.code, a])),
    [state.accounts]
  );
  const safeNum = (v: number): number => (Number.isFinite(v) ? v : 0);
  const vatRatePct = Math.min(100, Math.max(0, safeNum(state.config.vatBps) / 100));
  const vatRateLabel = `${Number.isInteger(vatRatePct) ? vatRatePct.toFixed(0) : vatRatePct.toFixed(2)}%`;

  const parseNonNegMinor = (raw: string): number | null => {
    const num = Number(raw);
    if (raw.trim() === '' || !Number.isFinite(num) || num < 0) return null;
    return Math.round(num * 100);
  };


  const handleLogExpense = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submittingExp) return;
    const desc = expDesc.trim();
    const amountMinor = parseNonNegMinor(expAmount);
    if (!desc) {
      onNotify(isAr ? 'أدخل وصف المصروف' : 'Enter an expense description', 'error');
      return;
    }
    if (amountMinor === null || amountMinor <= 0) {
      onNotify(isAr ? 'أدخل مبلغ مصروف موجب وصحيح' : 'Enter a valid positive expense amount', 'error');
      return;
    }
    setSubmittingExp(true);
    try {
      const res = await apiPost<{ state: ErpState }>('/api/expenses', {
        category: expCategory,
        description: desc,
        amountMinor,
        includeVat: expVat,
        userId: activeUser.id,
      });
      setExpDesc('');
      setExpAmount('');
      onStateRefresh(res.state);
      onNotify(isAr ? 'تم تسجيل المصروف وترحيله في القيود تلقائياً' : 'Expense recorded & posted to GL', 'ok');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : isAr ? 'تعذر تسجيل المصروف. حاول مرة أخرى.' : 'Could not record expense. Try again.', 'error');
    } finally {
      setSubmittingExp(false);
    }
  };

  const handlePostManualJournal = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submittingJe) return;
    const memo = jeMemo.trim();
    if (!memo) {
      onNotify(isAr ? 'أدخل بيان القيد المحاسبي' : 'Enter a journal entry memo', 'error');
      return;
    }
    if (jeDrAcc === jeCrAcc) {
      onNotify(isAr ? 'الحساب المدين والدائن متطابقان. اختر حسابين مختلفين.' : 'Debit and credit accounts match. Select two different accounts.', 'error');
      return;
    }
    const amountMinor = parseNonNegMinor(jeAmount);
    if (amountMinor === null || amountMinor <= 0) {
      onNotify(isAr ? 'أدخل مبلغاً موجباً وصحيحاً' : 'Enter a valid positive amount', 'error');
      return;
    }
    const lines = [
      { accountCode: jeDrAcc, debitMinor: amountMinor, creditMinor: 0 },
      { accountCode: jeCrAcc, debitMinor: 0, creditMinor: amountMinor },
    ];
    const totalDr = lines.reduce((s, l) => s + l.debitMinor, 0);
    const totalCr = lines.reduce((s, l) => s + l.creditMinor, 0);
    if (totalDr <= 0 || totalDr !== totalCr) {
      onNotify(isAr ? 'إجمالي المدين لا يساوي الدائن. عدّل المبالغ للموازنة.' : 'Debits do not equal credits. Adjust the amounts to balance.', 'error');
      return;
    }
    setSubmittingJe(true);
    try {
      const res = await apiPost<{ state: ErpState }>('/api/journals', {
        memo,
        lines,
      });
      setShowJeModal(false);
      setJeMemo('');
      setJeAmount('');
      onStateRefresh(res.state);
      onNotify(isAr ? 'تم ترحيل القيد المحاسبي المتوازن بنجاح' : 'Balanced journal entry posted', 'ok');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : isAr ? 'تعذر ترحيل القيد. حاول مرة أخرى.' : 'Could not post journal entry. Try again.', 'error');
    } finally {
      setSubmittingJe(false);
    }
  };

  const handleCloseShift = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submittingShift) return;
    const cashMinor = parseNonNegMinor(decCash);
    const cardMinor = parseNonNegMinor(decCard);
    const instaMinor = decInsta.trim() === '' ? 0 : parseNonNegMinor(decInsta);
    if (cashMinor === null || cardMinor === null || instaMinor === null) {
      onNotify(isAr ? 'أدخل مبالغ صحيحة وغير سالبة لإقفال الوردية' : 'Enter valid non-negative shift amounts', 'error');
      return;
    }
    setSubmittingShift(true);
    try {
      const res = await apiPost<{ state: ErpState }>('/api/shifts/close', {
        declaredCashMinor: cashMinor,
        declaredCardMinor: cardMinor,
        declaredInstapayMinor: instaMinor,
      });
      setShowCloseShift(false);
      setDecCash('');
      setDecCard('');
      onStateRefresh(res.state);
      onNotify(isAr ? 'تم إقفال الوردية وإصدار تقرير Z بنجاح' : 'Shift closed & Z-Report archived', 'ok');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : isAr ? 'تعذر إقفال الوردية. حاول مرة أخرى.' : 'Could not close shift. Try again.', 'error');
    } finally {
      setSubmittingShift(false);
    }
  };

  const handleShiftCashMovement = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submittingMv) return;
    const amountMinor = parseNonNegMinor(mvAmountStr);
    if (amountMinor === null || amountMinor <= 0) {
      onNotify(isAr ? 'أدخل مبلغاً موجباً وصحيحاً' : 'Enter a valid positive amount', 'error');
      return;
    }
    setSubmittingMv(true);
    try {
      const res = await apiPost<{ state: ErpState }>('/api/shifts/cash-movement', {
        type: mvType,
        amountMinor,
        reason: mvReason.trim() || (mvType === 'IN' ? (isAr ? 'تغذية درج' : 'Cash In') : (isAr ? 'سحب من الدرج' : 'Cash Out')),
      });
      setMvAmountStr('');
      setMvReason('');
      onStateRefresh(res.state);
      onNotify(
        mvType === 'IN'
          ? (isAr ? 'تم تسجيل تغذية الدرج بنجاح' : 'Cash-in recorded')
          : (isAr ? 'تم تسجيل السحب من الدرج بنجاح' : 'Cash-out recorded'),
        'ok'
      );
    } catch (err) {
      onNotify(err instanceof Error ? err.message : isAr ? 'تعذر تسجيل حركة النقد. حاول مرة أخرى.' : 'Could not log cash movement. Try again.', 'error');
    } finally {
      setSubmittingMv(false);
    }
  };

  const handleOpenShift = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submittingShift) return;
    const openingCashMinor = parseNonNegMinor(openFloatStr);
    if (openingCashMinor === null) {
      onNotify(isAr ? 'أدخل عهدة افتتاح صالحة وغير سالبة' : 'Enter a valid non-negative opening float', 'error');
      return;
    }
    setSubmittingShift(true);
    try {
      const res = await apiPost<{ state: ErpState }>('/api/shifts/open', {
        userId: activeUser.id,
        openingCashMinor,
      });
      onStateRefresh(res.state);
      onNotify(isAr ? 'تم فتح وردية جديدة بنجاح' : 'New shift opened', 'ok');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : isAr ? 'تعذر فتح الوردية. حاول مرة أخرى.' : 'Could not open shift. Try again.', 'error');
    } finally {
      setSubmittingShift(false);
    }
  };

  return (
    <div className="flex h-full flex-col overflow-hidden bg-background">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border bg-card px-5 py-3 lg:px-6">
        <div className="flex min-w-0 max-w-full flex-wrap items-center gap-3">
          <h1 className="shrink-0 text-base font-bold text-foreground sm:text-lg">
            {isAr ? 'المالية والمحاسبة' : 'Finance & Accounting'}
          </h1>
          <div className="no-scrollbar flex max-w-full items-center gap-1 overflow-x-auto rounded-xl border border-border bg-muted p-1">
            {(
              [
                { id: 'pnl', label: isAr ? 'الأرباح والمصروفات' : 'P&L & Expenses' },
                { id: 'ledger', label: isAr ? 'القيود وميزان المراجعة' : 'Ledger & Trial Balance' },
                { id: 'vat', label: isAr ? 'إقرار الضريبة (VAT)' : 'VAT Return' },
                { id: 'shifts', label: isAr ? 'الورديات وتقرير Z' : 'Shifts & Z-Report' },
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
          <button
            type="button"
            onClick={() => {
              downloadCsv(
                `razd-trial-balance-${new Date().toISOString().slice(0, 10)}.csv`,
                isAr
                  ? ['رقم الحساب', 'اسم الحساب', 'التصنيف', 'مدين', 'دائن', 'الرصيد الصافي']
                  : ['Account Code', 'Account Name', 'Type', 'Debit', 'Credit', 'Net Balance'],
                trialBalance.rows.map((r) => [
                  r.accountCode,
                  isAr ? r.nameAr : r.nameEn,
                  r.type,
                  (safeNum(r.debitMinor) / 100).toFixed(2),
                  (safeNum(r.creditMinor) / 100).toFixed(2),
                  (safeNum(r.netBalanceMinor) / 100).toFixed(2),
                ])
              );
              onNotify(isAr ? 'تم تصدير ميزان المراجعة بصيغة Excel CSV' : 'Trial Balance exported to CSV', 'ok');
            }}
            className="inline-flex h-9 items-center gap-1.5 rounded-xl border border-border bg-card px-3 text-xs font-semibold text-foreground transition-colors hover:bg-muted"
          >
            <Download strokeWidth={2.1} className="h-3.5 w-3.5" />
            {isAr ? 'تصدير CSV' : 'Export CSV'}
          </button>
          {subTab === 'ledger' && (
            <button
              type="button"
              onClick={() => setShowJeModal(true)}
              className="inline-flex h-9 items-center gap-1.5 rounded-xl bg-primary px-3.5 text-xs font-bold text-primary-foreground shadow-2xs transition-colors hover:bg-[#9ee22d] active:scale-[0.98]"
            >
              <Plus strokeWidth={2.4} className="h-3.5 w-3.5" />
              {isAr ? 'قيد يومية يدوي' : 'Manual Journal Entry'}
            </button>
          )}
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto p-4 lg:p-6">
        <div className="w-full space-y-6">
          {subTab === 'pnl' && (
            <div className="grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)]">
              <div className="rounded-[var(--radius)] border border-border bg-card p-6 shadow-surface">
                <h2 className="text-base font-bold text-foreground">
                  {isAr ? 'قائمة الدخل والأرباح والخسائر (P&L)' : 'Income Statement (Profit & Loss)'}
                </h2>
                <p className="mt-0.5 text-xs text-muted-foreground">
                  {isAr ? 'محسوبة مباشرة من قيود القيد المزدوج المرحّلة' : 'Computed live from General Ledger double-entry postings'}
                </p>

                <div className="mt-5 divide-y divide-border text-sm">
                  <div className="flex justify-between py-2.5">
                    <span className="text-muted-foreground">{isAr ? 'إجمالي المبيعات (قبل الضريبة)' : 'Gross Sales Revenue'}</span>
                    <span className="font-mono-num font-semibold text-foreground">
                      {formatMoney(summary.grossSalesMinor, state.config.currency, lang)}
                    </span>
                  </div>
                  <div className="flex justify-between py-2.5">
                    <span className="text-muted-foreground">{isAr ? '(-) مردودات المبيعات' : '(-) Sales Returns'}</span>
                    <span className="font-mono-num font-semibold text-destructive dark:text-rose-400">
                      -{formatMoney(summary.salesReturnsMinor, state.config.currency, lang)}
                    </span>
                  </div>
                  <div className="flex justify-between rounded-lg bg-muted/65 px-3 py-2.5 font-bold">
                    <span className="text-foreground">{isAr ? 'صافي الإيرادات' : 'Net Revenue'}</span>
                    <span className="font-mono-num text-foreground">
                      {formatMoney(summary.netRevenueMinor, state.config.currency, lang)}
                    </span>
                  </div>
                  <div className="flex justify-between py-2.5">
                    <span className="text-muted-foreground">{isAr ? '(-) تكلفة البضاعة المباعة (COGS)' : '(-) Cost of Goods Sold'}</span>
                    <span className="font-mono-num text-foreground/85">
                      -{formatMoney(summary.cogsMinor, state.config.currency, lang)}
                    </span>
                  </div>
                  <div className="flex justify-between rounded-lg bg-accent px-3 py-2.5 font-bold">
                    <span className="text-accent-foreground">
                      {isAr ? `مجمل الربح (${safeNum(summary.grossMarginPct)}%)` : `Gross Profit (${safeNum(summary.grossMarginPct)}%)`}
                    </span>
                    <span className="font-mono-num text-accent-foreground">
                      {formatMoney(summary.grossProfitMinor, state.config.currency, lang)}
                    </span>
                  </div>
                  <div className="flex justify-between py-2.5">
                    <span className="text-muted-foreground">{isAr ? '(-) المصروفات التشغيلية' : '(-) Operating Expenses'}</span>
                    <span className="font-mono-num font-semibold text-destructive dark:text-rose-400">
                      -{formatMoney(summary.operatingExpensesMinor, state.config.currency, lang)}
                    </span>
                  </div>
                  <div className="flex justify-between pt-3.5 text-base font-bold">
                    <span className="text-foreground">
                      {isAr ? `صافي الربح (${safeNum(summary.netMarginPct)}%)` : `Net Profit (${safeNum(summary.netMarginPct)}%)`}
                    </span>
                    <span className="font-mono-num text-accent-foreground">
                      {formatMoney(summary.netProfitMinor, state.config.currency, lang)}
                    </span>
                  </div>
                </div>
              </div>

              <div className="space-y-4">
                <form
                  onSubmit={handleLogExpense}
                  className="rounded-[var(--radius)] border border-border bg-card p-5 shadow-surface"
                >
                  <div className="flex items-center gap-2 border-b border-border pb-3">
                    <Receipt strokeWidth={2.1} className="h-4 w-4 text-accent-foreground" />
                    <h2 className="text-sm font-bold text-foreground">
                      {isAr ? 'تسجيل مصروف تشغيلي' : 'Record Operating Expense'}
                    </h2>
                  </div>
                  <div className="mt-4 space-y-3">
                    <div className="grid grid-cols-2 gap-3">
                      <div>
                        <label className="mb-1 block text-xs font-semibold text-muted-foreground">
                          {isAr ? 'البند' : 'Category'}
                        </label>
                        <select
                          value={expCategory}
                          onChange={(e) => setExpCategory(e.target.value)}
                          className="h-10 w-full rounded-xl border border-input bg-card px-3 text-sm text-foreground"
                        >
                          <option value="مرافق وتشغيل">{isAr ? 'مرافق وتشغيل' : 'Utilities & Ops'}</option>
                          <option value="إيجار الفرع">{isAr ? 'إيجار الفرع' : 'Rent'}</option>
                          <option value="تسويق وإعلان">{isAr ? 'تسويق وإعلان' : 'Marketing'}</option>
                          <option value="صيانة ومستلزمات">{isAr ? 'صيانة ومستلزمات' : 'Maintenance'}</option>
                        </select>
                      </div>
                      <div>
                        <label className="mb-1 block text-xs font-semibold text-muted-foreground">
                          {isAr ? `المبلغ الصافي (${state.config.currency})` : 'Net Amount'}
                        </label>
                        <input
                          required
                          type="number"
                          step="0.01"
                          min="0.01"
                          value={expAmount}
                          onChange={(e) => setExpAmount(e.target.value)}
                          className="h-10 w-full rounded-xl border border-input bg-card px-3 font-mono-num text-sm text-foreground"
                        />
                      </div>
                    </div>
                    <div>
                      <label className="mb-1 block text-xs font-semibold text-muted-foreground">
                        {isAr ? 'الوصف' : 'Description'}
                      </label>
                      <input
                        required
                        value={expDesc}
                        onChange={(e) => setExpDesc(e.target.value)}
                        placeholder={isAr ? 'فاتورة كهرباء / صيانة ماكينة القهوة...' : 'Electricity bill / machine service...'}
                        className="h-10 w-full rounded-xl border border-input bg-card px-3 text-sm text-foreground"
                      />
                    </div>
                    <label className="flex items-center gap-2 text-xs text-muted-foreground">
                      <input
                        type="checkbox"
                        checked={expVat}
                        onChange={(e) => setExpVat(e.target.checked)}
                        className="h-4 w-4 rounded accent-[#aff33e]"
                      />
                      {isAr
                        ? `يخضع لضريبة المدخلات القابلة للاسترداد (${vatRateLabel})`
                        : `Includes recoverable Input VAT (${vatRateLabel})`}
                    </label>
                    <button
                      type="submit"
                      disabled={submittingExp}
                      className="h-10 w-full rounded-xl bg-primary text-xs font-bold text-primary-foreground shadow-2xs transition-colors hover:bg-[#9ee22d] disabled:opacity-50"
                    >
                      {submittingExp
                        ? isAr
                          ? 'جاري الترحيل...'
                          : 'Posting...'
                        : isAr
                          ? 'ترحيل المصروف إلى دفتر الأستاذ'
                          : 'Post Expense to Ledger'}
                    </button>
                  </div>
                </form>

                <div className="overflow-hidden rounded-[var(--radius)] border border-border bg-card shadow-surface">
                  <div className="border-b border-border px-5 py-3">
                    <h3 className="text-xs font-bold text-foreground/85">
                      {isAr ? 'أحدث المصروفات المسجلة' : 'Recent Expenses'}
                    </h3>
                  </div>
                  <div className="divide-y divide-border">
                    {state.expenses.length === 0 ? (
                      <p className="px-5 py-6 text-center text-xs text-muted-foreground">
                        {isAr ? 'لا توجد مصروفات مسجلة بعد' : 'No expenses recorded yet'}
                      </p>
                    ) : recentExpenses.map((ex) => (
                      <div key={ex.id} className="flex items-center justify-between px-5 py-3 text-xs">
                        <div>
                          <div className="font-semibold text-foreground">{ex.description}</div>
                          <div className="text-muted-foreground">{ex.category}</div>
                        </div>
                        <span className="font-mono-num font-bold text-foreground">
                          {formatMoney(ex.amountMinor + ex.vatMinor, state.config.currency, lang)}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              </div>
            </div>
          )}

          {subTab === 'ledger' && (
            <div className="space-y-6">
              <div className="overflow-hidden rounded-[var(--radius)] border border-border bg-card shadow-surface">
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-5 py-3.5">
                  <div className="flex items-center gap-2">
                    <BookOpen strokeWidth={2.1} className="h-4 w-4 text-accent-foreground" />
                    <h2 className="text-sm font-bold text-foreground">
                      {isAr ? 'ميزان المراجعة (Trial Balance)' : 'Trial Balance'}
                    </h2>
                  </div>
                  <span
                    className={`inline-flex items-center gap-1.5 text-xs font-bold ${
                      trialBalance.isBalanced
                        ? 'text-accent-foreground'
                        : 'text-destructive dark:text-rose-400'
                    }`}
                  >
                    {trialBalance.isBalanced ? (
                      <CheckCircle2 strokeWidth={2.2} className="h-4 w-4 text-[#22c55e]" />
                    ) : (
                      <AlertTriangle strokeWidth={2.2} className="h-4 w-4 text-destructive" />
                    )}
                    {trialBalance.isBalanced
                      ? isAr
                        ? 'الميزان متوازن 100% (المدين = الدائن)'
                        : '100% Balanced (Dr = Cr)'
                      : isAr
                        ? 'غير متوازن'
                        : 'Unbalanced'}
                  </span>
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full text-sm">
                    <thead>
                      <tr className="border-b border-border bg-muted/45 text-xs text-muted-foreground">
                        <th className="px-4 py-3 text-start font-semibold">{isAr ? 'رقم الحساب' : 'Code'}</th>
                        <th className="px-4 py-3 text-start font-semibold">{isAr ? 'اسم الحساب' : 'Account Name'}</th>
                        <th className="px-4 py-3 text-start font-semibold">{isAr ? 'التصنيف' : 'Type'}</th>
                        <th className="px-4 py-3 text-end font-semibold">{isAr ? 'مدين (Debit)' : 'Debit'}</th>
                        <th className="px-4 py-3 text-end font-semibold">{isAr ? 'دائن (Credit)' : 'Credit'}</th>
                        <th className="px-4 py-3 text-end font-semibold">{isAr ? 'الرصيد الصافي' : 'Net Balance'}</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-border">
                      {trialBalance.rows.map((row) => (
                        <tr key={row.accountCode} className="transition-colors hover:bg-accent/35">
                          <td className="px-4 py-2.5 font-mono-num font-bold text-muted-foreground">
                            {row.accountCode}
                          </td>
                          <td className="px-4 py-2.5 font-medium text-foreground">
                            {isAr ? row.nameAr : row.nameEn}
                          </td>
                          <td className="px-4 py-2.5 text-xs text-muted-foreground">{row.type}</td>
                          <td className="px-4 py-2.5 text-end font-mono-num text-foreground/85">
                            {formatMoney(row.debitMinor, state.config.currency, lang)}
                          </td>
                          <td className="px-4 py-2.5 text-end font-mono-num text-foreground/85">
                            {formatMoney(row.creditMinor, state.config.currency, lang)}
                          </td>
                          <td className="px-4 py-2.5 text-end font-mono-num font-bold text-foreground">
                            {formatMoney(row.netBalanceMinor, state.config.currency, lang)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                    <tfoot>
                      <tr className="border-t-2 border-border bg-muted/65 font-bold">
                        <td colSpan={3} className="px-4 py-3 text-foreground">
                          {isAr ? 'الإجمالي الكلي' : 'Total'}
                        </td>
                        <td className="px-4 py-3 text-end font-mono-num text-foreground">
                          {formatMoney(trialBalance.totalDebitMinor, state.config.currency, lang)}
                        </td>
                        <td className="px-4 py-3 text-end font-mono-num text-foreground">
                          {formatMoney(trialBalance.totalCreditMinor, state.config.currency, lang)}
                        </td>
                        <td className={`px-4 py-3 text-end font-mono-num text-xs font-bold ${trialBalance.isBalanced ? 'text-accent-foreground' : 'text-destructive'}`}>
                          {trialBalance.isBalanced
                            ? '0.00'
                            : formatMoney(trialBalance.totalDebitMinor - trialBalance.totalCreditMinor, state.config.currency, lang)}
                        </td>
                      </tr>
                    </tfoot>
                  </table>
                </div>
              </div>

              <div className="overflow-hidden rounded-[var(--radius)] border border-border bg-card shadow-surface">
                <div className="border-b border-border px-5 py-3.5">
                  <h2 className="text-sm font-bold text-foreground">
                    {isAr ? `دفتر القيود اليومية (${state.journalEntries.length} قيد)` : `Journal Entries (${state.journalEntries.length})`}
                  </h2>
                </div>
                <div className="divide-y divide-border">
                  {state.journalEntries.length === 0 ? (
                    <p className="px-5 py-8 text-center text-xs text-muted-foreground">
                      {isAr ? 'لا توجد قيود يومية بعد' : 'No journal entries posted yet'}
                    </p>
                  ) : recentJournalEntries.map((je) => (
                    <div key={je.id} className="p-4">
                      <div className="flex items-center justify-between text-xs">
                        <div>
                          <span className="font-mono-num font-bold text-foreground">
                            {je.entryNumber}
                          </span>
                          <span className="mx-2 text-muted-foreground">·</span>
                          <span className="font-medium text-foreground/85">{je.memo}</span>
                        </div>
                        <span className="text-muted-foreground">
                          {new Date(je.createdAt).toLocaleString(isAr ? 'ar-SA' : 'en-GB', {
                            dateStyle: 'short',
                            timeStyle: 'short',
                          })}
                        </span>
                      </div>
                      <div className="mt-2 grid grid-cols-1 gap-1.5 sm:grid-cols-2">
                        {je.lines.map((l, idx) => {
                          const acc = accountsByCode.get(l.accountCode);
                          return (
                            <div
                              key={idx}
                              className="flex items-center justify-between rounded-lg bg-muted/65 px-2.5 py-1.5 text-xs"
                            >
                              <span className="text-foreground/85">
                                <span className="font-mono-num text-muted-foreground">{l.accountCode}</span>{' '}
                                {acc ? (isAr ? acc.nameAr : acc.nameEn) : l.accountCode}
                              </span>
                              <span
                                className={`font-mono-num font-bold ${
                                  l.debitMinor > 0
                                    ? 'text-foreground'
                                    : 'text-accent-foreground'
                                }`}
                              >
                                {l.debitMinor > 0
                                  ? `${isAr ? 'مدين' : 'Dr'} ${formatMoney(l.debitMinor, state.config.currency, lang)}`
                                  : `${isAr ? 'دائن' : 'Cr'} ${formatMoney(l.creditMinor, state.config.currency, lang)}`}
                              </span>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          )}

          {subTab === 'vat' && (
            <div className="w-full space-y-5">
              <div className="rounded-[var(--radius)] border border-border bg-card p-6 shadow-surface">
                <h2 className="text-base font-bold text-foreground">
                  {isAr
                    ? `ملخص إقرار ضريبة القيمة المضافة (${state.config.country === 'KSA' ? `هيئة الزكاة والضريبة ZATCA ${vatRateLabel}` : `مصلحة الضرائب المصرية ETA ${vatRateLabel}`})`
                    : `VAT Return Summary (${state.config.country === 'KSA' ? `ZATCA ${vatRateLabel}` : `ETA ${vatRateLabel}`})`}
                </h2>
                {state.config.vatNumber && (
                  <p className="mt-1 font-mono-num text-xs text-muted-foreground">
                    {isAr ? 'الرقم الضريبي:' : 'VAT / TRN:'} {state.config.vatNumber}
                  </p>
                )}
                <div className="mt-5 divide-y divide-border text-sm">
                  <div className="flex justify-between py-3">
                    <span className="text-muted-foreground">
                      {isAr ? 'المبيعات الخاضعة للضريبة (صافي)' : 'Taxable Sales (Net)'}
                    </span>
                    <span className="font-mono-num font-semibold text-foreground">
                      {formatMoney(summary.netRevenueMinor, state.config.currency, lang)}
                    </span>
                  </div>
                  <div className="flex justify-between py-3">
                    <span className="text-muted-foreground">
                      {isAr ? 'ضريبة المخرجات (المحصّلة من العملاء · حساب 2100)' : 'Output VAT Payable (Acc 2100)'}
                    </span>
                    <span className="font-mono-num font-semibold text-foreground">
                      {formatMoney(summary.outputVatMinor, state.config.currency, lang)}
                    </span>
                  </div>
                  <div className="flex justify-between py-3">
                    <span className="text-muted-foreground">
                      {isAr ? '(-) ضريبة المدخلات القابلة للخصم (المشتريات والمصروفات · حساب 1300)' : '(-) Recoverable Input VAT (Acc 1300)'}
                    </span>
                    <span className="font-mono-num font-bold text-accent-foreground">
                      -{formatMoney(summary.inputVatMinor, state.config.currency, lang)}
                    </span>
                  </div>
                  <div className="flex justify-between pt-4 text-base font-bold">
                    <span className="text-foreground">
                      {isAr ? 'صافي الضريبة المستحقة للسداد' : 'Net VAT Due for Filing'}
                    </span>
                    <span className="font-mono-num text-accent-foreground">
                      {formatMoney(summary.netVatPayableMinor, state.config.currency, lang)}
                    </span>
                  </div>
                </div>
              </div>
            </div>
          )}

          {subTab === 'shifts' && (
            <div className="space-y-6">
              {activeShift ? (
                <div className="space-y-4 rounded-[var(--radius)] border border-border bg-card p-5 shadow-surface">
                  <div className="flex flex-wrap items-center justify-between gap-4">
                    <div className="flex items-center gap-3.5">
                      <div className="flex h-11 w-11 items-center justify-center rounded-xl bg-accent text-accent-foreground">
                        <Clock strokeWidth={2.1} className="h-5 w-5" />
                      </div>
                      <div>
                        <div className="text-sm font-bold text-foreground">
                          {isAr ? `الوردية المفتوحة · ${activeShift.cashierName}` : `Active Shift · ${activeShift.cashierName}`}
                        </div>
                        <div className="text-xs text-muted-foreground">
                          {isAr ? 'عهدة الافتتاح:' : 'Opening Float:'}{' '}
                          <span className="font-mono-num font-bold text-foreground">
                            {formatMoney(activeShift.openingCashMinor, state.config.currency, lang)}
                          </span>
                          {' · '}
                          {new Date(activeShift.openedAt).toLocaleTimeString(isAr ? 'ar-SA' : 'en-GB', {
                            hour: '2-digit',
                            minute: '2-digit',
                          })}
                        </div>
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => setShowCloseShift(true)}
                      className="inline-flex items-center gap-1.5 rounded-xl bg-destructive px-4 py-2.5 text-xs font-bold text-destructive-foreground transition-opacity hover:opacity-90 active:scale-[0.98]"
                    >
                      <Lock strokeWidth={2.1} className="h-3.5 w-3.5" />
                      {isAr ? 'إقفال أعمى للوردية (تقرير Z)' : 'Blind Close Shift (Z-Report)'}
                    </button>
                  </div>

                  <form
                    onSubmit={handleShiftCashMovement}
                    className="grid grid-cols-1 gap-2.5 border-t border-border pt-4 sm:grid-cols-[auto_130px_1fr_auto]"
                  >
                    <div className="inline-flex rounded-xl border border-border bg-muted p-0.5">
                      <button
                        type="button"
                        onClick={() => setMvType('IN')}
                        className={`rounded-lg px-3 py-1.5 text-xs font-bold transition-colors ${
                          mvType === 'IN' ? 'bg-primary text-primary-foreground' : 'text-muted-foreground hover:text-foreground'
                        }`}
                      >
                        {isAr ? 'تغذية درج (+)' : 'Cash In (+)'}
                      </button>
                      <button
                        type="button"
                        onClick={() => setMvType('OUT')}
                        className={`rounded-lg px-3 py-1.5 text-xs font-bold transition-colors ${
                          mvType === 'OUT' ? 'bg-destructive text-destructive-foreground' : 'text-muted-foreground hover:text-foreground'
                        }`}
                      >
                        {isAr ? 'سحب نقد (-)' : 'Cash Out (-)'}
                      </button>
                    </div>
                    <input
                      required
                      type="number"
                      step="0.01"
                      min="0.01"
                      value={mvAmountStr}
                      onChange={(e) => setMvAmountStr(e.target.value)}
                      placeholder={isAr ? `المبلغ (${state.config.currency})` : `Amount (${state.config.currency})`}
                      className="h-9 rounded-xl border border-input bg-background px-3 font-mono-num text-xs text-foreground"
                    />
                    <input
                      value={mvReason}
                      onChange={(e) => setMvReason(e.target.value)}
                      placeholder={isAr ? 'السبب (مثل: فكة للدرج أو توريد نقدي)' : 'Reason (e.g. drawer change or cash drop)'}
                      className="h-9 rounded-xl border border-input bg-background px-3 text-xs text-foreground"
                    />
                    <button
                      type="submit"
                      disabled={submittingMv}
                      className="h-9 rounded-xl border border-border bg-card px-4 text-xs font-bold text-foreground transition-colors hover:bg-muted disabled:opacity-50"
                    >
                      {submittingMv ? (isAr ? 'جاري التسجيل...' : 'Saving...') : (isAr ? 'تسجيل الحركة' : 'Log Movement')}
                    </button>
                  </form>

                  {activeShift.cashMovements.length > 0 && (
                    <div className="divide-y divide-border rounded-xl border border-border bg-muted/35 text-xs">
                      {activeShift.cashMovements.slice(0, 6).map((mv) => (
                        <div key={mv.id} className="flex items-center justify-between px-3.5 py-2">
                          <div className="min-w-0">
                            <span className="font-semibold text-foreground">{mv.reason}</span>
                            <span className="ms-2 text-[11px] text-muted-foreground">
                              {new Date(mv.createdAt).toLocaleTimeString(isAr ? 'ar-SA' : 'en-GB', { hour: '2-digit', minute: '2-digit' })}
                            </span>
                          </div>
                          <span className={`font-mono-num font-bold ${mv.type === 'IN' ? 'text-accent-foreground' : 'text-destructive dark:text-rose-400'}`}>
                            {mv.type === 'IN' ? '+' : '-'}{formatMoney(mv.amountMinor, state.config.currency, lang)}
                          </span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              ) : (
                <form
                  onSubmit={handleOpenShift}
                  className="flex flex-wrap items-end gap-3 rounded-[var(--radius)] border border-border bg-card p-5 shadow-surface"
                >
                  <div>
                    <label className="mb-1 block text-xs font-semibold text-muted-foreground">
                      {isAr ? `عهدة الافتتاح في الدرج (${state.config.currency})` : 'Opening Drawer Cash'}
                    </label>
                    <input
                      type="number"
                      min="0"
                      step="1"
                      value={openFloatStr}
                      onChange={(e) => setOpenFloatStr(e.target.value)}
                      className="h-10 w-52 rounded-xl border border-input bg-card px-3 font-mono-num text-sm text-foreground"
                    />
                  </div>
                  <button
                    type="submit"
                    disabled={submittingShift}
                    className="inline-flex h-10 items-center gap-1.5 rounded-xl bg-primary px-4 text-xs font-bold text-primary-foreground shadow-2xs transition-colors hover:bg-[#9ee22d] disabled:opacity-50"
                  >
                    <Play strokeWidth={2.2} className="h-3.5 w-3.5" />
                    {submittingShift ? (isAr ? 'جاري الفتح...' : 'Opening...') : isAr ? 'فتح وردية جديدة' : 'Open New Shift'}
                  </button>
                </form>
              )}

              <div className="overflow-hidden rounded-[var(--radius)] border border-border bg-card shadow-surface">
                <div className="border-b border-border px-5 py-3.5">
                  <h2 className="text-sm font-bold text-foreground">
                    {isAr ? 'سجل الورديات وتقارير Z' : 'Shift History & Z-Reports'}
                  </h2>
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full text-sm">
                    <thead>
                      <tr className="border-b border-border bg-muted/45 text-xs text-muted-foreground">
                        <th className="px-4 py-3 text-start font-semibold">{isAr ? 'الكاشير' : 'Cashier'}</th>
                        <th className="px-4 py-3 text-start font-semibold">{isAr ? 'الحالة' : 'Status'}</th>
                        <th className="px-4 py-3 text-end font-semibold">{isAr ? 'النقد المتوقع' : 'Expected Cash'}</th>
                        <th className="px-4 py-3 text-end font-semibold">{isAr ? 'النقد الفعلي' : 'Counted Cash'}</th>
                        <th className="px-4 py-3 text-end font-semibold">{isAr ? 'العجز / الزيادة' : 'Variance'}</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-border">
                      {state.shifts.length === 0 ? (
                        <tr>
                          <td colSpan={5} className="px-4 py-8 text-center text-xs text-muted-foreground">
                            {isAr ? 'لا توجد ورديات مسجلة بعد' : 'No shifts recorded yet'}
                          </td>
                        </tr>
                      ) : state.shifts.map((sh) => (
                        <tr key={sh.id} className="transition-colors hover:bg-accent/35">
                          <td className="px-4 py-3 font-semibold text-foreground">
                            {sh.cashierName}
                          </td>
                          <td className="px-4 py-3 text-xs font-bold">
                            <span className={sh.status === 'OPEN' ? 'text-accent-foreground' : 'text-muted-foreground'}>
                              {sh.status === 'OPEN' ? (isAr ? 'مفتوحة الآن' : 'Open') : isAr ? 'مغلقة' : 'Closed'}
                            </span>
                          </td>
                          <td className="px-4 py-3 text-end font-mono-num text-foreground/85">
                            {sh.expectedCashMinor !== undefined
                              ? formatMoney(sh.expectedCashMinor, state.config.currency, lang)
                              : '—'}
                          </td>
                          <td className="px-4 py-3 text-end font-mono-num text-foreground/85">
                            {sh.declaredCashMinor !== undefined
                              ? formatMoney(sh.declaredCashMinor, state.config.currency, lang)
                              : '—'}
                          </td>
                          <td
                            className={`px-4 py-3 text-end font-mono-num font-bold ${
                              (sh.cashVarianceMinor ?? 0) === 0
                                ? 'text-accent-foreground'
                                : 'text-destructive dark:text-rose-400'
                            }`}
                          >
                            {sh.cashVarianceMinor !== undefined
                              ? formatMoney(sh.cashVarianceMinor, state.config.currency, lang)
                              : '—'}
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

      {showJeModal && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4"
          onClick={() => setShowJeModal(false)}
          role="dialog"
          aria-modal="true"
        >
          <form
            onSubmit={handlePostManualJournal}
            className="w-full max-w-md rounded-[var(--radius)] border border-border bg-popover p-5 shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b border-border pb-3">
              <h3 className="text-base font-bold text-popover-foreground">
                {isAr ? 'إضافة قيد يومية متوازن' : 'New Balanced Journal Entry'}
              </h3>
              <button
                type="button"
                onClick={() => setShowJeModal(false)}
                className="rounded-lg p-1 text-muted-foreground hover:bg-muted"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="mt-4 space-y-3">
              <div>
                <label className="mb-1 block text-xs font-semibold text-muted-foreground">
                  {isAr ? 'البيان (وصف القيد) *' : 'Memo *'}
                </label>
                <input
                  required
                  value={jeMemo}
                  onChange={(e) => setJeMemo(e.target.value)}
                  placeholder={isAr ? 'تحويل نقدية من الصندوق للبنك' : 'Cash deposit to bank'}
                  className="h-10 w-full rounded-xl border border-input bg-card px-3 text-sm text-foreground"
                />
              </div>
              <div>
                <label className="mb-1 block text-xs font-semibold text-muted-foreground">
                  {isAr ? 'الحساب المدين (Debit)' : 'Debit Account'}
                </label>
                <select
                  value={jeDrAcc}
                  onChange={(e) => setJeDrAcc(e.target.value)}
                  className="h-10 w-full rounded-xl border border-input bg-card px-3 text-sm text-foreground"
                >
                  {state.accounts.map((a) => (
                    <option key={a.code} value={a.code}>
                      {a.code} · {isAr ? a.nameAr : a.nameEn}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="mb-1 block text-xs font-semibold text-muted-foreground">
                  {isAr ? 'الحساب الدائن (Credit)' : 'Credit Account'}
                </label>
                <select
                  value={jeCrAcc}
                  onChange={(e) => setJeCrAcc(e.target.value)}
                  className="h-10 w-full rounded-xl border border-input bg-card px-3 text-sm text-foreground"
                >
                  {state.accounts.map((a) => (
                    <option key={a.code} value={a.code}>
                      {a.code} · {isAr ? a.nameAr : a.nameEn}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="mb-1 block text-xs font-semibold text-muted-foreground">
                  {isAr ? `المبلغ (${state.config.currency}) *` : 'Amount *'}
                </label>
                <input
                  required
                  type="number"
                  step="0.01"
                  min="0.01"
                  value={jeAmount}
                  onChange={(e) => setJeAmount(e.target.value)}
                  className="h-10 w-full rounded-xl border border-input bg-card px-3 font-mono-num text-sm text-foreground"
                />
              </div>
              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setShowJeModal(false)}
                  className="rounded-xl border border-border px-4 py-2 text-xs font-semibold text-foreground hover:bg-muted"
                >
                  {isAr ? 'إلغاء' : 'Cancel'}
                </button>
                <button
                  type="submit"
                  disabled={submittingJe}
                  className="rounded-xl bg-primary px-4 py-2 text-xs font-bold text-primary-foreground shadow-2xs hover:bg-[#9ee22d] disabled:opacity-50"
                >
                  {submittingJe ? (isAr ? 'جاري الترحيل...' : 'Posting...') : isAr ? 'ترحيل القيد' : 'Post Entry'}
                </button>
              </div>
            </div>
          </form>
        </div>
      )}

      {showCloseShift && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4"
          onClick={() => setShowCloseShift(false)}
          role="dialog"
          aria-modal="true"
        >
          <form
            onSubmit={handleCloseShift}
            className="w-full max-w-md rounded-[var(--radius)] border border-border bg-popover p-5 shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b border-border pb-3">
              <h3 className="text-base font-bold text-popover-foreground">
                {isAr ? 'إقفال الوردية الأعمى (تقرير Z)' : 'Blind Shift Close (Z-Report)'}
              </h3>
              <button
                type="button"
                onClick={() => setShowCloseShift(false)}
                className="rounded-lg p-1 text-muted-foreground hover:bg-muted"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="mt-4 space-y-3">
              <p className="text-xs text-muted-foreground">
                {isAr
                  ? 'أدخل المبالغ المعدودة فعلياً في الدرج وماكينة البطاقات؛ سيقوم النظام بمقارنتها مع المتوقع وحساب الفروقات تلقائياً.'
                  : 'Enter physically counted cash and terminal totals. Variance will be computed automatically.'}
              </p>
              <div>
                <label className="mb-1 block text-xs font-semibold text-muted-foreground">
                  {isAr ? 'النقد المعدود في الدرج *' : 'Counted Drawer Cash *'}
                </label>
                <input
                  required
                  type="number"
                  step="0.01"
                  min="0"
                  value={decCash}
                  onChange={(e) => setDecCash(e.target.value)}
                  className="h-10 w-full rounded-xl border border-input bg-card px-3 font-mono-num text-sm text-foreground"
                />
              </div>
              <div>
                <label className="mb-1 block text-xs font-semibold text-muted-foreground">
                  {isAr ? 'موازنة ماكينة مدى / البطاقات *' : 'Card / Mada Batch Total *'}
                </label>
                <input
                  required
                  type="number"
                  step="0.01"
                  min="0"
                  value={decCard}
                  onChange={(e) => setDecCard(e.target.value)}
                  className="h-10 w-full rounded-xl border border-input bg-card px-3 font-mono-num text-sm text-foreground"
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
                  value={decInsta}
                  onChange={(e) => setDecInsta(e.target.value)}
                  className="h-10 w-full rounded-xl border border-input bg-card px-3 font-mono-num text-sm text-foreground"
                />
              </div>
              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setShowCloseShift(false)}
                  className="rounded-xl border border-border px-4 py-2 text-xs font-semibold text-foreground hover:bg-muted"
                >
                  {isAr ? 'إلغاء' : 'Cancel'}
                </button>
                <button
                  type="submit"
                  disabled={submittingShift}
                  className="rounded-xl bg-destructive px-4 py-2 text-xs font-bold text-destructive-foreground hover:opacity-90 disabled:opacity-50"
                >
                  {submittingShift ? (isAr ? 'جاري الإقفال...' : 'Closing...') : isAr ? 'اعتماد الإقفال' : 'Confirm Close'}
                </button>
              </div>
            </div>
          </form>
        </div>
      )}
    </div>
  );
};
