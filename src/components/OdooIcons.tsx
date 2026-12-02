import React, { useEffect, useRef } from 'react';
import { X } from 'lucide-react';
import type { WorkspaceTab } from './CommandPalette';

export interface OdooModuleMeta {
  id: WorkspaceTab;
  labelAr: string;
  labelEn: string;
  descAr: string;
  descEn: string;
  surfaceClass: string;
  inkClass: string;
  accentFill: string;
}

export const ODOO_MODULES: OdooModuleMeta[] = [
  {
    id: 'pos',
    labelAr: 'نقطة البيع',
    labelEn: 'Point of Sale',
    descAr: 'كاشير سريع، إضافات، وطاولات',
    descEn: 'Fast register, modifiers & tables',
    surfaceClass: 'bg-accent border-[#d9f99d] dark:bg-accent/70 dark:border-primary/30',
    inkClass: 'text-[#14532d] dark:text-primary',
    accentFill: '#aff33e',
  },
  {
    id: 'dashboard',
    labelAr: 'لوحة التحكم',
    labelEn: 'Dashboards',
    descAr: 'مؤشرات الأداء ودورة العمليات',
    descEn: 'Executive KPIs & live pipeline',
    surfaceClass: 'bg-slate-100 border-slate-200 dark:bg-slate-800/90 dark:border-slate-700',
    inkClass: 'text-slate-800 dark:text-slate-100',
    accentFill: '#22c55e',
  },
  {
    id: 'sales',
    labelAr: 'المبيعات والعملاء',
    labelEn: 'Sales & CRM',
    descAr: 'الفواتير، عروض الأسعار، والولاء',
    descEn: 'Invoices, quotes & customer loyalty',
    surfaceClass: 'bg-sky-50 border-sky-200/80 dark:bg-sky-950/60 dark:border-sky-800/60',
    inkClass: 'text-sky-800 dark:text-sky-300',
    accentFill: '#38bdf8',
  },
  {
    id: 'inventory',
    labelAr: 'المخزون والمشتريات',
    labelEn: 'Inventory',
    descAr: 'الوصفات BOM، التوريد والتحويلات',
    descEn: 'BOM recipes, POs & transfers',
    surfaceClass: 'bg-amber-50 border-amber-200/80 dark:bg-amber-950/60 dark:border-amber-800/60',
    inkClass: 'text-amber-800 dark:text-amber-300',
    accentFill: '#f59e0b',
  },
  {
    id: 'finance',
    labelAr: 'المالية والمحاسبة',
    labelEn: 'Accounting',
    descAr: 'الأستاذ العام، الميزان، وتقرير Z',
    descEn: 'General ledger, P&L & Z-reports',
    surfaceClass: 'bg-emerald-50 border-emerald-200/80 dark:bg-emerald-950/60 dark:border-emerald-800/60',
    inkClass: 'text-emerald-800 dark:text-emerald-300',
    accentFill: '#22c55e',
  },
  {
    id: 'live',
    labelAr: 'المطبخ والعميل',
    labelEn: 'Kitchen KDS',
    descAr: 'تذاكر التحضير وشاشة العميل',
    descEn: 'Kanban prep tickets & live screen',
    surfaceClass: 'bg-rose-50 border-rose-200/80 dark:bg-rose-950/60 dark:border-rose-800/60',
    inkClass: 'text-rose-700 dark:text-rose-300',
    accentFill: '#fb7185',
  },
  {
    id: 'team',
    labelAr: 'الفريق والفروع',
    labelEn: 'Employees',
    descAr: 'الحضور، الرواتب، وسجل الرقابة',
    descEn: 'Attendance, payroll & audit trail',
    surfaceClass: 'bg-violet-50 border-violet-200/80 dark:bg-violet-950/60 dark:border-violet-800/60',
    inkClass: 'text-violet-800 dark:text-violet-300',
    accentFill: '#a855f7',
  },
  {
    id: 'settings',
    labelAr: 'الإعدادات',
    labelEn: 'Settings',
    descAr: 'الربط الضريبي ZATCA والمنشأة',
    descEn: 'ZATCA compliance & terminal setup',
    surfaceClass: 'bg-slate-100 border-slate-200 dark:bg-slate-800/80 dark:border-slate-700',
    inkClass: 'text-slate-700 dark:text-slate-300',
    accentFill: '#94a3b8',
  },
];

export const RazdLogoMark: React.FC<{ size?: 'sm' | 'md' }> = ({ size = 'md' }) => {
  const dim = size === 'sm' ? 'h-8 w-8' : 'h-9 w-9';
  return (
    <span className={`inline-flex shrink-0 items-center justify-center bg-transparent ${dim}`}>
      <svg
        viewBox="6 6 52 52"
        className="h-full w-full drop-shadow-[0_1px_1px_rgba(15,23,42,0.16)] dark:drop-shadow-none"
        fill="none"
        aria-hidden="true"
      >
        <g transform="translate(32 32)" strokeWidth="7.5" strokeLinecap="butt" strokeLinejoin="round">
          <path d="M -12.5 -7 L -14 -7 A 7 7 0 0 0 -14 7 L 1.5 7" stroke="#aff33e" transform="rotate(45)" />
          <path d="M -12.5 -7 L -14 -7 A 7 7 0 0 0 -14 7 L 1.5 7" stroke="#22c55e" transform="rotate(135)" />
          <path d="M -12.5 -7 L -14 -7 A 7 7 0 0 0 -14 7 L 1.5 7" stroke="#aff33e" transform="rotate(225)" />
          <path d="M -12.5 -7 L -14 -7 A 7 7 0 0 0 -14 7 L 1.5 7" stroke="#22c55e" transform="rotate(315)" />
        </g>
      </svg>
    </span>
  );
};

export const AppGridGlyph: React.FC<{ className?: string }> = ({ className = 'h-4 w-4' }) => (
  <svg viewBox="0 0 20 20" className={className} fill="currentColor" aria-hidden="true">
    <rect x="2" y="2" width="4" height="4" rx="1.3" />
    <rect x="8" y="2" width="4" height="4" rx="1.3" />
    <rect x="14" y="2" width="4" height="4" rx="1.3" />
    <rect x="2" y="8" width="4" height="4" rx="1.3" />
    <rect x="8" y="8" width="4" height="4" rx="1.3" className="text-primary" />
    <rect x="14" y="8" width="4" height="4" rx="1.3" />
    <rect x="2" y="14" width="4" height="4" rx="1.3" />
    <rect x="8" y="14" width="4" height="4" rx="1.3" />
    <rect x="14" y="14" width="4" height="4" rx="1.3" />
  </svg>
);

export const OdooModuleGlyph: React.FC<{
  id: WorkspaceTab;
  size?: 'sm' | 'md' | 'lg';
  active?: boolean;
}> = ({ id, size = 'sm', active = false }) => {
  const mod = ODOO_MODULES.find((m) => m.id === id) ?? ODOO_MODULES[0];
  const dim =
    size === 'lg'
      ? 'h-13 w-13 rounded-[16px]'
      : size === 'md'
        ? 'h-10 w-10 rounded-[13px]'
        : 'h-8 w-8 rounded-[10px]';
  const svgDim = size === 'lg' ? 'h-6.5 w-6.5' : size === 'md' ? 'h-5 w-5' : 'h-[17px] w-[17px]';

  const activeFill = active ? '#ecfccb' : mod.accentFill;

  const renderPaths = () => {
    switch (id) {
      case 'pos':
        return (
          <>
            <rect x="3" y="4" width="18" height="12.5" rx="3" fill={activeFill} opacity={active ? '0.26' : '0.32'} />
            <rect x="3" y="4" width="18" height="12.5" rx="3" stroke="currentColor" strokeWidth="1.9" />
            <rect x="6" y="7" width="6" height="6.5" rx="1.5" fill={activeFill} stroke="currentColor" strokeWidth="1.4" />
            <path d="M14.5 8.5h3.5M14.5 11.8h2.5M8 20h8M12 16.5V20" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" />
          </>
        );
      case 'dashboard':
        return (
          <>
            <rect x="3.5" y="12.5" width="4.6" height="8" rx="1.6" fill="currentColor" opacity="0.22" stroke="currentColor" strokeWidth="1.8" />
            <rect x="9.7" y="7.5" width="4.6" height="13" rx="1.6" fill={activeFill} stroke="currentColor" strokeWidth="1.6" />
            <rect x="15.9" y="3.5" width="4.6" height="17" rx="1.6" fill="currentColor" opacity="0.14" stroke="currentColor" strokeWidth="1.8" />
          </>
        );
      case 'sales':
        return (
          <>
            <path d="M6 3.5h8.5L19 8v11a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V5.5a2 2 0 0 1 2-2Z" fill={activeFill} opacity="0.24" stroke="currentColor" strokeWidth="1.9" strokeLinejoin="round" />
            <path d="M14.5 3.5V8H19" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" />
            <circle cx="9.2" cy="12.2" r="2" fill={activeFill} stroke="currentColor" strokeWidth="1.5" />
            <path d="M13 12.2h3M8 16.5h8" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" />
          </>
        );
      case 'inventory':
        return (
          <>
            <path d="M12 3 20.5 7.7v8.6L12 21 3.5 16.3V7.7L12 3Z" fill={activeFill} opacity="0.24" stroke="currentColor" strokeWidth="1.9" strokeLinejoin="round" />
            <path d="M12 12.2 20.5 7.7M12 12.2 3.5 7.7M12 12.2V21" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" />
            <path d="M7.6 5.4 16.4 10" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
          </>
        );
      case 'finance':
        return (
          <>
            <rect x="3.5" y="4" width="17" height="16" rx="3.2" fill={activeFill} opacity="0.22" stroke="currentColor" strokeWidth="1.9" />
            <rect x="6.5" y="7" width="11" height="3.2" rx="1.2" fill={activeFill} stroke="currentColor" strokeWidth="1.4" />
            <circle cx="8" cy="13.8" r="1.15" fill="currentColor" />
            <circle cx="12" cy="13.8" r="1.15" fill="currentColor" />
            <circle cx="16" cy="13.8" r="1.15" fill="currentColor" />
            <path d="M7.2 17h4.5M14.8 17h2" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" />
          </>
        );
      case 'live':
        return (
          <>
            <path d="M4 15.8a8 8 0 0 1 16 0H4Z" fill={activeFill} opacity="0.3" stroke="currentColor" strokeWidth="1.9" strokeLinejoin="round" />
            <path d="M2.8 19h18.4" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" />
            <circle cx="12" cy="5.5" r="1.5" fill={activeFill} stroke="currentColor" strokeWidth="1.5" />
            <path d="M8.5 7.8c.3-1 .8-1.5 1.3-1.8M15.5 7.8c-.3-1-.8-1.5-1.3-1.8" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
          </>
        );
      case 'team':
        return (
          <>
            <circle cx="9.2" cy="8.2" r="3.4" fill={activeFill} opacity="0.35" stroke="currentColor" strokeWidth="1.9" />
            <path d="M3.2 19.2a6 6 0 0 1 12 0" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" />
            <circle cx="16.8" cy="9.5" r="2.3" stroke="currentColor" strokeWidth="1.7" />
            <path d="M16.8 14.2a4.3 4.3 0 0 1 4 4.4" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
          </>
        );
      case 'settings':
      default:
        return (
          <>
            <circle cx="12" cy="12" r="4.2" fill={activeFill} opacity="0.35" stroke="currentColor" strokeWidth="1.9" />
            <circle cx="12" cy="12" r="1.5" fill="currentColor" />
            <path
              d="M12 3v2.5M12 18.5V21M3 12h2.5M18.5 12H21M5.6 5.6l1.8 1.8M16.6 16.6l1.8 1.8M18.4 5.6l-1.8 1.8M7.4 16.6l-1.8 1.8"
              stroke="currentColor"
              strokeWidth="1.9"
              strokeLinecap="round"
            />
          </>
        );
    }
  };

  return (
    <span
      className={`inline-flex shrink-0 items-center justify-center border transition-all duration-150 ${dim} ${
        active
          ? 'border-primary bg-primary text-primary-foreground shadow-[0_3px_10px_rgba(175,243,62,0.35)] ring-1 ring-primary/50 dark:border-primary dark:bg-primary dark:text-primary-foreground dark:shadow-[0_0_14px_rgba(175,243,62,0.28)]'
          : `${mod.surfaceClass} ${mod.inkClass} shadow-[inset_0_1px_0_rgba(255,255,255,0.75)] dark:shadow-[inset_0_1px_0_rgba(255,255,255,0.06)]`
      }`}
    >
      <svg viewBox="0 0 24 24" className={svgDim} fill="none" aria-hidden="true">
        {renderPaths()}
      </svg>
    </span>
  );
};

export const CategoryGlyph2027: React.FC<{ category: string; className?: string }> = ({
  category,
  className = 'h-5 w-5',
}) => {
  switch (category) {
    case 'coffee':
      return (
        <svg viewBox="0 0 24 24" className={className} fill="none" aria-hidden="true">
          <path d="M5 8h11v6.5A4.5 4.5 0 0 1 11.5 19h-2A4.5 4.5 0 0 1 5 14.5V8Z" fill="#aff33e" fillOpacity="0.35" stroke="currentColor" strokeWidth="1.9" strokeLinejoin="round" />
          <path d="M16 9.5h2a2.5 2.5 0 0 1 0 5h-2M8 4.5c0 .9-.7 1.3-.7 2M12 4.5c0 .9-.7 1.3-.7 2" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" />
        </svg>
      );
    case 'bakery':
      return (
        <svg viewBox="0 0 24 24" className={className} fill="none" aria-hidden="true">
          <path d="M4.5 15.5c0-4.2 3.3-8 7.5-8s7.5 3.8 7.5 8a2.5 2.5 0 0 1-2.5 2.5H7a2.5 2.5 0 0 1-2.5-2.5Z" fill="#f59e0b" fillOpacity="0.28" stroke="currentColor" strokeWidth="1.9" />
          <path d="M9 9.5 10.5 14M15 9.5 13.5 14" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
        </svg>
      );
    case 'food':
      return (
        <svg viewBox="0 0 24 24" className={className} fill="none" aria-hidden="true">
          <circle cx="12" cy="12" r="7.5" fill="#22c55e" fillOpacity="0.22" stroke="currentColor" strokeWidth="1.9" />
          <circle cx="12" cy="12" r="3.5" stroke="currentColor" strokeWidth="1.7" />
        </svg>
      );
    default:
      return (
        <svg viewBox="0 0 24 24" className={className} fill="none" aria-hidden="true">
          <path d="M12 3.5 19.5 7.8v8.4L12 20.5 4.5 16.2V7.8L12 3.5Z" fill="#aff33e" fillOpacity="0.3" stroke="currentColor" strokeWidth="1.9" strokeLinejoin="round" />
          <path d="M12 12 19.5 7.8M12 12 4.5 7.8M12 12v8.5" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
        </svg>
      );
  }
};

interface OdooAppLauncherProps {
  open: boolean;
  activeTab: WorkspaceTab;
  lang: 'ar' | 'en';
  activeKdsCount: number;
  onSelect: (tab: WorkspaceTab) => void;
  onClose: () => void;
}

export const OdooAppLauncher: React.FC<OdooAppLauncherProps> = ({
  open,
  activeTab,
  lang,
  activeKdsCount,
  onSelect,
  onClose,
}) => {
  const closeBtnRef = useRef<HTMLButtonElement>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (!open) return;
    previousFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const frameId = requestAnimationFrame(() => closeBtnRef.current?.focus());
    return () => {
      cancelAnimationFrame(frameId);
      previousFocusRef.current?.focus();
    };
  }, [open]);

  if (!open) return null;
  const isAr = lang === 'ar';

  return (
    <div
      className="animate-backdrop-enter fixed inset-0 z-50 flex items-center justify-center bg-slate-950/75 p-4"
      onClick={onClose}
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          onClose();
        }
      }}
      role="dialog"
      aria-modal="true"
      aria-label={isAr ? 'قائمة تطبيقات رَزْد' : 'RAZD Applications'}
    >
      <div
        className="animate-modal-enter shadow-surface w-full max-w-3xl overflow-hidden rounded-[var(--radius)] border border-border bg-background"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between border-b border-border bg-card px-6 py-4">
          <div className="flex items-center gap-3">
            <RazdLogoMark size="md" />
            <div>
              <h2 className="text-base font-bold text-foreground">
                {isAr ? 'تطبيقات نظام رَزْد' : 'RAZD Enterprise Suite'}
              </h2>
              <p className="text-xs text-muted-foreground">
                {isAr ? 'انتقل فوراً بين وحدات نقطة البيع وتخطيط موارد المؤسسة' : 'Jump across integrated POS & ERP modules'}
              </p>
            </div>
          </div>
          <button
            ref={closeBtnRef}
            type="button"
            onClick={onClose}
            aria-label={isAr ? 'إغلاق قائمة التطبيقات' : 'Close App Launcher'}
            className="flex h-9 w-9 items-center justify-center rounded-xl border border-border bg-card text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>

        <div className="grid grid-cols-2 gap-3.5 p-6 sm:grid-cols-4">
          {ODOO_MODULES.map((mod) => {
            const isCurrent = mod.id === activeTab;
            return (
              <button
                key={mod.id}
                type="button"
                aria-current={isCurrent ? 'page' : undefined}
                onClick={() => {
                  onSelect(mod.id);
                  onClose();
                }}
                className={`group relative flex flex-col items-center rounded-[var(--radius)] border p-4 text-center transition-all duration-150 hover:-translate-y-0.5 hover:shadow-surface active:scale-[0.98] ${
                  isCurrent
                    ? 'border-primary bg-accent/80 ring-2 ring-primary/40 dark:bg-card'
                    : 'border-border bg-card hover:border-secondary/40 dark:hover:border-primary/40'
                }`}
              >
                {mod.id === 'live' && activeKdsCount > 0 && (
                  <span className="font-mono-num absolute top-2.5 end-2.5 flex h-5 min-w-5 items-center justify-center rounded-lg bg-destructive px-1.5 text-[10px] font-bold text-destructive-foreground">
                    {activeKdsCount}
                  </span>
                )}
                <OdooModuleGlyph id={mod.id} size="lg" active={isCurrent} />
                <div className="mt-3 text-sm font-bold text-foreground group-hover:text-accent-foreground">
                  {isAr ? mod.labelAr : mod.labelEn}
                </div>
                <div className="mt-1 line-clamp-2 text-[11px] leading-snug text-muted-foreground">
                  {isAr ? mod.descAr : mod.descEn}
                </div>
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
};
