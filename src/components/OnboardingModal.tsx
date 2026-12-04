import React, { useEffect, useState } from 'react';
import { Sparkles, X, CheckCircle2, Trash2 } from 'lucide-react';
import type { CountryCode, ErpState } from '../types/erp';
import { apiPost } from '../lib/api';
import { RazdLogoMark } from './RazdIcons';

interface OnboardingModalProps {
  open: boolean;
  state: ErpState;
  lang: 'ar' | 'en';
  onClose: () => void;
  onComplete: (nextState: ErpState) => void;
  onNotify: (msg: string, tone?: 'ok' | 'error') => void;
}

export const OnboardingModal: React.FC<OnboardingModalProps> = ({
  open,
  state,
  lang,
  onClose,
  onComplete,
  onNotify,
}) => {
  const isAr = lang === 'ar';
  const [sellerName, setSellerName] = useState(state.config.sellerName);
  const [branchName, setBranchName] = useState(state.config.branchName);
  const [vatNumber, setVatNumber] = useState(state.config.vatNumber);
  const [country, setCountry] = useState<CountryCode>(state.config.country);
  const [cleanStart, setCleanStart] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (!open) return;
    setSellerName(state.config.sellerName);
    setBranchName(state.config.branchName);
    setVatNumber(state.config.vatNumber);
    setCountry(state.config.country);
  }, [open, state.config.sellerName, state.config.branchName, state.config.vatNumber, state.config.country]);

  if (!open) return null;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting || !sellerName.trim()) return;
    const cleanVat = vatNumber.replace(/[\s-]+/g, '');
    if (cleanVat) {
      const validVat = country === 'KSA' ? /^3\d{13}3$/.test(cleanVat) : /^\d{9}$/.test(cleanVat);
      if (!validVat) {
        onNotify(
          country === 'KSA'
            ? (isAr ? 'الرقم الضريبي السعودي يجب أن يكون 15 رقماً يبدأ وينتهي بـ 3' : 'KSA VAT must be 15 digits starting and ending with 3')
            : (isAr ? 'الرقم الضريبي المصري يجب أن يكون 9 أرقام' : 'Egypt ETA TRN must be 9 digits'),
          'error'
        );
        return;
      }
    }
    setSubmitting(true);
    try {
      const payload = {
        sellerName: sellerName.trim(),
        branchName: branchName.trim() || sellerName.trim(),
        vatNumber: cleanVat,
        country,
      };
      const endpoint = cleanStart ? '/api/onboarding/clean-start' : '/api/config';
      const res = await apiPost<{ state: ErpState }>(endpoint, payload);
      onComplete(res.state);
      onNotify(
        cleanStart
          ? isAr
            ? 'تم إعداد المتجر بقاعدة بيانات نظيفة جاهزة للبيع'
            : 'Store configured with a clean database'
          : isAr
            ? 'تم حفظ إعدادات المنشأة بنجاح'
            : 'Store settings saved',
        'ok'
      );
      onClose();
    } catch (err) {
      onNotify(
        err instanceof Error ? err.message : isAr ? 'تعذر حفظ الإعدادات. أعد المحاولة.' : 'Failed to save settings. Try again.',
        'error'
      );
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className="animate-backdrop-enter fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4"
      role="dialog"
      aria-modal="true"
      aria-label={isAr ? 'معالج تهيئة المتجر' : 'Store Setup Wizard'}
    >
      <form
        onSubmit={handleSubmit}
        className="animate-modal-enter w-full max-w-lg overflow-hidden rounded-[var(--radius)] border border-border bg-card shadow-2xl"
      >
        <div className="flex items-center justify-between border-b border-border px-5 py-4">
          <div className="flex items-center gap-3">
            <RazdLogoMark size="md" />
            <div>
              <h2 className="text-base font-bold text-foreground">
                {isAr ? 'تهيئة نظام رَزْد للعمل' : 'RAZD Store Setup Wizard'}
              </h2>
              <p className="text-xs text-muted-foreground">
                {isAr
                  ? 'اضبط بيانات النشاط والضريبة في خطوة واحدة قبل البدء'
                  : 'Configure business details and tax profile before starting'}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label={isAr ? 'إغلاق' : 'Close'}
            className="rounded-xl p-1.5 text-muted-foreground hover:bg-muted hover:text-foreground"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>

        <div className="space-y-4 p-5">
          <div>
            <label className="mb-1 block text-xs font-semibold text-muted-foreground">
              {isAr ? 'اسم النشاط / الكافيه / المتجر *' : 'Business / Store Name *'}
            </label>
            <input
              required
              value={sellerName}
              onChange={(e) => setSellerName(e.target.value)}
              className="h-10 w-full rounded-xl border border-input bg-background px-3 text-sm text-foreground"
            />
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <label className="mb-1 block text-xs font-semibold text-muted-foreground">
                {isAr ? 'اسم الفرع الرئيسي' : 'Main Branch Name'}
              </label>
              <input
                value={branchName}
                onChange={(e) => setBranchName(e.target.value)}
                className="h-10 w-full rounded-xl border border-input bg-background px-3 text-sm text-foreground"
              />
            </div>
            <div>
              <label className="mb-1 block text-xs font-semibold text-muted-foreground">
                {isAr ? 'النظام الضريبي والعملة' : 'Tax Profile & Currency'}
              </label>
              <select
                value={country}
                onChange={(e) => setCountry(e.target.value as CountryCode)}
                className="h-10 w-full rounded-xl border border-input bg-background px-3 text-sm font-semibold text-foreground"
              >
                <option value="KSA">{isAr ? 'السعودية · 15% ZATCA (SAR)' : 'Saudi Arabia · 15% ZATCA (SAR)'}</option>
                <option value="EGY">{isAr ? 'مصر · 14% ETA (EGP)' : 'Egypt · 14% ETA (EGP)'}</option>
              </select>
            </div>
          </div>

          <div>
            <label className="mb-1 block text-xs font-semibold text-muted-foreground">
              {isAr ? 'الرقم الضريبي (VAT / TRN)' : 'VAT / Tax Registration Number'}
            </label>
            <input
              value={vatNumber}
              onChange={(e) => setVatNumber(e.target.value)}
              className="h-10 w-full rounded-xl border border-input bg-background px-3 font-mono-num text-sm text-foreground"
            />
          </div>

          <label className="flex cursor-pointer items-start gap-2.5 rounded-xl border border-border bg-muted/40 p-3 text-xs">
            <input
              type="checkbox"
              checked={cleanStart}
              onChange={(e) => setCleanStart(e.target.checked)}
              className="mt-0.5 h-4 w-4 accent-[#166534] dark:accent-[#aff33e]"
            />
            <div>
              <div className="flex items-center gap-1.5 font-bold text-foreground">
                <Trash2 className="h-3.5 w-3.5 text-destructive" aria-hidden="true" />
                {isAr ? 'بدء بقاعدة بيانات نظيفة (حذف المنتجات والفواتير الافتراضية)' : 'Start clean (clear sample products & invoices)'}
              </div>
              <p className="mt-0.5 text-[11px] text-muted-foreground">
                {isAr
                  ? 'يُبقي على شجرة الحسابات والمستخدمين والفروع، ويمسح البيانات الافتراضية للبدء الفعلي.'
                  : 'Keeps Chart of Accounts, staff, and branches while clearing sample data.'}
              </p>
            </div>
          </label>
        </div>

        <div className="flex items-center justify-between gap-2 border-t border-border bg-muted/30 px-5 py-3.5">
          <button
            type="button"
            onClick={onClose}
            className="rounded-xl border border-border bg-card px-4 py-2 text-xs font-semibold text-foreground hover:bg-muted"
          >
            {isAr ? 'تخطي الآن' : 'Skip for now'}
          </button>
          <button
            type="submit"
            disabled={submitting || !sellerName.trim()}
            className="inline-flex items-center gap-1.5 rounded-xl bg-primary px-4 py-2 text-xs font-bold text-primary-foreground shadow-2xs hover:bg-[#9ee22d] disabled:opacity-50"
          >
            {submitting ? (
              <Sparkles className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
            ) : (
              <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
            )}
            {submitting
              ? isAr
                ? 'جاري الحفظ...'
                : 'Saving...'
              : isAr
                ? 'حفظ والبدء الآن'
                : 'Save & Start'}
          </button>
        </div>
      </form>
    </div>
  );
};
