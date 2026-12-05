import { Component, Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState, type ErrorInfo, type FormEvent, type ReactNode } from 'react';
import {
  ShoppingCart,
  Search,
  Menu,
  X,
  PanelRightClose,
  PanelRightOpen,
  UserCheck,
  Sun,
  Moon,
  ChevronDown,
  Building2,
  Check,
  CheckCircle2,
  AlertCircle,
} from 'lucide-react';
import type { ErpState, Invoice, StaffUser } from './types/erp';
import { computeFinancialSummary, computeTrialBalance } from './lib/erpEngine';
import {
  apiPost,
  apiRequest,
  getServerBaseUrl,
  isNativeAppShell,
  setServerBaseUrl,
  type BootstrapResponse,
} from './lib/api';
import { PosWorkspace, type PosCartItem } from './components/PosWorkspace';
import { OnboardingModal } from './components/OnboardingModal';

function createLazyViews() {
  return {
    DashboardView: lazy(() =>
      import('./components/DashboardView').then((m) => ({ default: m.DashboardView }))
    ),
    SalesCrmView: lazy(() =>
      import('./components/SalesCrmView').then((m) => ({ default: m.SalesCrmView }))
    ),
    InventoryView: lazy(() =>
      import('./components/InventoryView').then((m) => ({ default: m.InventoryView }))
    ),
    FinanceView: lazy(() =>
      import('./components/FinanceView').then((m) => ({ default: m.FinanceView }))
    ),
    LiveScreensView: lazy(() =>
      import('./components/LiveScreensView').then((m) => ({ default: m.LiveScreensView }))
    ),
    TeamBranchesView: lazy(() =>
      import('./components/TeamBranchesView').then((m) => ({ default: m.TeamBranchesView }))
    ),
    SettingsView: lazy(() =>
      import('./components/SettingsView').then((m) => ({ default: m.SettingsView }))
    ),
  };
}

interface ViewErrorBoundaryProps {
  viewKey: WorkspaceTab;
  isAr: boolean;
  onReloadView: () => void;
  onReturnToPos: () => void;
  children: ReactNode;
}

interface ViewErrorBoundaryState {
  hasError: boolean;
}

class ViewErrorBoundary extends Component<ViewErrorBoundaryProps, ViewErrorBoundaryState> {
  state: ViewErrorBoundaryState = { hasError: false };

  static getDerivedStateFromError(): ViewErrorBoundaryState {
    return { hasError: true };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    if (import.meta.env.DEV) {
      console.error('[RAZD] Failed to load workspace view:', error, info.componentStack);
    }
  }

  componentDidUpdate(prevProps: ViewErrorBoundaryProps) {
    if (prevProps.viewKey !== this.props.viewKey && this.state.hasError) {
      this.setState({ hasError: false });
    }
  }

  handleReload = () => {
    this.props.onReloadView();
    this.setState({ hasError: false });
  };

  render() {
    if (!this.state.hasError) return this.props.children;
    const { isAr, onReturnToPos } = this.props;
    return (
      <div
        role="alert"
        className="flex h-full min-h-[260px] items-center justify-center p-6"
      >
        <div className="shadow-surface w-full max-w-sm rounded-[var(--radius)] border border-border bg-card p-6 text-center">
          <div className="mx-auto flex h-10 w-10 items-center justify-center rounded-xl bg-destructive/10 text-destructive">
            <AlertCircle className="h-5 w-5" aria-hidden="true" />
          </div>
          <h2 className="mt-3 text-sm font-bold text-foreground">
            {isAr ? 'تعذر تحميل هذه الشاشة' : 'Unable to load this view'}
          </h2>
          <p className="mt-1.5 text-xs text-muted-foreground">
            {isAr
              ? 'تحقق من اتصالك بالإنترنت ثم أعد تحميل الشاشة. بيانات نقطة البيع محفوظة.'
              : 'Check your connection and reload the view. Your POS register stays intact.'}
          </p>
          <div className="mt-4 flex items-center justify-center gap-2">
            <button
              type="button"
              onClick={this.handleReload}
              className="rounded-xl bg-primary px-4 py-2 text-xs font-bold text-primary-foreground hover:bg-[#9ee22d]"
            >
              {isAr ? 'إعادة تحميل الشاشة' : 'Reload view'}
            </button>
            <button
              type="button"
              onClick={onReturnToPos}
              className="rounded-xl border border-border bg-card px-3.5 py-2 text-xs font-semibold text-foreground hover:bg-muted"
            >
              {isAr ? 'العودة لنقطة البيع' : 'Back to POS'}
            </button>
          </div>
        </div>
      </div>
    );
  }
}
import { ReceiptModal } from './components/ReceiptModal';
import { CommandPalette, type WorkspaceTab } from './components/CommandPalette';
import {
  AppGridGlyph,
  RAZD_MODULES,
  RazdAppLauncher,
  RazdModuleGlyph,
  RazdLogoMark,
} from './components/RazdIcons';

function readStorage(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeStorage(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // Ignore storage errors in private browsing / restricted environments
  }
}

export default function App() {
  const [state, setState] = useState<ErpState | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [standaloneScreen, setStandaloneScreen] = useState<'kds' | 'customer' | null>(() => {
    const q = new URLSearchParams(window.location.search).get('screen');
    if (q === 'kds' || q === 'customer') return q;
    const p = window.location.pathname;
    if (p.includes('/customer-display')) return 'customer';
    if (p.includes('/kds')) return 'kds';
    return null;
  });

  const [activeTab, setActiveTab] = useState<WorkspaceTab>(() => {
    const q = new URLSearchParams(window.location.search).get('screen');
    if (q === 'kds' || q === 'customer') return 'live';
    const p = window.location.pathname;
    if (p.includes('/kds') || p.includes('/customer-display')) return 'live';
    return 'pos';
  });
  const [liveInitial] = useState<'kds' | 'customer'>(() => {
    const q = new URLSearchParams(window.location.search).get('screen');
    if (q === 'customer') return 'customer';
    return window.location.pathname.includes('/customer-display') ? 'customer' : 'kds';
  });

  const [onboardingOpen, setOnboardingOpen] = useState<boolean>(
    () => !standaloneScreen && readStorage('razd.onboarded') !== '1'
  );

  const [lang, setLang] = useState<'ar' | 'en'>(() =>
    readStorage('razd.lang') === 'en' ? 'en' : 'ar'
  );
  const [darkMode, setDarkMode] = useState<boolean>(
    () => readStorage('razd.darkMode') === '1'
  );
  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(
    () => readStorage('razd.sidebarCollapsed') === '1'
  );
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [commandOpen, setCommandOpen] = useState(false);
  const [appLauncherOpen, setAppLauncherOpen] = useState(false);
  const [pinModalOpen, setPinModalOpen] = useState(false);
  const [switchTarget, setSwitchTarget] = useState<StaffUser | null>(null);
  const [switchPin, setSwitchPin] = useState('');
  const [pinError, setPinError] = useState<string | null>(null);
  const [pinSubmitting, setPinSubmitting] = useState(false);
  const [branchMenuOpen, setBranchMenuOpen] = useState(false);

  const [activeUserId, setActiveUserId] = useState('u-owner');
  const [isAuthenticated, setIsAuthenticated] = useState(true);
  const [lockTargetId, setLockTargetId] = useState('');
  const [lockPin, setLockPin] = useState('');
  const [lockError, setLockError] = useState<string | null>(null);
  const [lockSubmitting, setLockSubmitting] = useState(false);
  const [serverUrlInput, setServerUrlInput] = useState(() => getServerBaseUrl());
  const [financeSubTab, setFinanceSubTab] = useState<'pnl' | 'ledger' | 'vat' | 'shifts'>('pnl');
  const [cart, setCart] = useState<PosCartItem[]>([]);
  const [previewInvoice, setPreviewInvoice] = useState<Invoice | null>(null);
  const [toast, setToast] = useState<{ msg: string; tone: 'ok' | 'error' } | null>(null);
  const [viewReloadKey, setViewReloadKey] = useState(0);
  // Recreate lazy wrappers on retry so React does not reuse a cached rejected module promise
  const lazyViews = useMemo(() => createLazyViews(), [viewReloadKey]);

  const mountedRef = useRef(true);
  const bootstrapReqIdRef = useRef(0);
  const bootstrapAbortRef = useRef<AbortController | null>(null);

  const isAr = lang === 'ar';

  const notify = useCallback((msg: string, tone: 'ok' | 'error' = 'ok') => {
    setToast({ msg, tone });
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), 3400);
    return () => clearTimeout(t);
  }, [toast]);

  useEffect(() => {
    document.documentElement.lang = lang;
    document.documentElement.dir = lang === 'ar' ? 'rtl' : 'ltr';
    writeStorage('razd.lang', lang);
  }, [lang]);

  useEffect(() => {
    document.documentElement.classList.toggle('dark', darkMode);
    const themeMeta = document.querySelector('meta[name="theme-color"]');
    if (themeMeta) {
      themeMeta.setAttribute('content', darkMode ? '#181818' : '#ffffff');
    }
    writeStorage('razd.darkMode', darkMode ? '1' : '0');
  }, [darkMode]);

  useEffect(() => {
    writeStorage('razd.sidebarCollapsed', sidebarCollapsed ? '1' : '0');
  }, [sidebarCollapsed]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setCommandOpen((v) => !v);
      } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'j') {
        e.preventDefault();
        setAppLauncherOpen((v) => !v);
      } else if (e.key === 'Escape') {
        setCommandOpen(false);
        setAppLauncherOpen(false);
        setPinModalOpen(false);
        setSwitchTarget(null);
        setSwitchPin('');
        setPinError(null);
        setPinSubmitting(false);
        setBranchMenuOpen(false);
        setMobileMenuOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const closePinModal = useCallback(() => {
    setPinModalOpen(false);
    setSwitchTarget(null);
    setSwitchPin('');
    setPinError(null);
    setPinSubmitting(false);
  }, []);

  const handleVerifyPin = useCallback(
    async (e: FormEvent) => {
      e.preventDefault();
      if (!switchTarget || pinSubmitting) return;
      const trimmedPin = switchPin.trim();
      if (!trimmedPin) {
        setPinError(isAr ? 'أدخل رمز PIN للمتابعة' : 'Enter operator PIN to continue');
        return;
      }
      setPinSubmitting(true);
      setPinError(null);
      try {
        const res = await apiPost<{ ok: boolean; user: StaffUser }>('/api/auth/verify-pin', {
          userId: switchTarget.id,
          pin: trimmedPin,
        });
        if (!mountedRef.current) return;
        if (!res.ok) {
          setPinError(isAr ? 'رمز PIN غير صحيح. أعد المحاولة.' : 'Invalid PIN. Try again.');
          return;
        }
        const verified = res.user ?? switchTarget;
        setActiveUserId(verified.id);
        closePinModal();
        notify(
          isAr ? `تم التبديل إلى ${verified.name}` : `Switched operator to ${verified.name}`,
          'ok'
        );
      } catch (err) {
        if (!mountedRef.current) return;
        const msg = err instanceof Error ? err.message.trim() : '';
        setPinError(
          msg || (isAr ? 'رمز PIN غير صحيح. أعد المحاولة.' : 'Invalid PIN. Please try again.')
        );
      } finally {
        if (mountedRef.current) setPinSubmitting(false);
      }
    },
    [closePinModal, isAr, notify, pinSubmitting, switchPin, switchTarget]
  );

  const handleLockLogin = useCallback(
    async (e: FormEvent) => {
      e.preventDefault();
      if (!lockTargetId || lockSubmitting) return;
      const trimmed = lockPin.trim();
      if (!trimmed) {
        setLockError(isAr ? 'أدخل رمز PIN للدخول' : 'Enter your PIN to sign in');
        return;
      }
      setLockSubmitting(true);
      setLockError(null);
      try {
        const res = await apiPost<{ ok: boolean; user: StaffUser }>('/api/auth/verify-pin', {
          userId: lockTargetId,
          pin: trimmed,
        });
        if (!mountedRef.current) return;
        if (!res.ok || !res.user) {
          setLockError(isAr ? 'رمز PIN غير صحيح. أعد المحاولة.' : 'Invalid PIN. Try again.');
          return;
        }
        setActiveUserId(res.user.id);
        setIsAuthenticated(true);
        setLockPin('');
        setLockError(null);
        notify(isAr ? `مرحباً ${res.user.name}` : `Signed in as ${res.user.name}`, 'ok');
      } catch (err) {
        if (!mountedRef.current) return;
        setLockError(
          err instanceof Error && err.message.trim()
            ? err.message
            : isAr
              ? 'رمز PIN غير صحيح. أعد المحاولة.'
              : 'Invalid PIN. Try again.'
        );
      } finally {
        if (mountedRef.current) setLockSubmitting(false);
      }
    },
    [isAr, lockPin, lockSubmitting, lockTargetId, notify]
  );

  const handleLockScreen = useCallback(async () => {
    closePinModal();
    try {
      await apiPost('/api/auth/logout');
    } catch {
      // Proceed to local lock screen even if logout request fails
    }
    setLockTargetId(activeUserId);
    setLockPin('');
    setLockError(null);
    setIsAuthenticated(false);
  }, [activeUserId, closePinModal]);

  const loadBootstrap = useCallback(async () => {
    if (isNativeAppShell() && !getServerBaseUrl()) {
      setError(
        isAr
          ? 'أدخل عنوان IP الخاص بجهاز الكاشير أو السيرفر للاتصال'
          : 'Enter your POS server IP address to connect'
      );
      setLoading(false);
      return;
    }
    bootstrapAbortRef.current?.abort();
    const controller = new AbortController();
    bootstrapAbortRef.current = controller;
    const reqId = ++bootstrapReqIdRef.current;
    setLoading(true);
    setError(null);
    try {
      const data = await apiRequest<BootstrapResponse>('/api/bootstrap', {
        method: 'GET',
        signal: controller.signal,
      });
      if (!mountedRef.current || controller.signal.aborted || reqId !== bootstrapReqIdRef.current) {
        return;
      }
      setState(data.state);
      const reqAuth = Boolean(data.authRequired);
      if (data.authenticatedUser) {
        setActiveUserId(data.authenticatedUser.id);
        setIsAuthenticated(true);
      } else if (reqAuth) {
        setIsAuthenticated(false);
        const firstActive = data.state.users.find((u) => u.active);
        if (firstActive) setLockTargetId(firstActive.id);
      } else {
        setIsAuthenticated(true);
      }
      setError(null);
    } catch (err) {
      if (!mountedRef.current || controller.signal.aborted || reqId !== bootstrapReqIdRef.current) {
        return;
      }
      setError(err instanceof Error && err.message.trim() ? err.message : 'BOOTSTRAP_FAILED');
    } finally {
      if (mountedRef.current && reqId === bootstrapReqIdRef.current) {
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    loadBootstrap();
    return () => {
      bootstrapAbortRef.current?.abort();
    };
  }, [loadBootstrap]);

  const handleStateRefresh = useCallback((nextState: ErpState, invoice?: Invoice) => {
    setState(nextState);
    if (invoice) setPreviewInvoice(invoice);
  }, []);

  const handleDrainTax = useCallback(async () => {
    try {
      const res = await apiPost<{ submittedCount: number; state: ErpState }>('/api/tax/drain');
      setState(res.state);
      notify(
        isAr
          ? `تم إرسال ${res.submittedCount} فواتير بنجاح لهيئة الضرائب`
          : `Submitted ${res.submittedCount} invoices to tax authority`,
        'ok'
      );
    } catch (err) {
      notify(err instanceof Error ? err.message : isAr ? 'تعذر إرسال الفواتير الضريبية. أعد المحاولة.' : 'Tax submission failed. Please retry.', 'error');
    }
  }, [isAr, notify]);

  const handleSwitchBranch = useCallback(
    async (branchId: string) => {
      try {
        const res = await apiPost<{ branch: { nameAr: string; nameEn: string }; state: ErpState }>(
          `/api/branches/${branchId}/switch`,
          { userId: activeUserId }
        );
        setState(res.state);
        setCart([]);
        notify(
          isAr
            ? `تم التبديل إلى ${res.branch.nameAr} وتحديث أرصدة المخزون`
            : `Switched to ${res.branch.nameEn}`,
          'ok'
        );
      } catch (err) {
        notify(err instanceof Error ? err.message : isAr ? 'تعذر تبديل الفرع. أعد المحاولة.' : 'Unable to switch branch. Please retry.', 'error');
      }
    },
    [activeUserId, isAr, notify]
  );

  const trialBalance = useMemo(
    () => (state ? computeTrialBalance(state.accounts, state.journalEntries) : null),
    [state]
  );
  const summary = useMemo(
    () => (state ? computeFinancialSummary(state.journalEntries, state.invoices) : null),
    [state]
  );
  const returnedIds = useMemo(() => {
    if (!state) return new Set<string>();
    return new Set(
      state.invoices
        .filter((i) => i.docType === 'CREDIT_NOTE' && i.origInvoiceId)
        .map((i) => i.origInvoiceId!)
    );
  }, [state]);

  if (loading && !state) {
    return (
      <div className="flex h-screen items-center justify-center bg-background">
        <div className="text-center">
          <div className="mx-auto h-9 w-9 animate-spin rounded-full border-2 border-border border-t-primary" />
          <p className="mt-3 text-sm font-semibold text-muted-foreground">
            {isAr ? 'جاري تحميل نظام رَزْد...' : 'Loading RAZD POS & ERP...'}
          </p>
        </div>
      </div>
    );
  }

  if (error || !state || !trialBalance || !summary) {
    const errorMessage =
      error && error !== 'BOOTSTRAP_FAILED'
        ? error
        : isAr
          ? 'تعذر تحميل بيانات النظام. تحقق من الاتصال وأعد المحاولة.'
          : 'Unable to load workspace data. Check your connection and retry.';
    return (
      <div role="alert" className="flex h-screen items-center justify-center bg-background p-6">
        <div className="shadow-surface w-full max-w-sm rounded-[var(--radius)] border border-border bg-card p-6 text-center">
          <h1 className="text-sm font-bold text-destructive">
            {isAr ? 'تعذر الاتصال بالنظام' : 'Connection Error'}
          </h1>
          <p className="mt-2 text-xs text-muted-foreground">{errorMessage}</p>
          <div className="mt-4 space-y-2 border-t border-border pt-4 text-start">
            <label className="block text-[11px] font-semibold text-muted-foreground">
              {isAr ? 'عنوان السيرفر (IP جهاز الكاشير على الشبكة)' : 'POS Server Address (LAN IP or Domain)'}
            </label>
            <input
              type="text"
              inputMode="url"
              dir="ltr"
              value={serverUrlInput}
              onChange={(e) => setServerUrlInput(e.target.value)}
              placeholder="192.168.1.13:3000"
              className="font-mono-num h-9 w-full rounded-xl border border-input bg-background px-3 text-xs text-foreground"
            />
          </div>
          <div className="mt-3 flex items-center justify-center gap-2">
            <button
              type="button"
              onClick={() => {
                setServerBaseUrl(serverUrlInput);
                loadBootstrap();
              }}
              className="rounded-xl bg-primary px-4 py-2 text-xs font-bold text-primary-foreground hover:bg-[#9ee22d]"
            >
              {serverUrlInput.trim()
                ? isAr ? 'اتصال بالسيرفر' : 'Connect'
                : isAr ? 'إعادة المحاولة' : 'Retry'}
            </button>
          </div>
        </div>
      </div>
    );
  }

  const activeUser: StaffUser =
    state.users.find((u) => u.id === activeUserId) ?? state.users[0];
  const currentNav = RAZD_MODULES.find((n) => n.id === activeTab) ?? RAZD_MODULES[0];
  const activeKdsCount = state.kdsOrders.filter((k) => k.status !== 'SERVED').length;

  const activeBranch =
    state.branches.find((b) => b.id === state.config.activeBranchId) ?? state.branches[0];

  if (!standaloneScreen && !isAuthenticated) {
    const activeUsers = state.users.filter((u) => u.active);
    const chosenId = lockTargetId || activeUsers[0]?.id || '';
    return (
      <div className="flex min-h-dvh w-full items-center justify-center bg-background p-4 text-foreground">
        <form
          onSubmit={handleLockLogin}
          className="shadow-surface w-full max-w-sm rounded-[var(--radius)] border border-border bg-card p-6"
        >
          <div className="flex items-center gap-3 border-b border-border pb-4">
            <RazdLogoMark size="md" />
            <div>
              <h1 className="text-base font-bold text-foreground">
                {isAr ? 'تسجيل دخول الكاشير' : 'Operator Sign In'}
              </h1>
              <p className="text-xs text-muted-foreground">
                {state.config.sellerName} · {state.config.branchName}
              </p>
            </div>
          </div>

          <div className="mt-4 space-y-3">
            <div>
              <label className="mb-1.5 block text-xs font-semibold text-muted-foreground">
                {isAr ? 'اختر الموظف' : 'Select Operator'}
              </label>
              <div className="space-y-1.5">
                {activeUsers.map((u) => {
                  const selected = u.id === chosenId;
                  return (
                    <button
                      key={u.id}
                      type="button"
                      onClick={() => {
                        setLockTargetId(u.id);
                        setLockError(null);
                      }}
                      className={`flex w-full items-center justify-between rounded-xl border px-3 py-2.5 text-start text-xs transition-colors ${
                        selected
                          ? 'border-primary bg-accent font-bold text-accent-foreground'
                          : 'border-border bg-background text-foreground hover:bg-muted'
                      }`}
                    >
                      <span>{u.name}</span>
                      <span className="text-[11px] opacity-75">{u.role}</span>
                    </button>
                  );
                })}
              </div>
            </div>

            <div>
              <label htmlFor="lock-pin-input" className="mb-1.5 block text-xs font-semibold text-muted-foreground">
                {isAr ? 'رمز الدخول (PIN)' : 'Operator PIN'}
              </label>
              <input
                id="lock-pin-input"
                type="password"
                inputMode="numeric"
                autoComplete="one-time-code"
                maxLength={6}
                autoFocus
                disabled={lockSubmitting}
                value={lockPin}
                onChange={(e) => {
                  setLockPin(e.target.value.replace(/\D/g, '').slice(0, 6));
                  if (lockError) setLockError(null);
                }}
                placeholder="••••"
                className="font-mono-num h-11 w-full rounded-xl border border-input bg-background px-3 text-center text-base tracking-[0.35em] text-foreground focus:border-primary focus:outline-none"
              />
            </div>

            {lockError && (
              <p role="alert" className="rounded-xl border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs font-semibold text-destructive">
                {lockError}
              </p>
            )}

            <button
              type="submit"
              disabled={lockSubmitting || !lockPin.trim() || !chosenId}
              className="h-11 w-full rounded-xl bg-primary text-sm font-bold text-primary-foreground transition-colors hover:bg-[#9ee22d] active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-50"
            >
              {lockSubmitting
                ? isAr ? 'جاري التحقق...' : 'Signing in...'
                : isAr ? 'دخول للنظام' : 'Unlock Register'}
            </button>
          </div>
        </form>
      </div>
    );
  }

  if (standaloneScreen) {
    return (
      <div className="flex h-dvh w-full flex-col overflow-hidden bg-background text-foreground">
        <Suspense
          fallback={
            <div className="flex h-full items-center justify-center">
              <div className="h-8 w-8 animate-spin rounded-full border-2 border-border border-t-primary" />
            </div>
          }
        >
          <lazyViews.LiveScreensView
            state={state}
            lang={lang}
            initialScreen={standaloneScreen}
            standalone
            onExitStandalone={() => {
              setStandaloneScreen(null);
              window.history.replaceState({}, '', '/');
              setActiveTab('pos');
            }}
            onStateRefresh={handleStateRefresh}
            onNotify={notify}
          />
        </Suspense>
      </div>
    );
  }

  return (
    <div className="flex h-dvh w-full overflow-hidden bg-background text-foreground">
      {mobileMenuOpen && (
        <div
          className="fixed inset-0 z-40 bg-black/65 lg:hidden"
          onClick={() => setMobileMenuOpen(false)}
        />
      )}

      <aside
        aria-label={isAr ? 'القائمة الرئيسية' : 'Main Navigation'}
        className={`fixed inset-y-0 start-0 z-50 flex flex-col border-e border-sidebar-border bg-sidebar text-sidebar-foreground transition-colors duration-200 lg:static ${
          sidebarCollapsed ? 'lg:w-[70px]' : 'lg:w-[244px]'
        } w-[264px] ${
          mobileMenuOpen
            ? 'translate-x-0 shadow-2xl lg:shadow-none'
            : isAr
              ? 'translate-x-full lg:translate-x-0'
              : '-translate-x-full lg:translate-x-0'
        }`}
      >
        <div
          className={`flex h-15 shrink-0 items-center border-b border-sidebar-border ${
            sidebarCollapsed ? 'justify-between px-4 lg:justify-center lg:px-0' : 'justify-between px-4'
          }`}
        >
          <button
            type="button"
            onClick={() => {
              setAppLauncherOpen(true);
              setMobileMenuOpen(false);
            }}
            title={isAr ? 'قائمة تطبيقات رَزْد (⌘J)' : 'RAZD App Switcher (⌘J)'}
            className="flex items-center gap-2.5 overflow-hidden rounded-xl p-1 transition-transform hover:scale-[1.02]"
          >
            <RazdLogoMark size="sm" />
            {!sidebarCollapsed && (
              <div className="min-w-0 text-start">
                <div className="truncate text-[15px] leading-tight font-bold tracking-tight text-sidebar-foreground">
                  {isAr ? 'رَزْد' : 'RAZD'}
                </div>
                <div className="truncate text-[10px] font-semibold tracking-wider text-muted-foreground uppercase">
                  POS · ERP
                </div>
              </div>
            )}
          </button>
          <button
            type="button"
            onClick={() => setMobileMenuOpen(false)}
            aria-label={isAr ? 'إغلاق القائمة' : 'Close menu'}
            className="flex h-8 w-8 items-center justify-center rounded-xl text-muted-foreground hover:bg-sidebar-accent hover:text-sidebar-foreground lg:hidden"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>

        <div className="border-b border-sidebar-border p-3 lg:hidden">
          <div className="mb-1.5 text-[11px] font-semibold text-muted-foreground">
            {isAr ? 'الفرع النشط' : 'Active Branch'}
          </div>
          <div className="space-y-1">
            {state.branches.map((b) => {
              const selected = b.id === activeBranch?.id;
              return (
                <button
                  key={b.id}
                  type="button"
                  onClick={() => {
                    handleSwitchBranch(b.id);
                    setMobileMenuOpen(false);
                  }}
                  className={`flex w-full items-center justify-between rounded-xl px-2.5 py-2 text-start text-xs font-semibold transition-colors ${
                    selected
                      ? 'bg-accent text-accent-foreground ring-1 ring-primary/40 dark:bg-sidebar-accent dark:text-primary dark:ring-primary/35'
                      : 'text-muted-foreground hover:bg-sidebar-accent hover:text-sidebar-foreground'
                  }`}
                >
                  <span className="truncate">{isAr ? b.nameAr : b.nameEn}</span>
                  {selected && (
                    <Check className="h-3.5 w-3.5 shrink-0 text-accent-foreground" aria-hidden="true" />
                  )}
                </button>
              );
            })}
          </div>
        </div>

        <nav className="flex-1 space-y-1.5 overflow-y-auto p-2.5">
          {RAZD_MODULES.map((item) => {
            const active = activeTab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                aria-current={active ? 'page' : undefined}
                title={isAr ? item.labelAr : item.labelEn}
                onClick={() => {
                  if (item.id === 'finance') setFinanceSubTab('pnl');
                  setActiveTab(item.id);
                  setMobileMenuOpen(false);
                }}
                className={`group relative flex w-full items-center gap-2.5 rounded-xl text-[13.5px] font-semibold transition-colors duration-150 active:scale-[0.985] ${
                  sidebarCollapsed
                    ? 'px-2.5 py-2 lg:mx-auto lg:h-11 lg:w-11 lg:justify-center lg:px-0 lg:py-0'
                    : 'px-2.5 py-2'
                } ${
                  active
                    ? 'bg-accent text-accent-foreground ring-1 ring-primary/45 dark:bg-sidebar-accent dark:text-primary dark:ring-primary/35'
                    : 'text-muted-foreground hover:bg-sidebar-accent hover:text-sidebar-foreground'
                }`}
              >
                {active && (
                  <span
                    aria-hidden="true"
                    className={`absolute start-0 top-1/2 h-5 w-1 -translate-y-1/2 rounded-e-full bg-primary ${
                      sidebarCollapsed ? 'lg:hidden' : ''
                    }`}
                  />
                )}
                <RazdModuleGlyph id={item.id} size="sm" active={active} />
                {sidebarCollapsed && item.id === 'live' && activeKdsCount > 0 && (
                  <span className="font-mono-num hidden lg:flex absolute -top-0.5 -end-0.5 h-4 min-w-4 items-center justify-center rounded-full bg-destructive px-1 text-[10px] font-bold text-destructive-foreground shadow-xs">
                    {activeKdsCount}
                  </span>
                )}
                <span
                  className={`flex flex-1 items-center justify-between truncate ${
                    sidebarCollapsed ? 'lg:hidden' : ''
                  }`}
                >
                  <span className="truncate">{isAr ? item.labelAr : item.labelEn}</span>
                  {item.id === 'live' && activeKdsCount > 0 && (
                    <span className="font-mono-num rounded-lg bg-destructive/15 px-1.5 py-0.5 text-[11px] font-bold text-destructive dark:bg-destructive/30 dark:text-rose-300">
                      {activeKdsCount}
                    </span>
                  )}
                </span>
              </button>
            );
          })}
        </nav>

        <div
          className={`flex border-t border-sidebar-border p-2.5 ${
            sidebarCollapsed
              ? 'items-center gap-1.5 lg:flex-col lg:items-center lg:gap-2'
              : 'items-center gap-1.5'
          }`}
        >
          <button
            type="button"
            onClick={() => setPinModalOpen(true)}
            title={`${activeUser.name} (${activeUser.role})`}
            className={`flex min-w-0 items-center gap-2.5 rounded-xl p-1.5 text-start transition-colors hover:bg-sidebar-accent ${
              sidebarCollapsed ? 'flex-1 lg:flex-none lg:justify-center' : 'flex-1'
            }`}
          >
            <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-secondary text-xs font-bold text-secondary-foreground dark:bg-primary dark:text-primary-foreground">
              {activeUser.name.slice(0, 1)}
            </span>
            <div className={`min-w-0 flex-1 ${sidebarCollapsed ? 'lg:hidden' : ''}`}>
              <div className="truncate text-xs font-bold text-sidebar-foreground">
                {activeUser.name}
              </div>
              <div className="text-[11px] text-muted-foreground">
                {activeUser.role} · {isAr ? 'تبديل' : 'Switch'}
              </div>
            </div>
          </button>
          <button
            type="button"
            onClick={() => setDarkMode((d) => !d)}
            aria-label={isAr ? 'تبديل الوضع الليلي والنهاري' : 'Toggle dark mode'}
            title={
              darkMode
                ? isAr
                  ? 'الوضع النهاري'
                  : 'Light Mode'
                : isAr
                  ? 'الوضع الليلي'
                  : 'Dark Mode'
            }
            className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-border bg-card text-muted-foreground transition-colors hover:border-primary/60 hover:bg-accent hover:text-accent-foreground"
          >
            {darkMode ? (
              <Sun className="h-4 w-4 stroke-[2.1]" aria-hidden="true" />
            ) : (
              <Moon className="h-4 w-4 stroke-[2.1]" aria-hidden="true" />
            )}
          </button>
        </div>
      </aside>

      <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
        <header className="relative z-30 flex h-15 shrink-0 items-center justify-between gap-3 border-b border-border bg-card px-3.5 lg:px-5">
          <div className="flex min-w-0 items-center gap-2">
            <button
              type="button"
              onClick={() => setMobileMenuOpen(true)}
              aria-label={isAr ? 'فتح القائمة' : 'Open menu'}
              className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-border bg-card text-muted-foreground transition-colors hover:bg-muted hover:text-foreground lg:hidden"
            >
              <Menu className="h-4 w-4 stroke-[2.1]" aria-hidden="true" />
            </button>

            <button
              type="button"
              onClick={() => setAppLauncherOpen(true)}
              aria-label={isAr ? 'تطبيقات النظام' : 'App Switcher'}
              title={isAr ? 'تبديل التطبيقات (⌘J)' : 'App Launcher (⌘J)'}
              className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-border bg-muted text-foreground transition-colors hover:border-primary/60 hover:bg-accent hover:text-accent-foreground active:scale-95"
            >
              <AppGridGlyph className="h-4 w-4" />
            </button>

            <button
              type="button"
              onClick={() => setSidebarCollapsed((v) => !v)}
              aria-label={isAr ? 'طي أو توسيع القائمة' : 'Toggle Sidebar'}
              title={
                sidebarCollapsed
                  ? isAr
                    ? 'توسيع القائمة الجانبية'
                    : 'Expand sidebar'
                  : isAr
                    ? 'طي القائمة الجانبية'
                    : 'Collapse sidebar'
              }
              className="hidden h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-border bg-card text-muted-foreground transition-colors hover:bg-muted hover:text-foreground lg:flex"
            >
              {sidebarCollapsed ? (
                <PanelRightOpen className="h-4 w-4 stroke-[2.1]" aria-hidden="true" />
              ) : (
                <PanelRightClose className="h-4 w-4 stroke-[2.1]" aria-hidden="true" />
              )}
            </button>

            <div className="flex min-w-0 items-center gap-1.5 text-sm">
              <div className="relative hidden sm:block">
                <button
                  type="button"
                  aria-label={isAr ? 'الفرع النشط' : 'Active Branch'}
                  aria-expanded={branchMenuOpen}
                  onClick={() => setBranchMenuOpen((v) => !v)}
                  className="inline-flex h-9 max-w-[220px] items-center gap-1.5 rounded-xl px-2.5 text-xs font-semibold text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                >
                  <Building2
                    className="h-3.5 w-3.5 shrink-0 text-accent-foreground stroke-[2.2]"
                    aria-hidden="true"
                  />
                  <span className="truncate">
                    {activeBranch ? (isAr ? activeBranch.nameAr : activeBranch.nameEn) : state.config.branchName}
                  </span>
                  <ChevronDown
                    className="h-3.5 w-3.5 shrink-0 text-muted-foreground"
                    aria-hidden="true"
                  />
                </button>

                {branchMenuOpen && (
                  <>
                    <div
                      className="fixed inset-0 z-40"
                      onClick={() => setBranchMenuOpen(false)}
                    />
                    <div className="animate-modal-enter shadow-surface absolute start-0 top-full z-50 mt-1.5 w-64 overflow-hidden rounded-[var(--radius)] border border-border bg-popover p-1.5 text-popover-foreground">
                      <div className="px-2.5 py-1.5 text-[11px] font-semibold text-muted-foreground">
                        {isAr ? 'اختر الفرع النشط' : 'Switch Active Branch'}
                      </div>
                      {state.branches.map((b) => {
                        const selected = b.id === activeBranch?.id;
                        return (
                          <button
                            key={b.id}
                            type="button"
                            onClick={() => {
                              setBranchMenuOpen(false);
                              if (!selected) handleSwitchBranch(b.id);
                            }}
                            className={`flex w-full items-center justify-between gap-2 rounded-xl px-2.5 py-2 text-start text-xs transition-colors ${
                              selected
                                ? 'bg-accent font-bold text-accent-foreground'
                                : 'font-medium text-foreground hover:bg-muted'
                            }`}
                          >
                            <div className="min-w-0">
                              <div className="truncate">{isAr ? b.nameAr : b.nameEn}</div>
                              <div className="text-[11px] font-normal text-muted-foreground">
                                {b.city} · {b.code}
                              </div>
                            </div>
                            {selected && (
                              <Check
                                className="h-3.5 w-3.5 shrink-0 text-accent-foreground stroke-[2.5]"
                                aria-hidden="true"
                              />
                            )}
                          </button>
                        );
                      })}
                    </div>
                  </>
                )}
              </div>

              <span className="hidden text-border sm:inline" aria-hidden="true">/</span>
              <span className="truncate font-bold text-foreground">
                {isAr ? currentNav.labelAr : currentNav.labelEn}
              </span>
            </div>
          </div>

          <button
            type="button"
            onClick={() => setCommandOpen(true)}
            className="hidden h-9.5 w-72 items-center justify-between rounded-xl border border-input bg-muted/70 px-3 text-xs text-muted-foreground transition-colors hover:border-primary/70 hover:bg-card md:flex lg:w-84"
          >
            <span className="flex items-center gap-2 truncate">
              <Search
                className="h-3.5 w-3.5 shrink-0 text-muted-foreground stroke-[2.2]"
                aria-hidden="true"
              />
              <span className="truncate">
                {isAr ? 'بحث سريع عن منتج، فاتورة، أو شاشة...' : 'Quick jump to anything...'}
              </span>
            </span>
            <kbd className="font-mono-num shrink-0 rounded-md border border-border bg-card px-1.5 py-0.5 text-[10.5px] font-semibold text-muted-foreground">
              ⌘K
            </kbd>
          </button>

          <div className="flex shrink-0 items-center gap-2">
            <button
              type="button"
              onClick={() => setCommandOpen(true)}
              aria-label={isAr ? 'بحث سريع' : 'Quick Search'}
              className="flex h-9 w-9 items-center justify-center rounded-xl border border-border bg-card text-muted-foreground hover:bg-muted md:hidden"
            >
              <Search className="h-4 w-4" aria-hidden="true" />
            </button>

            {activeTab !== 'pos' ? (
              <button
                type="button"
                onClick={() => setActiveTab('pos')}
                className="inline-flex h-9.5 items-center gap-1.5 whitespace-nowrap rounded-xl bg-primary px-4 text-xs font-bold text-primary-foreground shadow-[0_2px_10px_rgba(175,243,62,0.3)] transition-colors hover:bg-[#9ee22d] active:scale-[0.98]"
              >
                <ShoppingCart className="h-3.5 w-3.5 shrink-0 stroke-[2.3]" aria-hidden="true" />
                <span>{isAr ? 'نقطة البيع' : 'Open POS'}</span>
              </button>
            ) : (
              <button
                type="button"
                onClick={() => {
                  setFinanceSubTab('shifts');
                  setActiveTab('finance');
                }}
                className="inline-flex h-9.5 items-center gap-1.5 whitespace-nowrap rounded-xl border border-border bg-card px-3.5 text-xs font-bold text-foreground transition-colors hover:border-primary/60 hover:bg-accent hover:text-accent-foreground"
              >
                {isAr ? 'الوردية وتقرير Z' : 'Shift & Z-Report'}
              </button>
            )}
          </div>
        </header>

        <main className="min-h-0 flex-1 overflow-hidden">
          <div key={activeTab} className="animate-view-enter h-full min-h-0 w-full">
          {activeTab === 'pos' ? (
            <PosWorkspace
              state={state}
              activeUser={activeUser}
              lang={lang}
              cart={cart}
              setCart={setCart}
              onStateRefresh={handleStateRefresh}
              onNotify={notify}
            />
          ) : (
            <ViewErrorBoundary
              viewKey={activeTab}
              isAr={isAr}
              onReloadView={() => setViewReloadKey((k) => k + 1)}
              onReturnToPos={() => setActiveTab('pos')}
            >
              <Suspense
                fallback={
                  <div
                    role="status"
                    aria-live="polite"
                    className="flex h-full min-h-[240px] flex-col items-center justify-center gap-3 p-6 text-center"
                  >
                    <div className="h-8 w-8 animate-spin rounded-full border-2 border-border border-t-primary" />
                    <p className="text-xs font-semibold text-muted-foreground">
                      {isAr ? 'جاري تحميل الشاشة...' : 'Loading view...'}
                    </p>
                  </div>
                }
              >
                {activeTab === 'dashboard' && (
                  <lazyViews.DashboardView
                    state={state}
                    summary={summary}
                    trialBalance={trialBalance}
                    lang={lang}
                    onNavigate={setActiveTab}
                    onDrainTax={handleDrainTax}
                  />
                )}
                {activeTab === 'sales' && (
                  <lazyViews.SalesCrmView
                    state={state}
                    activeUser={activeUser}
                    lang={lang}
                    onViewInvoice={(inv) => setPreviewInvoice(inv)}
                    onStateRefresh={handleStateRefresh}
                    onNotify={notify}
                  />
                )}
                {activeTab === 'inventory' && (
                  <lazyViews.InventoryView
                    state={state}
                    activeUserId={activeUser.id}
                    lang={lang}
                    onStateRefresh={handleStateRefresh}
                    onNotify={notify}
                  />
                )}
                {activeTab === 'finance' && (
                  <lazyViews.FinanceView
                    state={state}
                    activeUser={activeUser}
                    summary={summary}
                    trialBalance={trialBalance}
                    lang={lang}
                    initialSubTab={financeSubTab}
                    onStateRefresh={handleStateRefresh}
                    onNotify={notify}
                  />
                )}
                {activeTab === 'live' && (
                  <lazyViews.LiveScreensView
                    state={state}
                    lang={lang}
                    initialScreen={liveInitial}
                    onStateRefresh={handleStateRefresh}
                    onNotify={notify}
                  />
                )}
                {activeTab === 'team' && (
                  <lazyViews.TeamBranchesView
                    state={state}
                    activeUser={activeUser}
                    lang={lang}
                    onStateRefresh={handleStateRefresh}
                    onNotify={notify}
                  />
                )}
                {activeTab === 'settings' && (
                  <lazyViews.SettingsView
                    state={state}
                    activeUser={activeUser}
                    lang={lang}
                    darkMode={darkMode}
                    onToggleLang={() => setLang((l) => (l === 'ar' ? 'en' : 'ar'))}
                    onToggleDark={() => setDarkMode((d) => !d)}
                    onOpenOnboarding={() => setOnboardingOpen(true)}
                    onStateRefresh={handleStateRefresh}
                    onNotify={notify}
                  />
                )}
              </Suspense>
            </ViewErrorBoundary>
          )}
          </div>
        </main>
      </div>

      <RazdAppLauncher
        open={appLauncherOpen}
        activeTab={activeTab}
        lang={lang}
        activeKdsCount={activeKdsCount}
        onSelect={setActiveTab}
        onClose={() => setAppLauncherOpen(false)}
      />

      <CommandPalette
        open={commandOpen}
        state={state}
        lang={lang}
        onClose={() => setCommandOpen(false)}
        onNavigate={setActiveTab}
        onQuickAddProduct={(productId) => {
          const prod = state.products.find((p) => p.id === productId);
          if (!prod || prod.stockQty <= 0) return;
          setCart((prev) => {
            const ex = prev.find((i) => i.productId === productId);
            if (ex) {
              return prev.map((i) =>
                i.productId === productId ? { ...i, qty: Math.min(prod.stockQty, i.qty + 1) } : i
              );
            }
            return [...prev, { productId, qty: 1, lineDiscountMinor: 0 }];
          });
          setActiveTab('pos');
          notify(isAr ? `تمت إضافة ${prod.nameAr} للسلة` : `Added ${prod.nameEn} to cart`, 'ok');
        }}
        onViewInvoice={(invId) => {
          const inv = state.invoices.find((i) => i.id === invId);
          if (inv) setPreviewInvoice(inv);
        }}
      />

      <ReceiptModal
        invoice={previewInvoice}
        config={state.config}
        lang={lang}
        alreadyReturned={previewInvoice ? returnedIds.has(previewInvoice.id) : false}
        onClose={() => setPreviewInvoice(null)}
        onRequestReturn={async (inv) => {
          try {
            const res = await apiPost<{ creditNote: Invoice; state: ErpState }>(
              `/api/invoices/${inv.id}/credit-note`,
              {
                reason: isAr ? 'مرتجع فوري من معاينة الفاتورة' : 'Instant return from receipt preview',
                refundMethod: inv.payments[0]?.method ?? 'CASH',
                userId: activeUser.id,
              }
            );
            handleStateRefresh(res.state, res.creditNote);
            notify(
              isAr
                ? `تم إصدار إشعار دائن ${res.creditNote.invoiceNumber}`
                : `Credit note ${res.creditNote.invoiceNumber} issued`,
              'ok'
            );
          } catch (err) {
            notify(err instanceof Error ? err.message : isAr ? 'تعذر إصدار الإشعار الدائن. أعد المحاولة.' : 'Unable to issue credit note. Please retry.', 'error');
          }
        }}
      />

      {pinModalOpen && (
        <div
          className="animate-backdrop-enter fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4"
          onClick={closePinModal}
          role="dialog"
          aria-modal="true"
          aria-label={isAr ? 'تبديل الموظف النشط' : 'Switch Active Operator'}
        >
          <div
            className="animate-modal-enter shadow-surface w-full max-w-sm rounded-[var(--radius)] border border-border bg-card p-5 text-card-foreground"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b border-border pb-3">
              <h3 className="text-base font-bold text-foreground">
                {isAr ? 'تبديل الموظف النشط' : 'Switch Active Operator'}
              </h3>
              <button
                type="button"
                onClick={closePinModal}
                aria-label={isAr ? 'إغلاق' : 'Close'}
                className="rounded-xl p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
              >
                <X className="h-4 w-4" aria-hidden="true" />
              </button>
            </div>

            {!switchTarget ? (
              <div className="mt-4 space-y-2">
                {state.users.filter((u) => u.active).map((u) => {
                  const selected = u.id === activeUser.id;
                  return (
                    <button
                      key={u.id}
                      type="button"
                      onClick={() => {
                        if (selected) {
                          closePinModal();
                          return;
                        }
                        setSwitchTarget(u);
                        setSwitchPin('');
                        setPinError(null);
                      }}
                      className={`flex w-full items-center justify-between rounded-xl border p-3 text-start transition-colors ${
                        selected
                          ? 'border-primary bg-accent ring-1 ring-primary/40'
                          : 'border-border hover:bg-muted'
                      }`}
                    >
                      <div>
                        <div className="text-sm font-bold text-foreground">{u.name}</div>
                        <div className="text-xs text-muted-foreground">{u.role}</div>
                      </div>
                      {selected && (
                        <UserCheck className="h-4 w-4 text-accent-foreground stroke-[2.3]" aria-hidden="true" />
                      )}
                    </button>
                  );
                })}
                <div className="border-t border-border pt-2.5">
                  <button
                    type="button"
                    onClick={handleLockScreen}
                    className="w-full rounded-xl border border-border bg-muted/60 px-3 py-2 text-xs font-semibold text-foreground transition-colors hover:bg-muted"
                  >
                    {isAr ? 'قفل الشاشة (تسجيل الخروج)' : 'Lock Register Screen'}
                  </button>
                </div>
              </div>
            ) : (
              <form onSubmit={handleVerifyPin} className="mt-4 space-y-3.5">
                <div className="rounded-xl border border-border bg-muted/50 px-3 py-2.5">
                  <div className="text-xs text-muted-foreground">
                    {isAr ? 'التحقق من هوية الموظف' : 'Verify operator PIN'}
                  </div>
                  <div className="mt-0.5 text-sm font-bold text-foreground">
                    {switchTarget.name} · <span className="font-medium text-muted-foreground">{switchTarget.role}</span>
                  </div>
                </div>

                <div>
                  <label htmlFor="operator-pin-input" className="mb-1.5 block text-xs font-semibold text-foreground">
                    {isAr ? 'رمز الدخول (PIN)' : 'Operator PIN'}
                  </label>
                  <input
                    id="operator-pin-input"
                    type="password"
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    maxLength={8}
                    autoFocus
                    disabled={pinSubmitting}
                    value={switchPin}
                    onChange={(e) => {
                      setSwitchPin(e.target.value);
                      if (pinError) setPinError(null);
                    }}
                    placeholder="••••"
                    className="font-mono-num w-full rounded-xl border border-input bg-background px-3 py-2.5 text-center text-base tracking-[0.35em] text-foreground focus:border-primary focus:outline-none disabled:opacity-60"
                  />
                </div>

                {pinError && (
                  <p
                    role="alert"
                    className="rounded-xl border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs font-semibold text-destructive"
                  >
                    {pinError}
                  </p>
                )}

                <div className="flex items-center justify-end gap-2 pt-1">
                  <button
                    type="button"
                    disabled={pinSubmitting}
                    onClick={() => {
                      setSwitchTarget(null);
                      setSwitchPin('');
                      setPinError(null);
                    }}
                    className="rounded-xl border border-border bg-card px-3.5 py-2 text-xs font-semibold text-foreground hover:bg-muted disabled:opacity-50"
                  >
                    {isAr ? 'رجوع' : 'Back'}
                  </button>
                  <button
                    type="submit"
                    disabled={pinSubmitting || !switchPin.trim()}
                    className="rounded-xl bg-primary px-4 py-2 text-xs font-bold text-primary-foreground transition-colors hover:bg-[#9ee22d] disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    {pinSubmitting
                      ? isAr
                        ? 'جاري التحقق...'
                        : 'Verifying...'
                      : isAr
                        ? 'تأكيد التبديل'
                        : 'Confirm Switch'}
                  </button>
                </div>
              </form>
            )}
          </div>
        </div>
      )}

      {toast && (
        <div
          role="status"
          aria-live="polite"
          className="pointer-events-none fixed inset-x-0 bottom-5 z-50 flex justify-center px-4"
        >
          <div
            key={toast.msg}
            className={`animate-toast-enter pointer-events-auto inline-flex items-center gap-2 rounded-2xl border px-4 py-2.5 text-xs font-bold shadow-2xl ${
              toast.tone === 'error'
                ? 'border-destructive/30 bg-destructive text-destructive-foreground'
                : 'border-primary/40 bg-[#0f172a] text-white dark:bg-card'
            }`}
          >
            {toast.tone === 'error' ? (
              <AlertCircle className="h-4 w-4 shrink-0 text-white" aria-hidden="true" />
            ) : (
              <CheckCircle2 className="h-4 w-4 shrink-0 text-primary" aria-hidden="true" />
            )}
            <span>{toast.msg}</span>
          </div>
        </div>
      )}

      <OnboardingModal
        open={onboardingOpen}
        state={state}
        lang={lang}
        onClose={() => {
          writeStorage('razd.onboarded', '1');
          setOnboardingOpen(false);
        }}
        onComplete={(nextState) => {
          writeStorage('razd.onboarded', '1');
          handleStateRefresh(nextState);
        }}
        onNotify={notify}
      />
    </div>
  );
}
