import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Search, ArrowLeft, X } from 'lucide-react';
import type { ErpState } from '../types/erp';
import { formatMoney } from '../lib/erpEngine';
import { ODOO_MODULES, OdooModuleGlyph } from './OdooIcons';

export type WorkspaceTab =
  | 'pos'
  | 'dashboard'
  | 'sales'
  | 'inventory'
  | 'finance'
  | 'live'
  | 'team'
  | 'settings';

interface CommandPaletteProps {
  open: boolean;
  state: ErpState;
  lang: 'ar' | 'en';
  onClose: () => void;
  onNavigate: (tab: WorkspaceTab) => void;
  onQuickAddProduct: (productId: string) => void;
  onViewInvoice: (invoiceId: string) => void;
}

type PaletteAction =
  | { kind: 'nav'; id: WorkspaceTab }
  | { kind: 'product'; id: string }
  | { kind: 'invoice'; id: string };

export const CommandPalette: React.FC<CommandPaletteProps> = ({
  open,
  state,
  lang,
  onClose,
  onNavigate,
  onQuickAddProduct,
  onViewInvoice,
}) => {
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const dialogRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const isAr = lang === 'ar';

  useEffect(() => {
    if (!open) return;
    previousFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setQuery('');
    setActiveIndex(0);
    const frameId = requestAnimationFrame(() => inputRef.current?.focus());
    return () => {
      cancelAnimationFrame(frameId);
      previousFocusRef.current?.focus();
    };
  }, [open]);

  const q = query.trim().toLowerCase();

  const matchedNav = useMemo(() => {
    const items = ODOO_MODULES.map((m) => ({
      id: m.id,
      label: isAr ? `${m.labelAr} — ${m.descAr}` : `${m.labelEn} — ${m.descEn}`,
    }));
    return q ? items.filter((n) => n.label.toLowerCase().includes(q)) : items;
  }, [q, isAr]);

  const matchedProducts = useMemo(() => {
    if (!q) return state.products.slice(0, 4);
    return state.products
      .filter(
        (p) =>
          p.nameAr.toLowerCase().includes(q) ||
          p.nameEn.toLowerCase().includes(q) ||
          p.sku.toLowerCase().includes(q) ||
          p.barcode.includes(q)
      )
      .slice(0, 5);
  }, [q, state.products]);

  const matchedInvoices = useMemo(() => {
    if (!q) return state.invoices.slice(0, 3);
    return state.invoices
      .filter(
        (i) =>
          i.invoiceNumber.toLowerCase().includes(q) ||
          (i.customerName ?? '').toLowerCase().includes(q)
      )
      .slice(0, 4);
  }, [q, state.invoices]);

  const flatActions = useMemo<PaletteAction[]>(
    () => [
      ...matchedNav.map((n): PaletteAction => ({ kind: 'nav', id: n.id })),
      ...matchedProducts.map((p): PaletteAction => ({ kind: 'product', id: p.id })),
      ...matchedInvoices.map((inv): PaletteAction => ({ kind: 'invoice', id: inv.id })),
    ],
    [matchedNav, matchedProducts, matchedInvoices]
  );

  useEffect(() => {
    setActiveIndex(0);
  }, [q, open]);

  useEffect(() => {
    if (!open || flatActions.length === 0) return;
    itemRefs.current[activeIndex]?.scrollIntoView({ block: 'nearest' });
  }, [activeIndex, open, flatActions.length]);

  const executeAction = useCallback(
    (action: PaletteAction) => {
      if (action.kind === 'nav') {
        onNavigate(action.id);
      } else if (action.kind === 'product') {
        onQuickAddProduct(action.id);
      } else {
        onViewInvoice(action.id);
      }
      onClose();
    },
    [onNavigate, onQuickAddProduct, onViewInvoice, onClose]
  );

  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      onClose();
      return;
    }

    if (e.key === 'Tab' && dialogRef.current) {
      const focusables = dialogRef.current.querySelectorAll<HTMLElement>(
        'input, button:not([disabled]), [tabindex]:not([tabindex="-1"])'
      );
      if (focusables.length > 0) {
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first.focus();
        }
      }
      return;
    }

    const total = flatActions.length;
    if (total === 0) return;

    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActiveIndex((prev) => (prev + 1) % total);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActiveIndex((prev) => (prev - 1 + total) % total);
    } else if (e.key === 'Home') {
      e.preventDefault();
      setActiveIndex(0);
    } else if (e.key === 'End') {
      e.preventDefault();
      setActiveIndex(total - 1);
    } else if (e.key === 'Enter') {
      const target = flatActions[activeIndex];
      if (target) {
        e.preventDefault();
        executeAction(target);
      }
    }
  };

  if (!open) return null;

  const navOffset = 0;
  const prodOffset = matchedNav.length;
  const invOffset = prodOffset + matchedProducts.length;
  const activeOptionId =
    flatActions.length > 0 ? `cmd-option-${activeIndex}` : undefined;

  return (
    <div
      className="animate-backdrop-enter fixed inset-0 z-50 flex items-start justify-center bg-slate-950/75 px-4 pt-[12vh]"
      onClick={onClose}
      onKeyDown={handleKeyDown}
      role="dialog"
      aria-modal="true"
      aria-label={isAr ? 'البحث السريع والأوامر' : 'Quick Search & Commands'}
    >
      <div
        ref={dialogRef}
        className="animate-modal-enter shadow-surface w-full max-w-xl overflow-hidden rounded-[var(--radius)] border border-border bg-popover text-popover-foreground"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center gap-3 border-b border-border px-4 py-3.5">
          <Search
            className="h-4 w-4 shrink-0 text-muted-foreground stroke-[2.2]"
            aria-hidden="true"
          />
          <input
            ref={inputRef}
            type="text"
            role="combobox"
            aria-expanded="true"
            aria-controls="cmd-palette-list"
            aria-activedescendant={activeOptionId}
            aria-autocomplete="list"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={
              isAr
                ? 'ابحث عن شاشة، منتج، باركود، أو رقم فاتورة...'
                : 'Jump to workspace, product, SKU, or invoice...'
            }
            className="w-full bg-transparent text-sm text-foreground placeholder-muted-foreground focus:outline-none"
          />
          <button
            type="button"
            onClick={onClose}
            aria-label={isAr ? 'إغلاق البحث' : 'Close search'}
            className="rounded-xl p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>

        <div
          id="cmd-palette-list"
          role="listbox"
          aria-label={isAr ? 'نتائج البحث' : 'Search results'}
          className="max-h-[60vh] overflow-y-auto p-2"
        >
          {flatActions.length === 0 ? (
            <div className="px-4 py-10 text-center">
              <p className="text-sm font-semibold text-foreground">
                {isAr ? 'لا توجد نتائج مطابقة' : 'No matching results'}
              </p>
              <p className="mt-1 text-xs text-muted-foreground">
                {isAr
                  ? 'جرّب البحث باسم منتج أو باركود أو رقم فاتورة أو قسم.'
                  : 'Try searching by workspace, product name, SKU, barcode, or invoice number.'}
              </p>
            </div>
          ) : (
            <>
              {matchedNav.length > 0 && (
                <div className="mb-2">
                  <div className="px-3 py-1.5 text-[11px] font-semibold text-muted-foreground">
                    {isAr ? 'الأقسام الرئيسية' : 'Workspaces'}
                  </div>
                  {matchedNav.map((item, idx) => {
                    const flatIdx = navOffset + idx;
                    const selected = flatIdx === activeIndex;
                    return (
                      <button
                        key={item.id}
                        id={`cmd-option-${flatIdx}`}
                        ref={(el) => {
                          itemRefs.current[flatIdx] = el;
                        }}
                        type="button"
                        role="option"
                        aria-selected={selected}
                        onMouseEnter={() => setActiveIndex(flatIdx)}
                        onClick={() => executeAction({ kind: 'nav', id: item.id })}
                        className={`flex w-full items-center justify-between rounded-xl px-3 py-2 text-start text-sm font-medium text-foreground transition-colors ${
                          selected ? 'bg-muted' : 'hover:bg-muted'
                        }`}
                      >
                        <span className="flex items-center gap-2.5">
                          <OdooModuleGlyph id={item.id} size="sm" />
                          {item.label}
                        </span>
                        <ArrowLeft
                          className="h-3.5 w-3.5 text-muted-foreground ltr:rotate-180"
                          aria-hidden="true"
                        />
                      </button>
                    );
                  })}
                </div>
              )}

              {matchedProducts.length > 0 && (
                <div className="mb-2 border-t border-border pt-2">
                  <div className="px-3 py-1.5 text-[11px] font-semibold text-muted-foreground">
                    {isAr ? 'إضافة سريعة لنقطة البيع' : 'Quick Add to POS'}
                  </div>
                  {matchedProducts.map((p, idx) => {
                    const flatIdx = prodOffset + idx;
                    const selected = flatIdx === activeIndex;
                    return (
                      <button
                        key={p.id}
                        id={`cmd-option-${flatIdx}`}
                        ref={(el) => {
                          itemRefs.current[flatIdx] = el;
                        }}
                        type="button"
                        role="option"
                        aria-selected={selected}
                        onMouseEnter={() => setActiveIndex(flatIdx)}
                        onClick={() => executeAction({ kind: 'product', id: p.id })}
                        className={`flex w-full items-center justify-between rounded-xl px-3 py-2 text-start text-sm transition-colors ${
                          selected ? 'bg-muted' : 'hover:bg-muted'
                        }`}
                      >
                        <div>
                          <div className="font-semibold text-foreground">
                            {isAr ? p.nameAr : p.nameEn}
                          </div>
                          <div className="text-xs text-muted-foreground">
                            {p.sku} · {isAr ? `متوفر ${p.stockQty}` : `Stock ${p.stockQty}`}
                          </div>
                        </div>
                        <span className="font-mono-num text-xs font-bold text-accent-foreground">
                          {formatMoney(p.priceMinor, state.config.currency, lang)}
                        </span>
                      </button>
                    );
                  })}
                </div>
              )}

              {matchedInvoices.length > 0 && (
                <div className="border-t border-border pt-2">
                  <div className="px-3 py-1.5 text-[11px] font-semibold text-muted-foreground">
                    {isAr ? 'أحدث الفواتير' : 'Recent Invoices'}
                  </div>
                  {matchedInvoices.map((inv, idx) => {
                    const flatIdx = invOffset + idx;
                    const selected = flatIdx === activeIndex;
                    return (
                      <button
                        key={inv.id}
                        id={`cmd-option-${flatIdx}`}
                        ref={(el) => {
                          itemRefs.current[flatIdx] = el;
                        }}
                        type="button"
                        role="option"
                        aria-selected={selected}
                        onMouseEnter={() => setActiveIndex(flatIdx)}
                        onClick={() => executeAction({ kind: 'invoice', id: inv.id })}
                        className={`flex w-full items-center justify-between rounded-xl px-3 py-2 text-start text-sm transition-colors ${
                          selected ? 'bg-muted' : 'hover:bg-muted'
                        }`}
                      >
                        <div>
                          <span className="font-mono-num font-semibold text-foreground">
                            {inv.invoiceNumber}
                          </span>
                          <span className="mx-2 text-muted-foreground">·</span>
                          <span className="text-xs text-muted-foreground">
                            {inv.customerName || (isAr ? 'عميل نقدي' : 'Walk-in')}
                          </span>
                        </div>
                        <span className="font-mono-num text-xs font-semibold text-foreground">
                          {formatMoney(inv.totalMinor, state.config.currency, lang)}
                        </span>
                      </button>
                    );
                  })}
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
};
