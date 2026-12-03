'use client';

import {
  createContext,
  useContext,
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { CircleAlert, CircleCheck, X } from 'lucide-react';
import { getActiveModalRoot, subscribeModalRoots } from './modal-frame';

const getServerModalRoot = () => null;

type ToastTone = 'success' | 'error';
interface ToastNotification {
  id: number;
  message: string;
  tone: ToastTone;
}

type ToastApi = {
  notification: ToastNotification | null;
  showToast: (message: string, tone?: ToastTone) => void;
  dismissToast: () => void;
};
const ToastContext = createContext<ToastApi | null>(null);
export function ToastProvider({ children }: { children: ReactNode }) {
  const modalRoot = useSyncExternalStore(
    subscribeModalRoots,
    getActiveModalRoot,
    getServerModalRoot,
  );
  const [items, setItems] = useState<ToastNotification[]>([]);
  const sequence = useRef(0);
  const showToast = useCallback(
    (message: string, tone: ToastTone = 'success') => {
      const id = ++sequence.current;
      setItems((previous) => [...previous, { id, message, tone }].slice(-3));
    },
    [],
  );
  const dismissToast = useCallback(() => setItems([]), []);
  return (
    <ToastContext.Provider
      value={{ notification: null, showToast, dismissToast }}
    >
      {children}
      {items.length > 0 &&
        typeof document !== 'undefined' &&
        createPortal(
          <ToastViewport modalRoot={modalRoot}>
            {items.map((item) => (
              <ToastContent
                key={item.id}
                notification={item}
                onDismiss={() =>
                  setItems((previous) =>
                    previous.filter((row) => row.id !== item.id),
                  )
                }
              />
            ))}
          </ToastViewport>,
          modalRoot ?? document.body,
        )}
    </ToastContext.Provider>
  );
}
export function useToast(): ToastApi {
  const context = useContext(ToastContext);
  if (!context) throw new Error('ToastProvider is required');
  return context;
}

export function Toast({
  notification,
  onDismiss,
}: {
  notification: ToastNotification | null;
  onDismiss: () => void;
}) {
  const modalRoot = useSyncExternalStore(
    subscribeModalRoots,
    getActiveModalRoot,
    getServerModalRoot,
  );
  if (!notification || typeof document === 'undefined') return null;
  return createPortal(
    <ToastViewport modalRoot={modalRoot}>
      <ToastContent
        key={notification.id}
        notification={notification}
        onDismiss={onDismiss}
      />
    </ToastViewport>,
    modalRoot ?? document.body,
  );
}

function ToastViewport({
  children,
  modalRoot,
}: {
  children: ReactNode;
  modalRoot: HTMLDialogElement | null;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const element = ref.current;
    if (!element?.isConnected || typeof element.showPopover !== 'function')
      return;
    // Its own top-layer box prevents a fixed toast from being clipped or
    // composited over the content of the native dialog that owns it.
    if (element.matches(':popover-open')) element.hidePopover();
    element.showPopover();
    return () => {
      if (element.isConnected && element.matches(':popover-open'))
        element.hidePopover();
    };
  }, [modalRoot]);
  return (
    <div
      ref={ref}
      popover="manual"
      aria-label="Thông báo thao tác"
      className="pointer-events-none fixed inset-auto right-4 bottom-[calc(5.5rem+env(safe-area-inset-bottom))] z-[150] m-0 w-[min(320px,calc(100vw-2rem))] max-w-none overflow-visible border-0 bg-transparent p-0 text-inherit sm:right-6 lg:bottom-[max(1.5rem,env(safe-area-inset-bottom))]"
    >
      <div className="flex flex-col gap-2">{children}</div>
    </div>
  );
}

function ToastContent({
  notification,
  onDismiss,
}: {
  notification: ToastNotification;
  onDismiss: () => void;
}) {
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);

  const remaining = useRef(notification.tone === 'error' ? 5000 : 3000);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let started: number | null = null;
    const pause = () => {
      clearTimeout(timer);
      if (started !== null)
        remaining.current = Math.max(
          0,
          remaining.current - (Date.now() - started),
        );
      started = null;
    };
    const schedule = () => {
      pause();
      if (!document.hidden && !hovered && !focused) {
        started = Date.now();
        timer = setTimeout(onDismiss, remaining.current);
      }
    };
    schedule();
    document.addEventListener('visibilitychange', schedule);
    return () => {
      pause();
      document.removeEventListener('visibilitychange', schedule);
    };
  }, [onDismiss, hovered, focused]);

  const Icon = notification.tone === 'error' ? CircleAlert : CircleCheck;

  return (
    <div className="pointer-events-auto">
      <div
        className="pointer-events-auto flex animate-[toast-enter_180ms_ease-out] items-start gap-3 rounded-xl border border-line-tint/10 bg-muted py-3 pl-4 pr-2 text-foreground shadow-xl"
        onMouseEnter={() => setHovered(true)}
        onMouseLeave={() => setHovered(false)}
        onFocusCapture={() => setFocused(true)}
        onBlurCapture={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget))
            setFocused(false);
        }}
      >
        <Icon
          aria-hidden="true"
          className={`mt-0.5 size-[18px] shrink-0 ${notification.tone === 'error' ? 'text-status-danger' : 'text-status-success'}`}
        />
        <p
          role={notification.tone === 'error' ? 'alert' : 'status'}
          aria-atomic="true"
          className="min-w-0 flex-1 break-words pt-px text-[13px] leading-5"
        >
          {notification.message}
        </p>
        <button
          type="button"
          onClick={onDismiss}
          aria-label="Đóng thông báo"
          className="-my-1 flex size-8 shrink-0 items-center justify-center rounded-lg text-subtle-foreground transition-colors hover:bg-foreground/5 hover:text-secondary-foreground"
        >
          <X aria-hidden="true" className="size-3.5" />
        </button>
      </div>
    </div>
  );
}
