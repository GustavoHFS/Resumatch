import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { IconClose } from './Icons';

export type ToastTone = 'neutral' | 'success' | 'warning' | 'danger';

export interface ToastOptions {
  message: string;
  tone?: ToastTone;
  actionLabel?: string;
  onAction?: () => void;
  durationMs?: number;
}

interface ToastItem extends ToastOptions {
  id: number;
  tone: ToastTone;
}

interface ToastContextValue {
  showToast: (options: ToastOptions) => void;
  dismissToast: (id?: number) => void;
}

const ToastContext = createContext<ToastContextValue | null>(null);

export const ToastProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [toast, setToast] = useState<ToastItem | null>(null);
  const timerRef = useRef<number | null>(null);
  const idRef = useRef(0);

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const dismissToast = useCallback(
    (id?: number) => {
      clearTimer();
      setToast((prev) => {
        if (!prev) return null;
        if (id !== undefined && prev.id !== id) return prev;
        return null;
      });
    },
    [clearTimer]
  );

  const showToast = useCallback(
    (options: ToastOptions) => {
      clearTimer();
      idRef.current += 1;
      const id = idRef.current;
      const hasAction = Boolean(options.actionLabel && options.onAction);
      const duration = options.durationMs ?? (hasAction ? 6000 : 4000);

      setToast({
        ...options,
        id,
        tone: options.tone ?? 'neutral',
      });

      timerRef.current = window.setTimeout(() => {
        setToast((prev) => (prev && prev.id === id ? null : prev));
        timerRef.current = null;
      }, duration);
    },
    [clearTimer]
  );

  useEffect(() => clearTimer, [clearTimer]);

  const handleAction = () => {
    if (!toast?.onAction) return;
    const action = toast.onAction;
    dismissToast(toast.id);
    action();
  };

  return (
    <ToastContext.Provider value={{ showToast, dismissToast }}>
      {children}
      {toast && (
        <div
          className="toastViewport"
          role="status"
          aria-live="polite"
          data-tone={toast.tone}
        >
          <div className="toast">
            <span className="toastMessage">{toast.message}</span>
            <div className="toastControls">
              {toast.actionLabel && toast.onAction && (
                <button
                  type="button"
                  className="toastAction"
                  onClick={handleAction}
                >
                  {toast.actionLabel}
                </button>
              )}
              <button
                type="button"
                className="btn-icon"
                aria-label="Fechar notificação"
                title="Fechar notificação"
                onClick={() => dismissToast(toast.id)}
              >
                <IconClose size={14} />
              </button>
            </div>
          </div>
        </div>
      )}
    </ToastContext.Provider>
  );
};

export const useToast = (): ToastContextValue => {
  const ctx = useContext(ToastContext);
  if (!ctx) {
    throw new Error('useToast must be used within ToastProvider');
  }
  return ctx;
};
