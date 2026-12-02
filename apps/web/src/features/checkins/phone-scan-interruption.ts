// A tab-scoped recovery latch; never persist images, member identity, tokens, or embeddings.
export const PHONE_SCAN_UNRESOLVED_KEY = 'aura_phone_scan_unresolved_v2';

type RecoveryStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

export function hasUnresolvedPhoneScan(storage?: RecoveryStorage): boolean {
  try {
    return (
      (storage ?? window.sessionStorage).getItem(PHONE_SCAN_UNRESOLVED_KEY) !==
      null
    );
  } catch {
    return true;
  }
}

export function markPhoneScanUnresolved(
  requestId: string,
  storage?: RecoveryStorage,
): void {
  const selected = storage ?? window.sessionStorage;
  selected.setItem(PHONE_SCAN_UNRESOLVED_KEY, requestId);
  if (selected.getItem(PHONE_SCAN_UNRESOLVED_KEY) !== requestId) {
    throw new Error(
      'Không thể giữ trạng thái lượt quét. Vui lòng kiểm tra tại quầy.',
    );
  }
}

export function clearPhoneScanRecovery(
  storage?: RecoveryStorage,
  expectedRequestId?: string,
): boolean {
  try {
    const selected = storage ?? window.sessionStorage;
    // An old request resolving after a pause must never erase a newer request's latch.
    if (
      expectedRequestId &&
      selected.getItem(PHONE_SCAN_UNRESOLVED_KEY) !== expectedRequestId
    )
      return false;
    selected.removeItem(PHONE_SCAN_UNRESOLVED_KEY);
    return !hasUnresolvedPhoneScan(selected);
  } catch {
    return false;
  }
}
