import React, { useEffect, useState } from 'react';
import {
  ShieldCheck,
  Users,
  Tag,
  Download,
  RotateCcw,
  Sun,
  Moon,
  Globe,
  Building,
  Printer,
} from 'lucide-react';
import type { CountryCode, ErpState, StaffUser, UserRole } from '../types/erp';
import { formatMoney } from '../lib/erpEngine';
import { apiPost } from '../lib/api';

interface SettingsViewProps {
  state: ErpState;
  activeUser: StaffUser;
  lang: 'ar' | 'en';
  darkMode: boolean;
  onToggleLang: () => void;
  onToggleDark: () => void;
  onOpenOnboarding?: () => void;
  onStateRefresh: (nextState: ErpState) => void;
  onNotify: (msg: string, tone?: 'ok' | 'error') => void;
}

export const SettingsView: React.FC<SettingsViewProps> = ({
  state,
  activeUser,
  lang,
  darkMode,
  onToggleLang,
  onToggleDark,
  onOpenOnboarding,
  onStateRefresh,
  onNotify,
}) => {
  const isAr = lang === 'ar';

  const [sellerName, setSellerName] = useState(state.config.sellerName);
  const [branchName, setBranchName] = useState(state.config.branchName);
  const [vatNumber, setVatNumber] = useState(state.config.vatNumber);
  const [country, setCountry] = useState<CountryCode>(state.config.country);
  const [receiptFooter, setReceiptFooter] = useState(state.config.receiptFooter ?? '');
  const [printerIp, setPrinterIp] = useState(state.config.printerIp ?? '');
  const [printerPort, setPrinterPort] = useState(String(state.config.printerPort ?? 9100));
  const [openDrawerOnCash, setOpenDrawerOnCash] = useState(Boolean(state.config.openDrawerOnCash));
  const [testingPrinter, setTestingPrinter] = useState(false);
  const [togglingStaffId, setTogglingStaffId] = useState<string | null>(null);
  const canManageStaff = activeUser.role === 'OWNER' || activeUser.role === 'MANAGER';

  const [staffName, setStaffName] = useState('');
  const [staffRole, setStaffRole] = useState<UserRole>('CASHIER');
  const [staffPin, setStaffPin] = useState('');

  const [cpCode, setCpCode] = useState('');
  const [cpType, setCpType] = useState<'PERCENT' | 'FIXED'>('PERCENT');
  const [cpVal, setCpVal] = useState('10');

  const [savingConfig, setSavingConfig] = useState(false);
  const [drainingTax, setDrainingTax] = useState(false);
  const [addingStaff, setAddingStaff] = useState(false);
  const [savingCoupon, setSavingCoupon] = useState(false);
  const [togglingCouponId, setTogglingCouponId] = useState<string | null>(null);
  const [confirmReset, setConfirmReset] = useState(false);
  const [resettingWorkspace, setResettingWorkspace] = useState(false);

  // Keep form inputs in sync when backend config changes (e.g. workspace reset or branch switch)
  useEffect(() => {
    setSellerName(state.config.sellerName);
    setBranchName(state.config.branchName);
    setVatNumber(state.config.vatNumber);
    setCountry(state.config.country);
    setReceiptFooter(state.config.receiptFooter ?? '');
    setPrinterIp(state.config.printerIp ?? '');
    setPrinterPort(String(state.config.printerPort ?? 9100));
    setOpenDrawerOnCash(Boolean(state.config.openDrawerOnCash));
  }, [
    state.config.sellerName,
    state.config.branchName,
    state.config.vatNumber,
    state.config.country,
    state.config.receiptFooter,
    state.config.printerIp,
    state.config.printerPort,
    state.config.openDrawerOnCash,
  ]);

  const pendingTaxCount = state.invoices.filter((i) => i.taxStatus !== 'SUBMITTED').length;
  const activeVatPct = Math.min(100, Math.max(0, (Number.isFinite(state.config.vatBps) ? state.config.vatBps : 0) / 100));

  const handleSaveConfig = async (e: React.FormEvent) => {
    e.preventDefault();
    if (savingConfig) return;
    const cleanSeller = sellerName.trim();
    const cleanBranch = branchName.trim();
    const cleanVat = vatNumber.replace(/[\s-]+/g, '');
    if (!cleanSeller || !cleanBranch) {
      onNotify(isAr ? 'اسم المنشأة واسم الفرع مطلوبان' : 'Business name and branch name are required', 'error');
      return;
    }
    const validVat = country === 'KSA' ? /^3\d{13}3$/.test(cleanVat) : /^\d{9}$/.test(cleanVat);
    if (!validVat) {
      onNotify(
        country === 'KSA'
          ? isAr
            ? 'الرقم الضريبي السعودي (ZATCA) يجب أن يتكون من 15 رقماً يبدأ وينتهي بـ 3'
            : 'KSA ZATCA VAT number must be 15 digits starting and ending with 3'
          : isAr
            ? 'رقم التسجيل الضريبي المصري (ETA) يجب أن يتكون من 9 أرقام'
            : 'Egypt ETA TRN must be exactly 9 digits',
        'error'
      );
      return;
    }
    const cleanPort = printerPort.trim() ? Number(printerPort.trim()) : 9100;
    if (!Number.isInteger(cleanPort) || cleanPort < 1 || cleanPort > 65535) {
      onNotify(isAr ? 'منفذ الطابعة يجب أن يكون بين 1 و 65535' : 'Printer port must be between 1 and 65535', 'error');
      return;
    }
    setSavingConfig(true);
    try {
      const res = await apiPost<{ state: ErpState }>('/api/config', {
        sellerName: cleanSeller,
        branchName: cleanBranch,
        vatNumber: cleanVat,
        country,
        receiptFooter: receiptFooter.trim(),
        printerIp: printerIp.trim(),
        printerPort: cleanPort,
        openDrawerOnCash,
      });
      onStateRefresh(res.state);
      onNotify(
        isAr
          ? `تم حفظ إعدادات المنشأة (${country === 'KSA' ? 'السعودية 15% ر.س' : 'مصر 14% ج.م'})`
          : 'Organization & tax profile updated',
        'ok'
      );
    } catch (err) {
      onNotify(err instanceof Error ? err.message : isAr ? 'تعذر حفظ الإعدادات. حاول مرة أخرى.' : 'Could not save settings. Try again.', 'error');
    } finally {
      setSavingConfig(false);
    }
  };

  const handleTestPrinter = async () => {
    if (testingPrinter) return;
    const host = printerIp.trim();
    const port = printerPort.trim() ? Number(printerPort.trim()) : 9100;
    if (!host) {
      onNotify(isAr ? 'أدخل عنوان IP للطابعة أولاً' : 'Enter thermal printer IP first', 'error');
      return;
    }
    setTestingPrinter(true);
    try {
      const res = await apiPost<{ host: string; port: number }>('/api/print/test', { host, port });
      onNotify(
        isAr ? `تم إرسال صفحة الاختبار إلى ${res.host}:${res.port}` : `Test receipt sent to ${res.host}:${res.port}`,
        'ok'
      );
    } catch (err) {
      onNotify(err instanceof Error ? err.message : isAr ? 'تعذر الاتصال بالطابعة' : 'Printer connection failed', 'error');
    } finally {
      setTestingPrinter(false);
    }
  };

  const handleDrainTax = async () => {
    if (drainingTax || pendingTaxCount === 0) return;
    setDrainingTax(true);
    try {
      const res = await apiPost<{ submittedCount: number; state: ErpState }>('/api/tax/drain');
      onStateRefresh(res.state);
      onNotify(
        isAr
          ? `تم إرسال وتوثيق ${res.submittedCount} فاتورة في طابور الربط الضريبي`
          : `Reported ${res.submittedCount} invoices to tax authority queue`,
        'ok'
      );
    } catch (err) {
      onNotify(err instanceof Error ? err.message : isAr ? 'تعذر إرسال طابور الضريبة. حاول مرة أخرى.' : 'Could not submit tax queue. Try again.', 'error');
    } finally {
      setDrainingTax(false);
    }
  };

  const handleAddStaff = async (e: React.FormEvent) => {
    e.preventDefault();
    if (addingStaff) return;
    const cleanName = staffName.trim();
    const cleanPin = staffPin.trim();
    if (!cleanName) {
      onNotify(isAr ? 'أدخل اسم الموظف' : 'Enter staff member name', 'error');
      return;
    }
    if (!/^\d{4,6}$/.test(cleanPin)) {
      onNotify(isAr ? 'رمز PIN يجب أن يكون من 4 إلى 6 أرقام' : 'PIN must be 4 to 6 digits', 'error');
      return;
    }
    setAddingStaff(true);
    try {
      const res = await apiPost<{ state: ErpState }>('/api/staff', {
        name: cleanName,
        role: staffRole,
        pin: cleanPin,
        userId: activeUser.id,
      });
      setStaffName('');
      setStaffPin('');
      onStateRefresh(res.state);
      onNotify(isAr ? 'تمت إضافة الموظف بنجاح' : 'Staff member added', 'ok');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : isAr ? 'تعذر إضافة الموظف. حاول مرة أخرى.' : 'Could not add staff member. Try again.', 'error');
    } finally {
      setAddingStaff(false);
    }
  };

  const handleAddCoupon = async (e: React.FormEvent) => {
    e.preventDefault();
    if (savingCoupon) return;
    const cleanCode = cpCode.trim().toUpperCase();
    const numeric = Number(cpVal);
    if (!cleanCode) {
      onNotify(isAr ? 'أدخل كود الكوبون' : 'Enter a coupon code', 'error');
      return;
    }
    if (!Number.isFinite(numeric) || numeric <= 0) {
      onNotify(isAr ? 'أدخل قيمة خصم موجبة وصحيحة' : 'Enter a valid positive discount value', 'error');
      return;
    }
    if (cpType === 'PERCENT' && numeric > 100) {
      onNotify(isAr ? 'نسبة الخصم يجب ألا تتجاوز 100%' : 'Percentage discount cannot exceed 100%', 'error');
      return;
    }
    setSavingCoupon(true);
    try {
      const res = await apiPost<{ state: ErpState }>('/api/coupons', {
        code: cleanCode,
        type: cpType,
        value: cpType === 'PERCENT' ? Math.round(numeric) : Math.round(numeric * 100),
      });
      setCpCode('');
      onStateRefresh(res.state);
      onNotify(isAr ? 'تم حفظ كوبون الخصم بنجاح' : 'Coupon saved', 'ok');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : isAr ? 'تعذر حفظ الكوبون. حاول مرة أخرى.' : 'Could not save coupon. Try again.', 'error');
    } finally {
      setSavingCoupon(false);
    }
  };

  const handleToggleStaff = async (id: string) => {
    if (togglingStaffId) return;
    setTogglingStaffId(id);
    try {
      const res = await apiPost<{ user: StaffUser; state: ErpState }>(`/api/staff/${id}/toggle`, {
        userId: activeUser.id,
      });
      onStateRefresh(res.state);
      onNotify(
        res.user.active
          ? (isAr ? `تم تفعيل حساب ${res.user.name}` : `Activated ${res.user.name}`)
          : (isAr ? `تم تعطيل حساب ${res.user.name}` : `Deactivated ${res.user.name}`),
        'ok'
      );
    } catch (err) {
      onNotify(err instanceof Error ? err.message : isAr ? 'تعذر تحديث حالة الموظف. حاول مرة أخرى.' : 'Could not update staff status. Try again.', 'error');
    } finally {
      setTogglingStaffId(null);
    }
  };

  const handleToggleCoupon = async (id: string) => {
    if (togglingCouponId) return;
    setTogglingCouponId(id);
    try {
      const res = await apiPost<{ state: ErpState }>(`/api/coupons/${id}/toggle`);
      onStateRefresh(res.state);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : isAr ? 'تعذر تحديث حالة الكوبون. حاول مرة أخرى.' : 'Could not update coupon status. Try again.', 'error');
    } finally {
      setTogglingCouponId(null);
    }
  };

  const handleDownloadBackup = () => {
    const sanitizedState = {
      ...state,
      users: state.users.map(({ pin: _pin, ...u }) => u),
    };
    const blob = new Blob([JSON.stringify(sanitizedState, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `razd-erp-backup-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    onNotify(isAr ? 'تم تنزيل نسخة احتياطية بصيغة JSON (دون رموز PIN)' : 'PIN-redacted JSON backup downloaded', 'ok');
  };

  const handleResetWorkspace = async () => {
    if (resettingWorkspace) return;
    setResettingWorkspace(true);
    try {
      const res = await fetch('/api/demo/reset', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      if (res.status === 403) {
        setConfirmReset(false);
        onNotify(
          isAr
            ? 'إعادة ضبط مساحة العمل معطلة في بيئة الإنتاج. صدّر نسخة احتياطية JSON بدلاً من ذلك.'
            : 'Workspace reset is disabled in production. Export a JSON backup instead.',
          'error'
        );
        return;
      }
      const rawText = await res.text();
      let data: { state?: ErpState; error?: string } = {};
      if (rawText.trim()) {
        try {
          data = JSON.parse(rawText) as { state?: ErpState; error?: string };
        } catch {
          data = {};
        }
      }
      if (!res.ok) {
        throw new Error(
          typeof data.error === 'string' && data.error.trim()
            ? data.error
            : isAr
              ? 'تعذر إعادة ضبط مساحة العمل. حاول مرة أخرى.'
              : 'Could not reset workspace. Try again.'
        );
      }
      setConfirmReset(false);
      if (data.state) onStateRefresh(data.state);
      onNotify(
        isAr ? 'تمت إعادة ضبط مساحة العمل بنجاح' : 'Workspace restored to default data',
        'ok'
      );
    } catch (err) {
      onNotify(
        err instanceof Error && err.message
          ? err.message
          : isAr
            ? 'تعذر إعادة ضبط مساحة العمل. حاول مرة أخرى.'
            : 'Could not reset workspace. Try again.',
        'error'
      );
    } finally {
      setResettingWorkspace(false);
    }
  };

  return (
    <div className="h-full overflow-y-auto bg-background p-4 lg:p-6">
      <div className="w-full space-y-6">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="text-xl font-bold text-foreground">
              {isAr ? 'الإعدادات والربط الضريبي' : 'Settings & Tax Compliance'}
            </h1>
            <p className="mt-0.5 text-sm text-muted-foreground">
              {isAr
                ? 'إدارة بيانات المنشأة، الضريبة، الموظفين، الكوبونات وتفضيلات الواجهة.'
                : 'Configure organization profile, tax compliance, staff PINs, coupons, and appearance.'}
            </p>
          </div>
          {onOpenOnboarding && (
            <button
              type="button"
              onClick={onOpenOnboarding}
              className="inline-flex h-9.5 items-center gap-1.5 rounded-xl bg-primary px-4 text-xs font-bold text-primary-foreground shadow-2xs hover:bg-[#9ee22d]"
            >
              <Building className="h-3.5 w-3.5" aria-hidden="true" />
              {isAr ? 'معالج التهيئة السريع' : 'Store Setup Wizard'}
            </button>
          )}
        </div>

        <div className="grid grid-cols-1 gap-5 xl:grid-cols-[minmax(0,1fr)_minmax(0,1.45fr)]">
          <div className="rounded-[var(--radius)] border border-border bg-card p-5 shadow-surface">
            <h2 className="text-sm font-bold text-foreground">
              {isAr ? 'المظهر واللغة' : 'Appearance & Language'}
            </h2>
            <div className="mt-4 divide-y divide-border">
              <div className="flex items-center justify-between py-3 first:pt-0">
                <div>
                  <div className="text-sm font-semibold text-foreground">
                    {isAr ? 'الوضع الليلي / النهاري' : 'Color Theme'}
                  </div>
                  <div className="text-xs text-muted-foreground">
                    {isAr ? 'تصميم هادئ مريح للعين في الورديات الطويلة' : 'Calm high-contrast workspace for long shifts'}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={onToggleDark}
                  className="inline-flex h-9 items-center gap-2 rounded-xl border border-border bg-muted px-3.5 text-xs font-bold text-foreground transition-colors hover:bg-accent hover:text-accent-foreground"
                >
                  {darkMode ? <Sun strokeWidth={2.1} className="h-4 w-4" /> : <Moon strokeWidth={2.1} className="h-4 w-4" />}
                  {darkMode ? (isAr ? 'الوضع النهاري' : 'Light Mode') : isAr ? 'الوضع الليلي' : 'Dark Mode'}
                </button>
              </div>
              <div className="flex items-center justify-between pt-3">
                <div>
                  <div className="text-sm font-semibold text-foreground">
                    {isAr ? 'لغة الواجهة والاتجاه (RTL / LTR)' : 'Interface Language (RTL / LTR)'}
                  </div>
                  <div className="text-xs text-muted-foreground">
                    {isAr ? 'تبديل فوري بين العربية والإنجليزية' : 'Instant switch between Arabic and English'}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={onToggleLang}
                  className="inline-flex h-9 items-center gap-2 rounded-xl border border-border bg-muted px-3.5 text-xs font-bold text-foreground transition-colors hover:bg-accent hover:text-accent-foreground"
                >
                  <Globe strokeWidth={2.1} className="h-4 w-4" />
                  {isAr ? 'Switch to English' : 'التبديل للعربية'}
                </button>
              </div>
            </div>
          </div>

          <form
            onSubmit={handleSaveConfig}
            className="rounded-[var(--radius)] border border-border bg-card p-5 shadow-surface"
          >
            <div className="flex items-center gap-2 border-b border-border pb-3">
              <Building strokeWidth={2.1} className="h-4 w-4 text-accent-foreground" />
              <h2 className="text-sm font-bold text-foreground">
                {isAr ? 'ملف المنشأة والنظام الضريبي' : 'Organization & Regional Tax Profile'}
              </h2>
            </div>
            <div className="mt-4 grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div>
                <label className="mb-1 block text-xs font-semibold text-muted-foreground">
                  {isAr ? 'اسم المنشأة التجاري' : 'Seller Business Name'}
                </label>
                <input
                  value={sellerName}
                  onChange={(e) => setSellerName(e.target.value)}
                  className="h-10 w-full rounded-xl border border-input bg-card px-3 text-sm text-foreground"
                />
              </div>
              <div>
                <label className="mb-1 block text-xs font-semibold text-muted-foreground">
                  {isAr ? 'اسم الفرع' : 'Branch Name'}
                </label>
                <input
                  value={branchName}
                  onChange={(e) => setBranchName(e.target.value)}
                  className="h-10 w-full rounded-xl border border-input bg-card px-3 text-sm text-foreground"
                />
              </div>
              <div>
                <label className="mb-1 block text-xs font-semibold text-muted-foreground">
                  {isAr ? 'الرقم الضريبي (VAT)' : 'VAT Registration Number'}
                </label>
                <input
                  value={vatNumber}
                  onChange={(e) => setVatNumber(e.target.value)}
                  className="h-10 w-full rounded-xl border border-input bg-card px-3 font-mono-num text-sm text-foreground"
                />
              </div>
              <div>
                <label className="mb-1 block text-xs font-semibold text-muted-foreground">
                  {isAr ? 'الدولة والضريبة المطبّقة' : 'Country & VAT Regime'}
                </label>
                <select
                  value={country}
                  onChange={(e) => setCountry(e.target.value as CountryCode)}
                  className="h-10 w-full rounded-xl border border-input bg-card px-3 text-sm text-foreground"
                >
                  <option value="KSA">{isAr ? 'السعودية · ZATCA (15% · ر.س)' : 'Saudi Arabia · ZATCA (15% SAR)'}</option>
                  <option value="EGY">{isAr ? 'مصر · ETA (14% · ج.م)' : 'Egypt · ETA (14% EGP)'}</option>
                </select>
              </div>
              <div className="sm:col-span-2">
                <label className="mb-1 block text-xs font-semibold text-muted-foreground">
                  {isAr ? 'عبارة تذييل الفاتورة المطبوعة' : 'Printed Receipt Footer'}
                </label>
                <input
                  value={receiptFooter}
                  onChange={(e) => setReceiptFooter(e.target.value)}
                  placeholder={isAr ? 'شكراً لزيارتكم · نتشرف بخدمتكم دائماً' : 'Thank you for your visit'}
                  className="h-10 w-full rounded-xl border border-input bg-card px-3 text-sm text-foreground"
                />
              </div>
              <div>
                <label className="mb-1 block text-xs font-semibold text-muted-foreground">
                  {isAr ? 'IP طابعة الشبكة الحرارية (ESC/POS)' : 'Thermal Printer IP (ESC/POS)'}
                </label>
                <input
                  value={printerIp}
                  onChange={(e) => setPrinterIp(e.target.value)}
                  placeholder="192.168.1.200"
                  dir="ltr"
                  className="h-10 w-full rounded-xl border border-input bg-card px-3 font-mono-num text-sm text-foreground"
                />
              </div>
              <div>
                <label className="mb-1 block text-xs font-semibold text-muted-foreground">
                  {isAr ? 'المنفذ (Port)' : 'TCP Port'}
                </label>
                <div className="flex items-center gap-2">
                  <input
                    value={printerPort}
                    onChange={(e) => setPrinterPort(e.target.value)}
                    placeholder="9100"
                    dir="ltr"
                    className="h-10 w-24 rounded-xl border border-input bg-card px-3 font-mono-num text-sm text-foreground"
                  />
                  <button
                    type="button"
                    disabled={testingPrinter || !printerIp.trim()}
                    onClick={handleTestPrinter}
                    className="inline-flex h-10 flex-1 items-center justify-center gap-1.5 rounded-xl border border-border bg-muted px-3 text-xs font-bold text-foreground hover:bg-accent hover:text-accent-foreground disabled:opacity-45"
                  >
                    <Printer className="h-3.5 w-3.5" />
                    {testingPrinter ? (isAr ? 'جاري الاختبار...' : 'Testing...') : isAr ? 'اختبار الطابعة' : 'Test Print'}
                  </button>
                </div>
              </div>
              <div className="sm:col-span-2">
                <label className="inline-flex cursor-pointer items-center gap-2 text-xs font-semibold text-muted-foreground">
                  <input
                    type="checkbox"
                    checked={openDrawerOnCash}
                    onChange={(e) => setOpenDrawerOnCash(e.target.checked)}
                    className="h-4 w-4 accent-[#166534] dark:accent-[#aff33e]"
                  />
                  {isAr ? 'فتح درج النقدية تلقائياً عند الدفع الكاش' : 'Open cash drawer automatically on cash sales'}
                </label>
              </div>
            </div>
            <div className="mt-4 flex flex-wrap items-center justify-between gap-2">
              <span className="font-mono-num text-[11px] text-muted-foreground">
                {isAr ? `نسبة الضريبة المفعّلة: ${activeVatPct}%` : `Active VAT rate: ${activeVatPct}%`}
              </span>
              <button
                type="submit"
                disabled={savingConfig}
                className="rounded-xl bg-primary px-4 py-2 text-xs font-bold text-primary-foreground shadow-2xs transition-colors hover:bg-[#9ee22d] disabled:opacity-50"
              >
                {savingConfig ? (isAr ? 'جاري الحفظ...' : 'Saving...') : isAr ? 'حفظ التغييرات' : 'Save Profile'}
              </button>
            </div>
          </form>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-4 rounded-[var(--radius)] border border-border bg-card p-5 shadow-surface">
          <div className="flex items-start gap-3">
            <ShieldCheck strokeWidth={2.1} className="mt-0.5 h-5 w-5 text-[#22c55e]" />
            <div>
              <h2 className="text-sm font-bold text-foreground">
                {isAr ? 'طابور الربط الضريبي الإلكتروني (ZATCA Phase 2 / ETA)' : 'e-Invoicing Compliance Queue'}
              </h2>
              <p className="mt-0.5 text-xs text-muted-foreground">
                {pendingTaxCount > 0
                  ? isAr
                    ? `يوجد ${pendingTaxCount} مستند بانتظار الإبلاغ الإلكتروني.`
                    : `${pendingTaxCount} documents pending submission.`
                  : isAr
                    ? 'جميع الفواتير والإشعارات الدائنة مُبلّغة بنجاح.'
                    : 'All invoices and credit notes have been reported.'}
              </p>
            </div>
          </div>
          <button
            type="button"
            disabled={pendingTaxCount === 0 || drainingTax}
            onClick={handleDrainTax}
            className="rounded-xl bg-primary px-4 py-2 text-xs font-bold text-primary-foreground shadow-2xs transition-colors hover:bg-[#9ee22d] disabled:opacity-40"
          >
            {drainingTax
              ? isAr
                ? 'جاري الإرسال...'
                : 'Submitting...'
              : isAr
                ? `إرسال الطابور (${pendingTaxCount})`
                : `Submit Queue (${pendingTaxCount})`}
          </button>
        </div>

        <div className="grid grid-cols-1 gap-6 md:grid-cols-2">
          <div className="rounded-[var(--radius)] border border-border bg-card p-5 shadow-surface">
            <div className="flex items-center gap-2 border-b border-border pb-3">
              <Users strokeWidth={2.1} className="h-4 w-4 text-accent-foreground" />
              <h2 className="text-sm font-bold text-foreground">
                {isAr ? 'الموظفون وصلاحيات PIN' : 'Staff & PIN Access'}
              </h2>
            </div>
            <div className="mt-3 divide-y divide-border">
              {state.users.map((u) => (
                <div key={u.id} className="flex items-center justify-between py-2.5 text-xs">
                  <div>
                    <div className="font-semibold text-foreground">{u.name}</div>
                    <div className="text-muted-foreground">{u.role}</div>
                  </div>
                  <div className="flex items-center gap-3">
                    <span className="font-mono-num text-muted-foreground" aria-label={isAr ? 'رمز PIN محمي' : 'PIN configured'}>
                      PIN: ••••
                    </span>
                    {canManageStaff && u.id !== activeUser.id && (
                      <button
                        type="button"
                        disabled={togglingStaffId === u.id}
                        onClick={() => handleToggleStaff(u.id)}
                        className={`font-bold transition-colors disabled:opacity-50 ${
                          u.active ? 'text-accent-foreground' : 'text-destructive dark:text-rose-400'
                        }`}
                      >
                        {u.active ? (isAr ? 'نشط' : 'Active') : (isAr ? 'معطّل' : 'Inactive')}
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>
            <form onSubmit={handleAddStaff} className="mt-4 space-y-2 border-t border-border pt-3">
              <input
                required
                value={staffName}
                onChange={(e) => setStaffName(e.target.value)}
                placeholder={isAr ? 'اسم الموظف الجديد' : 'New staff name'}
                className="h-9 w-full rounded-xl border border-input bg-card px-3 text-xs text-foreground"
              />
              <div className="flex gap-2">
                <select
                  value={staffRole}
                  onChange={(e) => setStaffRole(e.target.value as UserRole)}
                  className="h-9 flex-1 rounded-xl border border-input bg-card px-2.5 text-xs text-foreground"
                >
                  <option value="CASHIER">CASHIER</option>
                  <option value="MANAGER">MANAGER</option>
                  <option value="OWNER">OWNER</option>
                </select>
                <input
                  required
                  type="password"
                  inputMode="numeric"
                  maxLength={6}
                  autoComplete="new-password"
                  value={staffPin}
                  onChange={(e) => setStaffPin(e.target.value.replace(/\D/g, '').slice(0, 6))}
                  placeholder="PIN (4-6)"
                  className="h-9 w-24 rounded-xl border border-input bg-card px-2.5 font-mono-num text-xs text-foreground"
                />
                <button
                  type="submit"
                  disabled={addingStaff}
                  className="h-9 rounded-xl bg-primary px-3 text-xs font-bold text-primary-foreground shadow-2xs hover:bg-[#9ee22d] disabled:opacity-50"
                >
                  {addingStaff ? (isAr ? '...' : '...') : isAr ? 'إضافة' : 'Add'}
                </button>
              </div>
            </form>
          </div>

          <div className="rounded-[var(--radius)] border border-border bg-card p-5 shadow-surface">
            <div className="flex items-center gap-2 border-b border-border pb-3">
              <Tag strokeWidth={2.1} className="h-4 w-4 text-accent-foreground" />
              <h2 className="text-sm font-bold text-foreground">
                {isAr ? 'كوبونات الخصم والعروض' : 'Promo Coupons'}
              </h2>
            </div>
            <div className="mt-3 divide-y divide-border">
              {state.coupons.map((c) => (
                <div key={c.id} className="flex items-center justify-between py-2.5 text-xs">
                  <div>
                    <span className="font-mono-num font-bold text-foreground">
                      {c.code}
                    </span>
                    <span className="mx-1.5 text-muted-foreground">·</span>
                    <span className="text-muted-foreground">
                      {c.type === 'PERCENT'
                        ? `${c.value}%`
                        : formatMoney(c.value, state.config.currency, lang)}
                    </span>
                  </div>
                  <button
                    type="button"
                    disabled={togglingCouponId === c.id}
                    onClick={() => handleToggleCoupon(c.id)}
                    className={`font-bold disabled:opacity-50 ${
                      c.active ? 'text-accent-foreground' : 'text-muted-foreground'
                    }`}
                  >
                    {c.active ? (isAr ? 'مفعّل' : 'Active') : isAr ? 'متوقف' : 'Paused'}
                  </button>
                </div>
              ))}
            </div>
            <form onSubmit={handleAddCoupon} className="mt-4 flex gap-2 border-t border-border pt-3">
              <input
                required
                value={cpCode}
                onChange={(e) => setCpCode(e.target.value)}
                placeholder="SAVE20"
                className="h-9 min-w-0 flex-1 rounded-xl border border-input bg-card px-2.5 text-xs uppercase text-foreground"
              />
              <select
                value={cpType}
                onChange={(e) => setCpType(e.target.value as 'PERCENT' | 'FIXED')}
                className="h-9 rounded-xl border border-input bg-card px-2 text-xs text-foreground"
              >
                <option value="PERCENT">%</option>
                <option value="FIXED">{state.config.currency}</option>
              </select>
              <input
                required
                type="number"
                min="1"
                value={cpVal}
                onChange={(e) => setCpVal(e.target.value)}
                className="h-9 w-16 rounded-xl border border-input bg-card px-2 font-mono-num text-xs text-foreground"
              />
              <button
                type="submit"
                disabled={savingCoupon}
                className="h-9 rounded-xl bg-primary px-3 text-xs font-bold text-primary-foreground shadow-2xs hover:bg-[#9ee22d] disabled:opacity-50"
              >
                {savingCoupon ? '...' : isAr ? 'حفظ' : 'Save'}
              </button>
            </form>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3 rounded-[var(--radius)] border border-border bg-card p-5 shadow-surface">
          <div>
            <h2 className="text-sm font-bold text-foreground">
              {isAr ? 'النسخ الاحتياطي وإدارة البيانات' : 'Backup & Data Management'}
            </h2>
            <p className="text-xs text-muted-foreground">
              {isAr ? 'صدّر نسخة احتياطية JSON (دون رموز PIN) أو استعد بيانات مساحة العمل الافتراضية.' : 'Export a PIN-redacted JSON backup or restore default workspace data.'}
            </p>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={handleDownloadBackup}
              className="inline-flex h-9 items-center gap-1.5 rounded-xl border border-border bg-card px-3.5 text-xs font-semibold text-foreground hover:bg-muted"
            >
              <Download strokeWidth={2.1} className="h-3.5 w-3.5" />
              {isAr ? 'تصدير JSON' : 'Export JSON'}
            </button>
            {confirmReset ? (
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={resettingWorkspace}
                  onClick={handleResetWorkspace}
                  className="inline-flex h-9 items-center gap-1.5 rounded-xl bg-destructive px-3.5 text-xs font-bold text-destructive-foreground hover:opacity-90 disabled:opacity-50"
                >
                  <RotateCcw strokeWidth={2.1} className="h-3.5 w-3.5" />
                  {resettingWorkspace
                    ? isAr
                      ? 'جاري الضبط...'
                      : 'Resetting...'
                    : isAr
                      ? 'تأكيد إعادة الضبط'
                      : 'Confirm Reset'}
                </button>
                <button
                  type="button"
                  disabled={resettingWorkspace}
                  onClick={() => setConfirmReset(false)}
                  className="inline-flex h-9 items-center rounded-xl border border-border px-3 text-xs font-semibold text-foreground hover:bg-muted disabled:opacity-50"
                >
                  {isAr ? 'إلغاء' : 'Cancel'}
                </button>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => setConfirmReset(true)}
                className="inline-flex h-9 items-center gap-1.5 rounded-xl border border-destructive/30 px-3.5 text-xs font-semibold text-destructive hover:bg-destructive/10 dark:border-rose-500/35 dark:text-rose-400 dark:hover:bg-rose-500/15"
              >
                <RotateCcw strokeWidth={2.1} className="h-3.5 w-3.5" />
                {isAr ? 'إعادة ضبط مساحة العمل' : 'Reset Workspace'}
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
