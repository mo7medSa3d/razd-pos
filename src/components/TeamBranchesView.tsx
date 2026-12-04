import React, { useMemo, useState } from 'react';
import {
  Building2,
  Clock,
  Wallet,
  ShieldAlert,
  LogIn,
  LogOut,
  Plus,
  CheckCircle2,
  Lock,
} from 'lucide-react';
import type { ErpState, StaffUser } from '../types/erp';
import { computeStaffCommissions, formatMoney } from '../lib/erpEngine';
import { apiPost } from '../lib/api';

interface TeamBranchesViewProps {
  state: ErpState;
  activeUser: StaffUser;
  lang: 'ar' | 'en';
  onStateRefresh: (nextState: ErpState) => void;
  onNotify: (msg: string, tone?: 'ok' | 'error') => void;
}

export const TeamBranchesView: React.FC<TeamBranchesViewProps> = ({
  state,
  activeUser,
  lang,
  onStateRefresh,
  onNotify,
}) => {
  const isAr = lang === 'ar';
  const [subTab, setSubTab] = useState<'team' | 'branches' | 'audit'>('team');
  const [auditFilter, setAuditFilter] = useState<'ALL' | 'SENSITIVE'>('ALL');

  const [brCode, setBrCode] = useState('');
  const [brNameAr, setBrNameAr] = useState('');
  const [brCity, setBrCity] = useState('الدمام');
  const [brType, setBrType] = useState<'STORE' | 'WAREHOUSE'>('STORE');
  const [brPhone, setBrPhone] = useState('');

  const [periodLabel, setPeriodLabel] = useState(
    new Date().toLocaleDateString('ar-SA', { month: 'long', year: 'numeric' })
  );

  const [busyUserId, setBusyUserId] = useState<string | null>(null);
  const [runningPayroll, setRunningPayroll] = useState(false);
  const [switchingBranchId, setSwitchingBranchId] = useState<string | null>(null);
  const [addingBranch, setAddingBranch] = useState(false);

  const safeNum = (v: number | undefined): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
  const isManagerOrOwner = activeUser.role === 'OWNER' || activeUser.role === 'MANAGER';

  const payrollPreview = useMemo(
    () => computeStaffCommissions(state.users, state.invoices),
    [state.users, state.invoices]
  );

  const { totalPayrollMinor, totalCommMinor, payrollByUserId } = useMemo(() => {
    let payroll = 0;
    let comm = 0;
    const byUserId = new Map<string, (typeof payrollPreview)[number]>();
    for (const item of payrollPreview) {
      payroll += safeNum(item.totalMinor);
      comm += safeNum(item.commissionMinor);
      byUserId.set(item.userId, item);
    }
    return { totalPayrollMinor: payroll, totalCommMinor: comm, payrollByUserId: byUserId };
  }, [payrollPreview]);

  const branchStockById = useMemo(() => {
    const map = new Map<string, number>();
    for (const br of state.branches) {
      const isActive = state.config.activeBranchId === br.id;
      let count = 0;
      for (const p of state.products) {
        count += p.branchStock?.[br.id] ?? (isActive ? p.stockQty : 0);
      }
      map.set(br.id, count);
    }
    return map;
  }, [state.branches, state.products, state.config.activeBranchId]);

  const handleToggleAttendance = async (userId: string) => {
    if (busyUserId) return;
    setBusyUserId(userId);
    try {
      const res = await apiPost<{ action: 'CLOCK_IN' | 'CLOCK_OUT'; user: StaffUser; state: ErpState }>(
        '/api/attendance/toggle',
        { userId }
      );
      onStateRefresh(res.state);
      onNotify(
        res.action === 'CLOCK_IN'
          ? isAr
            ? `تم تسجيل حضور ${res.user.name} بنجاح`
            : `${res.user.name} clocked in`
          : isAr
            ? `تم تسجيل انصراف ${res.user.name} واحتساب الساعات`
            : `${res.user.name} clocked out`,
        'ok'
      );
    } catch (err) {
      onNotify(err instanceof Error ? err.message : isAr ? 'تعذر تحديث الحضور. حاول مرة أخرى.' : 'Could not update attendance. Try again.', 'error');
    } finally {
      setBusyUserId(null);
    }
  };

  const handleRunPayroll = async () => {
    if (runningPayroll || totalPayrollMinor <= 0) return;
    if (!periodLabel.trim()) {
      onNotify(isAr ? 'أدخل فترة مسير الرواتب' : 'Enter a payroll period label', 'error');
      return;
    }
    setRunningPayroll(true);
    try {
      const res = await apiPost<{ state: ErpState }>('/api/payroll/run', {
        periodLabel: periodLabel.trim(),
        userId: activeUser.id,
      });
      onStateRefresh(res.state);
      onNotify(
        isAr
          ? 'تم اعتماد وصرف مسير الرواتب والعمولات وترحيل القيد المحاسبي تلقائياً'
          : 'Payroll & commissions disbursed & posted to GL',
        'ok'
      );
    } catch (err) {
      onNotify(err instanceof Error ? err.message : isAr ? 'تعذر اعتماد الرواتب. حاول مرة أخرى.' : 'Could not disburse payroll. Try again.', 'error');
    } finally {
      setRunningPayroll(false);
    }
  };

  const handleSwitchBranch = async (branchId: string) => {
    if (switchingBranchId) return;
    setSwitchingBranchId(branchId);
    try {
      const res = await apiPost<{ branch: { nameAr: string; nameEn?: string }; state: ErpState }>(
        `/api/branches/${branchId}/switch`,
        { userId: activeUser.id }
      );
      onStateRefresh(res.state);
      const branchLabel = isAr ? res.branch.nameAr : res.branch.nameEn || res.branch.nameAr;
      onNotify(
        isAr ? `تم التبديل إلى ${branchLabel}` : `Switched active branch to ${branchLabel}`,
        'ok'
      );
    } catch (err) {
      onNotify(err instanceof Error ? err.message : isAr ? 'تعذر تبديل الفرع. حاول مرة أخرى.' : 'Could not switch branch. Try again.', 'error');
    } finally {
      setSwitchingBranchId(null);
    }
  };

  const handleAddBranch = async (e: React.FormEvent) => {
    e.preventDefault();
    if (addingBranch) return;
    const code = brCode.trim().toUpperCase();
    const nameAr = brNameAr.trim();
    if (!code || !nameAr) {
      onNotify(isAr ? 'أدخل رمز واسم الفرع' : 'Enter branch code and name', 'error');
      return;
    }
    if (state.branches.some((b) => b.code.toUpperCase() === code)) {
      onNotify(isAr ? 'رمز الفرع مستخدم مسبقاً. أدخل رمزاً مختلفاً.' : 'Branch code already exists. Enter a unique code.', 'error');
      return;
    }
    setAddingBranch(true);
    try {
      const res = await apiPost<{ state: ErpState }>('/api/branches', {
        code,
        nameAr,
        city: brCity.trim(),
        type: brType,
        phone: brPhone.trim(),
        userId: activeUser.id,
      });
      setBrCode('');
      setBrNameAr('');
      setBrPhone('');
      onStateRefresh(res.state);
      onNotify(isAr ? 'تمت إضافة الفرع الجديد وتفعيل أرصدته' : 'New branch created', 'ok');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : isAr ? 'تعذر إضافة الفرع. حاول مرة أخرى.' : 'Could not create branch. Try again.', 'error');
    } finally {
      setAddingBranch(false);
    }
  };

  const filteredAudits = useMemo(() => {
    if (auditFilter === 'SENSITIVE') {
      return state.auditLogs.filter((a) => a.severity === 'SENSITIVE');
    }
    return state.auditLogs;
  }, [state.auditLogs, auditFilter]);

  return (
    <div className="flex h-full flex-col overflow-hidden bg-background">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border bg-card px-5 py-3 lg:px-6">
        <div className="flex min-w-0 max-w-full flex-wrap items-center gap-3">
          <h1 className="shrink-0 text-base font-bold text-foreground sm:text-lg">
            {isAr ? 'الفريق والفروع والرقابة' : 'Team, Branches & Audit'}
          </h1>
          <div className="no-scrollbar flex max-w-full items-center gap-1 overflow-x-auto rounded-xl border border-border bg-muted p-1">
            {(
              [
                { id: 'team', label: isAr ? 'الحضور والرواتب والعمولات' : 'HR, Attendance & Payroll' },
                { id: 'branches', label: isAr ? `الفروع والمستودعات (${state.branches.length})` : `Branches (${state.branches.length})` },
                { id: 'audit', label: isAr ? `سجل الرقابة (${state.auditLogs.length})` : `Audit Log (${state.auditLogs.length})` },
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
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto p-4 lg:p-6">
        <div className="w-full space-y-6">
          {subTab === 'team' && (
            <>
              <div className="flex flex-wrap items-center justify-between gap-4 rounded-[var(--radius)] border border-border bg-card p-5 shadow-surface">
                <div>
                  <div className="flex items-center gap-2 text-sm font-bold text-foreground">
                    <Wallet strokeWidth={2.1} className="h-4 w-4 text-accent-foreground" />
                    {isAr ? 'مسير الرواتب وعمولات المبيعات الحية' : 'Live Payroll & POS Sales Commissions'}
                  </div>
                  <p className="mt-1 text-xs text-muted-foreground">
                    {isAr
                      ? `إجمالي المستحقات الحالية: ${formatMoney(totalPayrollMinor, state.config.currency, lang)} (تشمل عمولات مبيعات ${formatMoney(totalCommMinor, state.config.currency, lang)})`
                      : `Total due: ${formatMoney(totalPayrollMinor, state.config.currency, lang)} (incl. ${formatMoney(totalCommMinor, state.config.currency, lang)} commissions)`}
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-2.5">
                  <input
                    value={periodLabel}
                    onChange={(e) => setPeriodLabel(e.target.value)}
                    aria-label={isAr ? 'فترة المسير' : 'Payroll Period'}
                    className="h-9 w-40 rounded-xl border border-input bg-muted px-3 text-xs font-semibold text-foreground"
                  />
                  {isManagerOrOwner ? (
                    <button
                      type="button"
                      disabled={runningPayroll || totalPayrollMinor <= 0}
                      onClick={handleRunPayroll}
                      className="inline-flex h-9 items-center gap-1.5 rounded-xl bg-primary px-4 text-xs font-bold text-primary-foreground shadow-2xs transition-colors hover:bg-[#9ee22d] disabled:opacity-50"
                    >
                      <CheckCircle2 strokeWidth={2.2} className="h-3.5 w-3.5" />
                      {runningPayroll
                        ? isAr
                          ? 'جاري الصرف...'
                          : 'Disbursing...'
                        : isAr
                          ? 'اعتماد وصرف الرواتب والعمولات'
                          : 'Disburse Payroll to GL'}
                    </button>
                  ) : (
                    <span className="inline-flex h-9 items-center gap-1.5 rounded-xl border border-border bg-muted px-3 text-xs font-semibold text-muted-foreground">
                      <Lock strokeWidth={2.1} className="h-3.5 w-3.5" />
                      {isAr ? 'يتطلب صلاحية مدير أو مالك' : 'Manager/Owner only'}
                    </span>
                  )}
                </div>
              </div>

              <div className="overflow-hidden rounded-[var(--radius)] border border-border bg-card shadow-surface">
                <div className="overflow-x-auto">
                  <table className="w-full min-w-[700px] text-sm">
                    <thead>
                      <tr className="border-b border-border bg-muted/45 text-xs text-muted-foreground">
                        <th className="whitespace-nowrap px-4 py-3 text-start font-semibold">{isAr ? 'الموظف والدور' : 'Staff & Role'}</th>
                        <th className="whitespace-nowrap px-4 py-3 text-start font-semibold">{isAr ? 'حالة الدوام' : 'Shift Status'}</th>
                        <th className="whitespace-nowrap px-4 py-3 text-end font-semibold">{isAr ? 'مبيعات الموظف' : 'Attributed Sales'}</th>
                        <th className="whitespace-nowrap px-4 py-3 text-end font-semibold">{isAr ? 'الراتب الأساسي' : 'Base Salary'}</th>
                        <th className="whitespace-nowrap px-4 py-3 text-end font-semibold">{isAr ? 'العمولة المستحقة' : 'Commission'}</th>
                        <th className="whitespace-nowrap px-4 py-3 text-end font-semibold">{isAr ? 'الإجمالي' : 'Total Due'}</th>
                        <th className="whitespace-nowrap px-4 py-3 text-end font-semibold">{isAr ? 'الحضور' : 'Attendance'}</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-border">
                      {state.users.map((u) => {
                        const row = payrollByUserId.get(u.id);
                        const isIn = Boolean(u.clockedInAt);
                        return (
                          <tr key={u.id} className="transition-colors hover:bg-accent/35">
                            <td className="px-4 py-3">
                              <div className="font-semibold text-foreground">{u.name}</div>
                              <div className="text-[11px] text-muted-foreground">
                                {u.role} · {isAr ? `عمولة ${(safeNum(u.commissionBps) / 100).toFixed(1)}%` : `${(safeNum(u.commissionBps) / 100).toFixed(1)}% comm`}
                              </div>
                            </td>
                            <td className="px-4 py-3 text-xs">
                              {isIn ? (
                                <span className="font-bold text-accent-foreground">
                                  {isAr ? 'على رأس العمل' : 'Clocked In'}
                                  {(() => {
                                    const d = new Date(u.clockedInAt!);
                                    return Number.isNaN(d.getTime())
                                      ? ''
                                      : ` · ${d.toLocaleTimeString(isAr ? 'ar-SA' : 'en-GB', {
                                          hour: '2-digit',
                                          minute: '2-digit',
                                        })}`;
                                  })()}
                                </span>
                              ) : (
                                <span className="text-muted-foreground">{isAr ? 'غير مسجل حضور' : 'Off Shift'}</span>
                              )}
                            </td>
                            <td className="px-4 py-3 text-end font-mono-num text-foreground/85">
                              {formatMoney(safeNum(row?.salesMinor), state.config.currency, lang)}
                            </td>
                            <td className="px-4 py-3 text-end font-mono-num text-foreground/85">
                              {formatMoney(safeNum(u.baseSalaryMinor), state.config.currency, lang)}
                            </td>
                            <td className="px-4 py-3 text-end font-mono-num font-bold text-accent-foreground">
                              +{formatMoney(safeNum(row?.commissionMinor), state.config.currency, lang)}
                            </td>
                            <td className="px-4 py-3 text-end font-mono-num font-bold text-foreground">
                              {formatMoney(safeNum(row?.totalMinor ?? u.baseSalaryMinor), state.config.currency, lang)}
                            </td>
                            <td className="px-4 py-3 text-end">
                              <button
                                type="button"
                                disabled={busyUserId !== null}
                                onClick={() => handleToggleAttendance(u.id)}
                                className={`inline-flex h-8 items-center gap-1.5 rounded-xl px-3 text-xs font-bold transition-colors disabled:opacity-50 ${
                                  isIn
                                    ? 'border border-amber-500/35 bg-amber-500/10 text-amber-700 hover:bg-amber-500/20 dark:text-amber-300'
                                    : 'border border-border bg-card text-foreground hover:bg-muted'
                                }`}
                              >
                                {isIn ? <LogOut strokeWidth={2.1} className="h-3.5 w-3.5" /> : <LogIn strokeWidth={2.1} className="h-3.5 w-3.5" />}
                                {isIn ? (isAr ? 'تسجيل انصراف' : 'Clock Out') : isAr ? 'تسجيل حضور' : 'Clock In'}
                              </button>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>

              <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
                <div className="rounded-[var(--radius)] border border-border bg-card p-5 shadow-surface">
                  <div className="flex items-center gap-2 border-b border-border pb-3">
                    <Clock strokeWidth={2.1} className="h-4 w-4 text-accent-foreground" />
                    <h2 className="text-sm font-bold text-foreground">
                      {isAr ? 'سجل الحضور والانصراف' : 'Recent Attendance Logs'}
                    </h2>
                  </div>
                  <div className="mt-3 divide-y divide-border text-xs">
                    {state.attendanceLogs.length === 0 ? (
                      <p className="py-6 text-center text-muted-foreground">
                        {isAr ? 'لا توجد سجلات حضور بعد' : 'No attendance logs yet'}
                      </p>
                    ) : state.attendanceLogs.slice(0, 6).map((a) => (
                      <div key={a.id} className="flex items-center justify-between py-2.5">
                        <div>
                          <div className="font-semibold text-foreground">{a.userName}</div>
                          <div className="text-muted-foreground">
                            {new Date(a.clockIn).toLocaleString(isAr ? 'ar-SA' : 'en-GB', {
                              dateStyle: 'short',
                              timeStyle: 'short',
                            })}
                          </div>
                        </div>
                        <div className="font-semibold text-foreground/85">
                          {a.clockOut && typeof a.durationMinutes === 'number' && Number.isFinite(a.durationMinutes) ? (
                            <span className="font-mono-num">
                              {`${Math.floor(a.durationMinutes / 60)}h ${a.durationMinutes % 60}m`}
                            </span>
                          ) : (
                            <span className="font-bold text-accent-foreground">
                              {isAr ? 'نشط الآن' : 'Active'}
                            </span>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>

                <div className="rounded-[var(--radius)] border border-border bg-card p-5 shadow-surface">
                  <div className="flex items-center gap-2 border-b border-border pb-3">
                    <Wallet strokeWidth={2.1} className="h-4 w-4 text-[#22c55e]" />
                    <h2 className="text-sm font-bold text-foreground">
                      {isAr ? 'مسيرات الرواتب المعتمدة والمرحّلة' : 'Disbursed Payroll History'}
                    </h2>
                  </div>
                  {state.payrollRuns.length === 0 ? (
                    <p className="py-8 text-center text-xs text-muted-foreground">
                      {isAr
                        ? 'لم يتم صرف مسير رواتب بعد · اضغط "اعتماد وصرف الرواتب" للترحيل المباشر لدفتر الأستاذ.'
                        : 'No payroll runs yet · click Disburse Payroll to post to the General Ledger.'}
                    </p>
                  ) : (
                    <div className="mt-3 divide-y divide-border text-xs">
                      {state.payrollRuns.map((pr) => (
                        <div key={pr.id} className="flex items-center justify-between py-2.5">
                          <div>
                            <div className="font-semibold text-foreground">
                              {pr.periodLabel} · {pr.staffCount} {isAr ? 'موظفين' : 'staff'}
                            </div>
                            <div className="text-muted-foreground">
                              {isAr ? `بواسطة ${pr.createdBy}` : `By ${pr.createdBy}`}
                            </div>
                          </div>
                          <div className="font-mono-num font-bold text-foreground">
                            {formatMoney(pr.grandTotalMinor, state.config.currency, lang)}
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            </>
          )}

          {subTab === 'branches' && (
            <div className="grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)]">
              <div className="space-y-3">
                {state.branches.map((br) => {
                  const isActive = state.config.activeBranchId === br.id;
                  const branchStockCount = branchStockById.get(br.id) ?? 0;
                  return (
                    <div
                      key={br.id}
                      className={`flex flex-wrap items-center justify-between gap-4 rounded-[var(--radius)] border bg-card p-5 shadow-surface ${
                        isActive
                          ? 'border-primary ring-2 ring-primary/25'
                          : 'border-border'
                      }`}
                    >
                      <div>
                        <div className="flex items-center gap-2">
                          <Building2 strokeWidth={2.1} className="h-4 w-4 text-accent-foreground" />
                          <span className="text-sm font-bold text-foreground">
                            {isAr ? br.nameAr : br.nameEn}
                          </span>
                          <span className="font-mono-num text-xs text-muted-foreground">{br.code}</span>
                        </div>
                        <div className="mt-1 text-xs text-muted-foreground">
                          {br.city} · {br.type === 'WAREHOUSE' ? (isAr ? 'مستودع مركزي' : 'Warehouse') : isAr ? 'فرع بيع' : 'Retail Store'} ·{' '}
                          <span className="font-mono-num font-bold text-foreground">
                            {branchStockCount} {isAr ? 'وحدة مخزون' : 'units'}
                          </span>
                        </div>
                      </div>
                      {isActive ? (
                        <span className="rounded-lg bg-accent px-2.5 py-1 text-xs font-bold text-accent-foreground">
                          {isAr ? 'الفرع النشط حالياً' : 'Active Branch'}
                        </span>
                      ) : (
                        <button
                          type="button"
                          disabled={switchingBranchId !== null}
                          onClick={() => handleSwitchBranch(br.id)}
                          className="h-9 rounded-xl border border-border bg-muted px-3.5 text-xs font-bold text-foreground transition-colors hover:bg-accent hover:text-accent-foreground disabled:opacity-50"
                        >
                          {switchingBranchId === br.id
                            ? isAr
                              ? 'جاري التبديل...'
                              : 'Switching...'
                            : isAr
                              ? 'التبديل لهذا الفرع'
                              : 'Switch to Branch'}
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>

              <form
                onSubmit={handleAddBranch}
                className="h-fit rounded-[var(--radius)] border border-border bg-card p-5 shadow-surface"
              >
                <div className="flex items-center gap-2 border-b border-border pb-3">
                  <Plus strokeWidth={2.4} className="h-4 w-4 text-accent-foreground" />
                  <h2 className="text-sm font-bold text-foreground">
                    {isAr ? 'فتح فرع أو مستودع جديد' : 'Add Store or Warehouse'}
                  </h2>
                </div>
                <div className="mt-4 space-y-3">
                  <div className="grid grid-cols-3 gap-2">
                    <input
                      required
                      value={brCode}
                      onChange={(e) => setBrCode(e.target.value)}
                      placeholder="DMM-03"
                      className="h-10 rounded-xl border border-input bg-card px-3 font-mono-num text-sm text-foreground"
                    />
                    <input
                      required
                      value={brNameAr}
                      onChange={(e) => setBrNameAr(e.target.value)}
                      placeholder={isAr ? 'اسم الفرع (فرع الخبر...)' : 'Branch name'}
                      className="col-span-2 h-10 rounded-xl border border-input bg-card px-3 text-sm text-foreground"
                    />
                  </div>
                  <div className="grid grid-cols-2 gap-2">
                    <input
                      value={brCity}
                      onChange={(e) => setBrCity(e.target.value)}
                      placeholder={isAr ? 'المدينة' : 'City'}
                      className="h-10 rounded-xl border border-input bg-card px-3 text-sm text-foreground"
                    />
                    <select
                      value={brType}
                      onChange={(e) => setBrType(e.target.value as 'STORE' | 'WAREHOUSE')}
                      className="h-10 rounded-xl border border-input bg-card px-3 text-sm text-foreground"
                    >
                      <option value="STORE">{isAr ? 'فرع بيع (Store)' : 'Retail Store'}</option>
                      <option value="WAREHOUSE">{isAr ? 'مستودع (Warehouse)' : 'Warehouse'}</option>
                    </select>
                  </div>
                  <input
                    value={brPhone}
                    onChange={(e) => setBrPhone(e.target.value)}
                    placeholder={isAr ? 'رقم التواصل' : 'Phone'}
                    className="h-10 w-full rounded-xl border border-input bg-card px-3 font-mono-num text-sm text-foreground"
                  />
                  <button
                    type="submit"
                    disabled={!isManagerOrOwner || addingBranch}
                    className="h-10 w-full rounded-xl bg-primary text-xs font-bold text-primary-foreground shadow-2xs transition-colors hover:bg-[#9ee22d] disabled:opacity-40"
                  >
                    {addingBranch ? (isAr ? 'جاري الإنشاء...' : 'Creating...') : isAr ? 'إنشاء الفرع' : 'Create Branch'}
                  </button>
                </div>
              </form>
            </div>
          )}

          {subTab === 'audit' && (
            <div className="overflow-hidden rounded-[var(--radius)] border border-border bg-card shadow-surface">
              <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border px-5 py-3.5">
                <div className="flex items-center gap-2">
                  <ShieldAlert strokeWidth={2.1} className="h-4 w-4 text-accent-foreground" />
                  <h2 className="text-sm font-bold text-foreground">
                    {isAr ? 'سجل الرقابة والتدقيق غير القابل للتعديل (Audit Trail)' : 'Immutable Security Audit Log'}
                  </h2>
                </div>
                <div className="flex items-center gap-1 rounded-xl border border-border bg-muted p-0.5">
                  <button
                    type="button"
                    onClick={() => setAuditFilter('ALL')}
                    className={`rounded-lg px-2.5 py-1 text-xs font-bold ${
                      auditFilter === 'ALL'
                        ? 'bg-primary text-primary-foreground shadow-2xs'
                        : 'text-muted-foreground hover:text-foreground'
                    }`}
                  >
                    {isAr ? 'جميع العمليات' : 'All Actions'}
                  </button>
                  <button
                    type="button"
                    onClick={() => setAuditFilter('SENSITIVE')}
                    className={`rounded-lg px-2.5 py-1 text-xs font-bold ${
                      auditFilter === 'SENSITIVE'
                        ? 'bg-primary text-primary-foreground shadow-2xs'
                        : 'text-muted-foreground hover:text-foreground'
                    }`}
                  >
                    {isAr ? 'الحساسة فقط' : 'Sensitive Only'}
                  </button>
                </div>
              </div>
              <div className="divide-y divide-border">
                {filteredAudits.length === 0 ? (
                  <p className="px-5 py-8 text-center text-xs text-muted-foreground">
                    {isAr ? 'لا توجد سجلات رقابة مطابقة' : 'No matching audit entries'}
                  </p>
                ) : filteredAudits.map((a) => (
                  <div key={a.id} className="flex flex-wrap items-center justify-between gap-3 px-5 py-3 text-xs">
                    <div>
                      <div className="flex items-center gap-2">
                        <span
                          className={`font-mono-num font-bold ${
                            a.severity === 'SENSITIVE'
                              ? 'text-amber-600 dark:text-amber-400'
                              : 'text-accent-foreground'
                          }`}
                        >
                          {a.actionType}
                        </span>
                        <span className="font-semibold text-foreground">
                          {a.summary}
                        </span>
                      </div>
                      <div className="mt-0.5 text-muted-foreground">
                        {a.userName} ({a.userRole}) · {a.branchName}
                      </div>
                    </div>
                    <div className="font-mono-num text-muted-foreground">
                      {new Date(a.timestamp).toLocaleString(isAr ? 'ar-SA' : 'en-GB', {
                        dateStyle: 'short',
                        timeStyle: 'short',
                      })}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
