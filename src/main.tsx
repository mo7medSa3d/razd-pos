import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import './index.css';

interface ErrorBoundaryState {
  hasError: boolean;
  message: string;
}

class AppErrorBoundary extends React.Component<{ children: React.ReactNode }, ErrorBoundaryState> {
  state: ErrorBoundaryState = { hasError: false, message: '' };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return {
      hasError: true,
      message: error?.message?.trim() || '',
    };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo) {
    console.error('[RAZD] Uncaught render error:', error, info.componentStack);
  }

  handleReset = () => {
    this.setState({ hasError: false, message: '' });
  };

  render() {
    if (!this.state.hasError) return this.props.children;
    const isAr = typeof document !== 'undefined' && document.documentElement.lang !== 'en';
    return (
      <div
        role="alert"
        className="flex min-h-screen items-center justify-center bg-background p-6 text-foreground"
      >
        <div className="shadow-surface w-full max-w-md rounded-[var(--radius)] border border-border bg-card p-6 text-center">
          <h1 className="text-base font-bold text-destructive">
            {isAr ? 'تعذر عرض الواجهة' : 'Something went wrong'}
          </h1>
          <p className="mt-2 break-words text-xs text-muted-foreground">
            {this.state.message ||
              (isAr
                ? 'حدث خطأ غير متوقع. أعد المحاولة أو حدّث الصفحة.'
                : 'An unexpected error occurred. Try again or reload the page.')}
          </p>
          <div className="mt-5 flex items-center justify-center gap-2">
            <button
              type="button"
              onClick={this.handleReset}
              className="rounded-xl bg-primary px-4 py-2 text-xs font-bold text-primary-foreground hover:bg-[#9ee22d]"
            >
              {isAr ? 'إعادة المحاولة' : 'Try Again'}
            </button>
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="rounded-xl border border-border bg-card px-4 py-2 text-xs font-semibold text-foreground hover:bg-muted"
            >
              {isAr ? 'تحديث الصفحة' : 'Reload Page'}
            </button>
          </div>
        </div>
      </div>
    );
  }
}

const rootEl = document.getElementById('root');
if (!rootEl) {
  throw new Error('Failed to mount RAZD POS: #root element not found in document.');
}

ReactDOM.createRoot(rootEl).render(
  <React.StrictMode>
    <AppErrorBoundary>
      <App />
    </AppErrorBoundary>
  </React.StrictMode>
);

if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch((err) => {
      console.warn('[RAZD] ServiceWorker registration skipped:', err);
    });
  });
}
