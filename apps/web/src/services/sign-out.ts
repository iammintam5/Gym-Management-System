'use client';
import { ACCESS_TOKEN_KEY, getToken, clearTokens } from '@/lib/auth-tokens';
import { useAuthStore } from '@/stores/auth-store';
import { beginClientLogout } from '@/services/api-client';

let pending: Promise<void> | null = null;

/** Local sign-out must finish even when the API or client router is unavailable. */
export function signOut(clearSessionData?: () => void): Promise<void> {
  if (pending) return pending;
  beginClientLogout();
  pending = (async () => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const deadline = new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          controller.abort();
          resolve();
        }, 1500);
      });
      const revoke = (async () => {
        const token = await getToken(ACCESS_TOKEN_KEY);
        if (!token || controller.signal.aborted) return;
        // Do not refresh a session being closed. Keepalive permits a best-effort
        // server revocation as the document leaves; no credentials go in the URL.
        await fetch('/api/gym/auth/logout', {
          method: 'POST',
          headers: { Authorization: 'Bearer ' + token },
          signal: controller.signal,
          keepalive: true,
          cache: 'no-store',
        });
      })();
      await Promise.race([revoke, deadline]);
    } catch {
      // An offline or expired server session must not trap the user locally.
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      clearTokens();
      try {
        clearSessionData?.();
      } finally {
        useAuthStore.getState().logout();
        // Auth identity changes remount QueryProvider and its dashboard subtree.
        // A document navigation cannot be lost to that remount or a stale RSC cache.
        window.location.replace('/login');
      }
    }
  })();
  return pending;
}
