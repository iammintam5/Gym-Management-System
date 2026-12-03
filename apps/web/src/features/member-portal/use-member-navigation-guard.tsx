'use client';
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type MouseEvent,
} from 'react';
import { useRouter } from 'next/navigation';
import { DiscardChangesDialog } from '@/components/ui/discard-changes-dialog';
export function useMemberNavigationGuard() {
  const router = useRouter();
  const dirty = useRef(false);
  const currentEntry = useRef<{ state: unknown; href: string } | null>(null);
  const [pending, setPending] = useState<{ action: () => void } | null>(null);
  const registerDirty = useCallback((value: boolean) => {
    dirty.current = value;
    if (value)
      currentEntry.current = {
        state: window.history.state,
        href: window.location.href,
      };
  }, []);
  const requestNavigation = useCallback((action: () => void) => {
    if (dirty.current) setPending({ action });
    else action();
  }, []);
  useEffect(() => {
    const guard = (event: PopStateEvent) => {
      const entry = currentEntry.current;
      if (!dirty.current || !entry) return;
      // popstate cannot be cancelled. Restore the current form synchronously
      // before Next handles the target, then let the user choose to leave.
      // Keep Next's own tree/state intact rather than maintaining parallel
      // history counters that it can overwrite during later route commits.
      event.stopImmediatePropagation();
      window.history.pushState(entry.state, '', entry.href);
      setPending({ action: () => window.history.back() });
    };
    window.addEventListener('popstate', guard, true);
    return () => window.removeEventListener('popstate', guard, true);
  }, []);
  const captureClick = (event: MouseEvent<HTMLDivElement>) => {
    if (
      !dirty.current ||
      event.defaultPrevented ||
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey
    )
      return;
    const anchor = (event.target as Element).closest('a[href]');
    if (
      !(anchor instanceof HTMLAnchorElement) ||
      anchor.target === '_blank' ||
      anchor.hasAttribute('download')
    )
      return;
    const target = new URL(anchor.href);
    if (target.origin !== window.location.origin) return;
    if (target.href === window.location.href) return;
    event.preventDefault();
    event.stopPropagation();
    requestNavigation(() =>
      router.push(target.pathname + target.search + target.hash),
    );
  };
  const dialog = pending ? (
    <DiscardChangesDialog
      onKeepEditing={() => setPending(null)}
      onDiscard={() => {
        const action = pending.action;
        dirty.current = false;
        setPending(null);
        action();
      }}
    />
  ) : null;
  return { registerDirty, requestNavigation, captureClick, dialog };
}
