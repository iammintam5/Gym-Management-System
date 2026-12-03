/* eslint-disable @typescript-eslint/no-require-imports */
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const contracts = require('@gym/contracts');
const { randomUUID } = require('node:crypto');

function load(file, imports, testWindow, testDocument) {
  const exports = {};
  const source = ts.transpileModule(
    fs.readFileSync(path.join(__dirname, '../..', file), 'utf8'),
    {
      compilerOptions: {
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.CommonJS,
        jsx: ts.JsxEmit.ReactJSX,
      },
    },
  ).outputText;
  vm.runInNewContext(source, {
    exports,
    module: { exports },
    require: imports,
    AbortController,
    URLSearchParams,
    Error,
    Date,
    Intl,
    crypto: { randomUUID },
    window: testWindow,
    document: testDocument ?? {
      addEventListener() {},
      removeEventListener() {},
    },
  });
  return exports;
}

function harness(file, apiClient, options = {}) {
  apiClient.get ??= apiClient;
  const router = { replace() {}, push() {} };
  const states = [],
    refs = [],
    effectDeps = [],
    timers = new Map(),
    callbacks = [],
    callbackDeps = [],
    cleanups = [];
  let stateCursor = 0,
    refCursor = 0,
    effectCursor = 0,
    timerId = 0,
    callbackCursor = 0;
  const effects = [];
  const react = {
    useId: () => 'test-id',
    useMemo: (factory) => factory(),
    useState(initial) {
      const index = stateCursor++;
      if (!(index in states))
        states[index] = typeof initial === 'function' ? initial() : initial;
      return [
        states[index],
        (value) => {
          states[index] =
            typeof value === 'function' ? value(states[index]) : value;
        },
      ];
    },
    useRef(initial) {
      const index = refCursor++;
      if (!(index in refs)) refs[index] = { current: initial };
      return refs[index];
    },
    useCallback(fn, deps) {
      const index = callbackCursor++;
      if (
        !callbackDeps[index] ||
        deps.some((value, key) => value !== callbackDeps[index][key])
      ) {
        callbacks[index] = fn;
        callbackDeps[index] = deps;
      }
      return callbacks[index];
    },
    useEffect(fn, deps) {
      const index = effectCursor++;
      if (
        !effectDeps[index] ||
        deps.some((value, key) => value !== effectDeps[index][key])
      ) {
        effectDeps[index] = deps;
        effects.push(() => {
          cleanups[index]?.();
          cleanups[index] = fn();
        });
      }
    },
  };
  const windowListeners = new Map();
  const documentListeners = new Map();
  const window = {
    location: { search: options.search ?? '' },
    history: { replaceState() {} },
    print() {},
    setTimeout(fn, delay = 0) {
      const id = ++timerId;
      timers.set(id, { fn, delay });
      return id;
    },
    setInterval(fn, delay) {
      const id = ++timerId;
      timers.set(id, { fn, delay, repeat: true });
      return id;
    },
    clearInterval(id) {
      timers.delete(id);
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    confirm: () => true,
    addEventListener(type, listener) {
      if (!windowListeners.has(type)) windowListeners.set(type, new Set());
      windowListeners.get(type).add(listener);
    },
    removeEventListener(type, listener) {
      windowListeners.get(type)?.delete(listener);
    },
  };
  if (options.history) window.history = options.history;
  if (options.location) window.location = options.location;
  const testDocument = {
    visibilityState: options.visibilityState ?? 'visible',
    addEventListener(type, listener) {
      if (!documentListeners.has(type)) documentListeners.set(type, new Set());
      documentListeners.get(type).add(listener);
    },
    removeEventListener(type, listener) {
      documentListeners.get(type)?.delete(listener);
    },
  };
  let currentAuth = options.auth ?? {
    user: { roles: options.roles ?? ['ADMIN'] },
  };
  const requestKeys = load(
    'src/lib/staff-request-key.ts',
    () => {
      throw Error('Unexpected import');
    },
    window,
  );
  const queryEntries = new Map();
  const matchKey = (key, prefix) =>
    prefix.every(
      (value, index) => JSON.stringify(value) === JSON.stringify(key[index]),
    );
  const queryClient = {
    invalidateQueries: async ({ queryKey }) => {
      await Promise.all(
        [...queryEntries.values()]
          .filter((e) => matchKey(e.key, queryKey))
          .map((e) => e.refresh()),
      );
    },
    cancelQueries: async () => {},
    setQueriesData: ({ queryKey }, updater) => {
      for (const e of queryEntries.values())
        if (matchKey(e.key, queryKey)) {
          e.value = { ...e.value, data: updater(e.value.data) };
          e.set(e.value);
        }
    },
  };
  function useQuery(config) {
    const key = JSON.stringify(config.queryKey);
    const [value, set] = react.useState({
      data: undefined,
      isPending: true,
      isError: false,
      error: null,
    });
    react.useEffect(() => {
      let active = true;
      const entry = {
        key: config.queryKey,
        set,
        value,
        refresh: async () => {
          try {
            const data = await config.queryFn({
              signal: new AbortController().signal,
            });
            if (active) {
              entry.value = {
                data,
                isPending: false,
                isError: false,
                error: null,
              };
              set(entry.value);
            }
            return { data };
          } catch (error) {
            if (active) {
              entry.value = {
                ...entry.value,
                isPending: false,
                isError: true,
                error,
              };
              set(entry.value);
            }
            return { error };
          }
        },
      };
      queryEntries.set(key, entry);
      if (config.enabled !== false) void entry.refresh();
      return () => {
        active = false;
        queryEntries.delete(key);
      };
    }, [key, config.enabled]);
    return { ...value, refetch: () => queryEntries.get(key)?.refresh() };
  }
  function useInfiniteQuery(config) {
    const query = useQuery({
      ...config,
      queryFn: async ({ signal }) => ({
        pages: [
          await config.queryFn({ signal, pageParam: config.initialPageParam }),
        ],
        pageParams: [config.initialPageParam],
      }),
    });
    return {
      ...query,
      isFetchingNextPage: false,
      hasNextPage: query.data
        ? config.getNextPageParam(query.data.pages.at(-1)) !== undefined
        : false,
      fetchNextPage: async () => {
        const entry = queryEntries.get(JSON.stringify(config.queryKey));
        const next = config.getNextPageParam(entry.value.data.pages.at(-1));
        if (next === undefined) return;
        const page = await config.queryFn({
          signal: new AbortController().signal,
          pageParam: next,
        });
        entry.value = {
          ...entry.value,
          data: {
            pages: [...entry.value.data.pages, page],
            pageParams: [...entry.value.data.pageParams, next],
          },
        };
        entry.set(entry.value);
      },
    };
  }
  const loadedModule = load(
    file,
    (name) => {
      if (name === '@/components/shared/member-combobox')
        return { MemberCombobox: 'MemberCombobox' };
      if (name === '@/components/shared/date-field')
        return { DateField: 'DateField' };
      if (name === '@tanstack/react-query')
        return {
          useQuery,
          useInfiniteQuery,
          useQueryClient: () => queryClient,
        };
      if (
        name === './member-ui' ||
        name === '@/features/member-portal/member-ui'
      )
        return {
          MemberHeading: 'MemberHeading',
          MemberEmpty: 'MemberEmpty',
          MemberMore: 'MemberMore',
          MemberRow: 'MemberRow',
          memberPanel: 'panel',
          memberButton: 'button',
          memberInput: 'input',
          useMemberFormGuard: () => () => {},
        };
      if (name === './member-shell')
        return {
          useMemberPortal: () => ({
            unread: 1,
            refreshNotifications: async () => {},
          }),
        };
      if (name === './member-dates')
        return load(
          'src/features/member-portal/member-dates.ts',
          () => {
            throw Error('unexpected date import');
          },
          window,
        );
      if (name === './member-history')
        return load(
          'src/features/member-portal/member-history.ts',
          (dependency) => {
            if (dependency === '@gym/contracts') return contracts;
            throw Error('Unexpected history import');
          },
          window,
        );
      if (name === './member-notification-target')
        return load(
          'src/features/member-portal/member-notification-target.ts',
          (dependency) => {
            if (dependency === '@gym/contracts') return contracts;
            throw Error('Unexpected notification mapper import');
          },
          window,
        );
      if (name === '@/components/shared/theme-select')
        return { ThemeSelect: 'ThemeSelect' };
      if (name === 'react') return react;
      if (name === '@/components/ui/dialog')
        return { ConfirmDialog: 'ConfirmDialog', Dialog: 'Dialog' };
      if (name === '@/components/ui/toast')
        return {
          Toast: 'Toast',
          useToast: () => ({
            notification: null,
            showToast: options.onToast ?? (() => {}),
            dismissToast: () => {},
          }),
        };
      if (name === '@/features/trainers/employee-form')
        return load(
          'src/features/trainers/employee-form.ts',
          (dependency) => {
            if (dependency === '@gym/contracts') return contracts;
            throw Error('Unexpected employee form import ' + dependency);
          },
          window,
        );
      if (name === 'next/navigation')
        return {
          useRouter: () => router,
          usePathname: () => options.pathname ?? '/dashboard',
          useSearchParams: () => new URLSearchParams(options.search ?? ''),
        };
      if (name === '@/lib/auth-tokens') return { clearTokens() {} };
      if (name === '@/components/shared/member-avatar')
        return { MemberAvatar: 'MemberAvatar' };
      if (name === 'next/image' || name === 'next/link')
        return { default: name === 'next/image' ? 'img' : 'a' };
      if (name === '@/features/members/member-onboarding-modal')
        return { MemberOnboardingModal: 'MemberOnboardingModal' };
      if (name === '@/features/payments/refund-payment-modal')
        return { RefundPaymentModal: 'RefundPaymentModal' };
      if (name === '@/features/members/member-quick-view')
        return { MemberQuickView: 'MemberQuickView' };
      if (name === '@/features/members/member-profile-drawer')
        return { MemberProfileDrawer: 'MemberProfileDrawer' };
      if (name === '@/features/members/face-conflicts')
        return { FaceConflicts: 'FaceConflicts' };
      if (name === '@/features/members/desk-phone-face-enrollment')
        return {
          DeskPhoneFaceEnrollmentPanel: 'DeskPhoneFaceEnrollmentPanel',
        };
      if (name === '@/components/ui/discard-changes-dialog')
        return { DiscardChangesDialog: 'DiscardChangesDialog' };
      if (name === '@/features/members/photo-validation-client')
        return { sharedMemberPhotoValidator: options.photoValidator ?? {} };
      if (name === '@/features/members/member-photo-flow')
        return (
          options.memberPhotoFlow ?? {
            resolvePhotoValidationStatus: () => 'empty',
            isSupportedPhotoDataUri: () => false,
            formatPhotoValidationFeedback: () => '',
            hasStaffMemberPhotoChanged: () => false,
          }
        );

      if (name === 'react/jsx-runtime')
        return {
          jsx: (type, props) => ({ type, props }),
          jsxs: (type, props) => ({ type, props }),
          Fragment: 'Fragment',
        };
      if (name === '@gym/contracts') return contracts;
      if (name === '@/stores/auth-store')
        return {
          useAuthStore: (selector) =>
            selector ? selector(currentAuth) : currentAuth,
        };
      if (name === '@/services/sign-out')
        return {
          signOut:
            options.signOut ??
            (async (clear) => {
              clear?.();
              currentAuth.logout();
              router.replace('/login');
            }),
        };
      if (name === '@/services/api-client')
        return { apiClient, ApiClientError: Error, ApiError: Error };
      if (name === '@/features/pt-bookings/staff-pt-booking')
        return { StaffPtBookingButton: 'StaffPtBookingButton' };
      if (name === '@/lib/staff-date') return { staffDate: () => '2099-01-01' };
      if (name === '@/lib/staff-request-key') return requestKeys;
      if (name === '@/lib/formatters')
        return {
          formatDateVi: (value) => String(value ?? ''),
          formatPhoneVi: (value) => value || '—',
          formatVnd: (value) => value + 'đ',
          formatDurationVi: (days) => days + ' ngày',
          formatDateTimeVi: (value) => String(value ?? ''),
          formatTimeVi: (value) => String(value ?? ''),
        };
      if (name === './desk-scan-station-control')
        return { DeskScanStationControl: 'DeskScanStationControl' };
      if (name === '@/components/ui/button') return { Button: 'button' };
      if (name === './manual-checkin-identity')
        return { ManualCheckinIdentity: 'ManualCheckinIdentity' };
      if (name === './manual-checkin')
        return { ManualCheckin: 'ManualCheckin' };
      if (name === './station')
        return { resolveStationId: (value) => value || 'front-desk' };
      if (name === '@/lib/utils')
        return {
          formatReceiptNumber: (id) => id,
          formatTimeVi: (value) => String(value),
          formatDateTimeVi: (value) => String(value),
          cn: (...values) => values.filter(Boolean).join(' '),
        };
      if (name === 'lucide-react')
        return new Proxy({}, { get: (_, key) => String(key) });
      if (name === '@/components/ui/modal-frame')
        return { ModalFrame: 'ModalFrame' };
      if (name === '@/components/shared/domain-status-badge')
        return {
          FreezeStatusBadge: 'FreezeStatusBadge',
          PaymentStatusBadge: 'PaymentStatusBadge',
        };
      if (name === '@/components/shared/loading-skeleton')
        return { LoadingSkeleton: 'LoadingSkeleton' };
      if (name === '@/components/shared/data-state')
        return {
          DataState: 'DataState',
          assertDataLoaded: (results) => {
            for (const result of results)
              if (result.status === 'rejected') throw result.reason;
          },
        };
      if (name === '@/components/ui/staff-form-modal')
        return { StaffFormModal: 'StaffFormModal' };
      if (name === '@/components/shared/table-pagination')
        return { TablePagination: 'TablePagination' };
      throw Error('Unexpected import ' + name);
    },
    window,
    testDocument,
  );
  return {
    setAuth(nextAuth) {
      currentAuth = nextAuth;
    },
    render(component, props) {
      stateCursor = refCursor = effectCursor = callbackCursor = 0;
      return loadedModule[component](props);
    },
    async flush(maxDelay = Infinity) {
      for (const effect of effects.splice(0)) effect();
      for (const [id, timer] of [...timers]) {
        if (timer.delay > maxDelay) continue;
        timers.delete(id);
        timer.fn();
        if (timer.repeat) timers.set(id, timer);
      }
      for (let index = 0; index < 10; index++)
        await new Promise((resolve) => setImmediate(resolve));
    },
    unmount() {
      for (let index = 0; index < cleanups.length; index++) {
        cleanups[index]?.();
        cleanups[index] = undefined;
      }
    },
    setVisibilityState(state) {
      testDocument.visibilityState = state;
      for (const listener of [
        ...(documentListeners.get('visibilitychange') ?? []),
      ]) {
        listener({ type: 'visibilitychange' });
      }
    },
    dispatchWindow(type, event = {}) {
      for (const listener of [...(windowListeners.get(type) ?? [])]) {
        listener({ type, ...event });
      }
    },
    get activeTimerCount() {
      return timers.size;
    },
  };
}

function nodes(tree) {
  if (!tree || typeof tree !== 'object') return [];
  if (Array.isArray(tree)) return tree.flatMap(nodes);
  return [tree, ...nodes(tree.props?.children), ...nodes(tree.props?.footer)];
}
function text(tree) {
  if (tree == null || typeof tree === 'boolean') return '';
  if (Array.isArray(tree)) return tree.map(text).join(' ');
  if (typeof tree !== 'object') return String(tree);
  return text(tree.props?.children);
}

module.exports = { harness, nodes, text };
