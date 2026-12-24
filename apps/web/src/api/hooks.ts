import type {
  AccountCookieImportInput,
  AiAskRequest,
  AiConfigResponse,
  AiConfigUpdate,
  AiOrganizeRequest,
  AiReport,
  AiStatusOverview,
  AiTestRequest,
  AiTestResponse,
  BatchInitAccountsInput,
  BatchInitAccountsResponse,
  BatchQueueStatus,
  BatchRunRequest,
  BrowserWindowCloseAllResponse,
  BrowserWindowCloseResponse,
  BrowserWindowFocusResponse,
  BrowserWindowsResponse,
  CdpTestResponse,
  CleanViewerOpenRequest,
  CleanViewerOpenResponse,
  CleanViewerResetRequest,
  ExchangeRate,
  GateEventRow,
  ImportPresetsRequest,
  ImportPresetsResponse,
  InteractiveActionInput,
  InteractiveFrame,
  InteractiveSession,
  McpWorkbenchStatus,
  Me,
  Overview,
  Platform,
  PlatformAccount,
  PlatformAccountCreateInput,
  PlatformAccountUpdateInput,
  ProductAiBundle,
  ProductCluster,
  ProductDetail,
  ProductListQuery,
  ProductListResponse,
  ProductNoteUpdate,
  ProxyCreateInput,
  ProxyResetCooldownsInput,
  ProxyResetCooldownsResponse,
  ProxyRow,
  ProxySubscription,
  ProxySubscriptionCreateInput,
  ProxySubscriptionSyncResponse,
  ProxySubscriptionUpdateInput,
  ProxyTestResponse,
  ProxyUpdateInput,
  ResumePausedRequest,
  RunStatus,
  RunSummary,
  ScraperConfigUpdate,
  ScraperEngine,
  ScraperPublicConfig,
  ScraperTestRequest,
  ScraperTestResponse,
  Settings,
  ShopListResponse,
  Track,
  TrackInput,
  TrackUpdate,
  UserCreateInput,
  UserRow,
  UserUpdateInput,
  WatchLevel,
  WebIntelSnapshot,
  WorkerBridgeStatus,
} from '@radar/contracts';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toQueryString } from '../lib/format';
import {
  api,
  deleteDiscoverView,
  getCategories,
  getSavedDiscoverViews,
  isApiError,
  manageCategories,
  reclassifyCategories,
  saveDiscoverView,
  updateProductsCategory,
  type ManageCategoriesBody,
  type SavedViewCreateInput,
  type UpdateProductsCategoryBody,
} from './client';

/** /api/events 的行（契约里没有定义，按后端原样返回）。 */
export interface EventRow {
  id: number | string;
  at: string;
  level: string;
  kind: string;
  actor: string | null;
  message: string;
  detail: unknown;
}

type Ok = { ok: boolean };

export const qk = {
  me: ['me'] as const,
  users: ['admin-users'] as const,
  overview: ['overview'] as const,
  products: (q: ProductListQuery) => ['products', q] as const,
  productsAll: ['products'] as const,
  product: (id: number) => ['product', id] as const,
  productAll: ['product'] as const,
  categories: ['categories'] as const,
  savedViews: ['discover-saved-views'] as const,
  shops: ['shops'] as const,
  tracks: ['tracks'] as const,
  runs: (q: RunQuery) => ['runs', q] as const,
  runsAll: ['runs'] as const,
  scraperConfig: ['scraper-config'] as const,
  workerStatus: ['worker-status'] as const,
  proxies: ['proxies'] as const,
  proxySubscriptions: ['proxy-subscriptions'] as const,
  accounts: ['platform-accounts'] as const,
  gateEvents: (platform?: Platform) => ['gate-events', platform ?? 'all'] as const,
  gateEventsAll: ['gate-events'] as const,
  browserWindows: ['browser-windows'] as const,
  interactiveSessions: ['interactive-sessions'] as const,
  interactiveFrame: (sessionId: string) => ['interactive-frame', sessionId] as const,
  settings: ['settings'] as const,
  rates: ['exchange-rates'] as const,
  events: ['events'] as const,
  aiConfig: ['ai-config'] as const,
  aiOverview: ['ai-overview'] as const,
  aiClusters: ['ai-clusters'] as const,
  aiIntel: ['ai-intel'] as const,
  aiReports: ['ai-reports'] as const,
  productAi: (id: number) => ['product-ai', id] as const,
  mcpWorkbench: ['mcp-workbench'] as const,
};

// ---------------------------------------------------------------- 登录

export function useMe() {
  return useQuery({
    queryKey: qk.me,
    queryFn: async (): Promise<Me | null> => {
      try {
        return await api.get<Me>('/api/auth/me');
      } catch (err) {
        if (isApiError(err) && err.status === 401) return null;
        throw err;
      }
    },
    staleTime: 5 * 60_000,
    meta: { silent: true },
  });
}

export function useLogin() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: { username: string; password: string }) => api.post<Me>('/api/auth/login', body),
    onSuccess: (me) => {
      qc.clear();
      qc.setQueryData(qk.me, me);
    },
    meta: { silent: true },
  });
}

export function useLogout() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api.post<Ok>('/api/auth/logout'),
    onSettled: () => {
      qc.clear();
      qc.setQueryData(qk.me, null);
    },
  });
}

export function useChangePassword() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: { currentPassword: string; newPassword: string }) => api.post<Ok>('/api/auth/password', body),
    onSuccess: () => {
      // 后端会清掉所有会话，需要重新登录
      qc.clear();
      qc.setQueryData(qk.me, null);
    },
  });
}

// ---------------------------------------------------------------- 多租户账号管理（仅管理员）

export function useUsers() {
  return useQuery({
    queryKey: qk.users,
    queryFn: () => api.get<UserRow[]>('/api/admin/users'),
  });
}

export function useCreateUser() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: UserCreateInput) => api.post<UserRow>('/api/admin/users', body),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: qk.users });
      void qc.invalidateQueries({ queryKey: qk.events });
    },
  });
}

export function useUpdateUser() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, body }: { id: number; body: UserUpdateInput }) => api.patch<UserRow>(`/api/admin/users/${id}`, body),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: qk.users });
      void qc.invalidateQueries({ queryKey: qk.events });
    },
  });
}

export function useDeleteUser() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: number) => api.del<Ok>(`/api/admin/users/${id}`),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: qk.users });
      void qc.invalidateQueries({ queryKey: qk.events });
    },
  });
}

// ---------------------------------------------------------------- 总览

export function useOverview(refetchInterval?: number | ((data: Overview | undefined) => number)) {
  return useQuery({
    queryKey: qk.overview,
    queryFn: () => api.get<Overview>('/api/overview'),
    refetchInterval:
      typeof refetchInterval === 'function'
        ? (query) => refetchInterval(query.state.data)
        : refetchInterval,
  });
}

// ---------------------------------------------------------------- 商品

export function useProducts(query: ProductListQuery, opts?: { enabled?: boolean }) {
  return useQuery({
    queryKey: qk.products(query),
    queryFn: () => api.get<ProductListResponse>(`/api/products?${toQueryString(query)}`),
    placeholderData: keepPreviousData,
    enabled: opts?.enabled ?? true,
  });
}

export function useProduct(id: number | null) {
  return useQuery({
    queryKey: qk.product(id ?? 0),
    queryFn: () => api.get<ProductDetail>(`/api/products/${id}`),
    enabled: id != null && id > 0,
  });
}

export function useUpdateProduct(id: number) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: ProductNoteUpdate) => api.patch<ProductDetail>(`/api/products/${id}`, body),
    onSuccess: (detail) => {
      qc.setQueryData(qk.product(id), detail);
      void qc.invalidateQueries({ queryKey: qk.productsAll });
    },
  });
}

export function useBatchWatch() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: { ids: number[]; watch: WatchLevel | null }) => api.post<{ updated: number }>('/api/products/watch', body),
    onSuccess: (_res, vars) => {
      void qc.invalidateQueries({ queryKey: qk.productsAll });
      for (const id of vars.ids) void qc.invalidateQueries({ queryKey: qk.product(id) });
    },
  });
}

export function useCategories() {
  return useQuery({
    queryKey: qk.categories,
    queryFn: () => getCategories(),
  });
}

export function useUpdateProductsCategory() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: UpdateProductsCategoryBody) => updateProductsCategory(body),
    onSuccess: (_res, vars) => {
      void qc.invalidateQueries({ queryKey: qk.productsAll });
      void qc.invalidateQueries({ queryKey: qk.categories });
      for (const id of vars.ids) {
        const numId = Number(id);
        if (Number.isFinite(numId) && numId > 0) {
          void qc.invalidateQueries({ queryKey: qk.product(numId) });
        }
      }
    },
  });
}

export function useManageCategories() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: ManageCategoriesBody) => manageCategories(body),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: qk.productsAll });
      void qc.invalidateQueries({ queryKey: qk.categories });
      void qc.invalidateQueries({ queryKey: qk.productAll });
    },
  });
}

export function useReclassifyCategories() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => reclassifyCategories(),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: qk.productsAll });
      void qc.invalidateQueries({ queryKey: qk.categories });
      void qc.invalidateQueries({ queryKey: qk.productAll });
      void qc.invalidateQueries({ queryKey: qk.tracks });
      void qc.invalidateQueries({ queryKey: qk.shops });
    },
  });
}

export function useSavedViews() {
  return useQuery({
    queryKey: qk.savedViews,
    queryFn: () => getSavedDiscoverViews(),
    staleTime: 30_000,
  });
}

export function useSaveDiscoverView() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: SavedViewCreateInput) => saveDiscoverView(body),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: qk.savedViews });
    },
  });
}

export function useDeleteDiscoverView() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: number) => deleteDiscoverView(id),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: qk.savedViews });
    },
  });
}

// ---------------------------------------------------------------- 任务、店铺与运行

export function useShops(refetchInterval?: number) {
  return useQuery({
    queryKey: qk.shops,
    queryFn: () => api.get<ShopListResponse>('/api/shops'),
    refetchInterval,
  });
}

export function useTracks(refetchInterval?: number) {
  return useQuery({
    queryKey: qk.tracks,
    queryFn: () => api.get<Track[]>('/api/tracks'),
    refetchInterval,
  });
}

function useInvalidateCollect() {
  const qc = useQueryClient();
  return () => {
    void qc.invalidateQueries({ queryKey: qk.tracks });
    void qc.invalidateQueries({ queryKey: qk.categories });
    void qc.invalidateQueries({ queryKey: qk.shops });
    void qc.invalidateQueries({ queryKey: qk.productsAll });
    void qc.invalidateQueries({ queryKey: qk.overview });
    void qc.invalidateQueries({ queryKey: qk.aiOverview });
    void qc.invalidateQueries({ queryKey: qk.runsAll });
    void qc.invalidateQueries({ queryKey: qk.accounts });
    void qc.invalidateQueries({ queryKey: qk.gateEventsAll });
  };
}

export function useCreateTrack() {
  const invalidate = useInvalidateCollect();
  return useMutation({
    mutationFn: (body: TrackInput) => api.post<Track>('/api/tracks', body),
    onSuccess: invalidate,
  });
}

export function useImportPresetTracks() {
  const invalidate = useInvalidateCollect();
  return useMutation({
    mutationFn: (body: ImportPresetsRequest) => api.post<ImportPresetsResponse>('/api/tracks/import-presets', body),
    onSuccess: invalidate,
  });
}

export function useRunBatchTracks() {
  const invalidate = useInvalidateCollect();
  return useMutation({
    mutationFn: (body: BatchRunRequest) => api.post<{ enqueued: number; status: BatchQueueStatus }>('/api/tracks/run-batch', body),
    onSuccess: invalidate,
  });
}

export function useCancelBatchTracks() {
  const invalidate = useInvalidateCollect();
  return useMutation({
    mutationFn: () => api.post<{ ok: boolean; status: BatchQueueStatus }>('/api/tracks/cancel-batch', {}),
    onSuccess: invalidate,
  });
}

export function useResumePausedBatchTracks() {
  const invalidate = useInvalidateCollect();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body?: ResumePausedRequest) =>
      api.post<{ resumed: number; status: BatchQueueStatus }>('/api/tracks/resume-paused', body ?? {}),
    onSuccess: () => {
      invalidate();
      void qc.invalidateQueries({ queryKey: qk.proxies });
    },
  });
}

export function useUpdateTrack() {
  const invalidate = useInvalidateCollect();
  return useMutation({
    mutationFn: ({ id, body }: { id: number; body: TrackUpdate }) => api.patch<Track>(`/api/tracks/${id}`, body),
    onSuccess: invalidate,
  });
}

export function useDeleteTrack() {
  const invalidate = useInvalidateCollect();
  return useMutation({
    mutationFn: (id: number) => api.del<Ok>(`/api/tracks/${id}`),
    onSuccess: invalidate,
  });
}

export function useRunTrackNow() {
  const invalidate = useInvalidateCollect();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: number) =>
      api.post<{
        ok: boolean;
        started?: boolean;
        engine?: ScraperEngine;
      }>(`/api/tracks/${id}/run-now`),
    onSuccess: () => {
      invalidate();
      void qc.invalidateQueries({ queryKey: qk.proxies });
      void qc.invalidateQueries({ queryKey: qk.browserWindows });
    },
  });
}

export interface RunQuery {
  trackId?: number;
  status?: RunStatus;
  limit?: number;
}

export function useRuns(q: RunQuery, opts?: { enabled?: boolean; refetchInterval?: number }) {
  return useQuery({
    queryKey: qk.runs(q),
    queryFn: () => api.get<RunSummary[]>(`/api/runs?${toQueryString({ ...q })}`),
    enabled: opts?.enabled ?? true,
    refetchInterval: opts?.refetchInterval,
  });
}

export function useCancelRun() {
  const invalidate = useInvalidateCollect();
  return useMutation({
    mutationFn: (id: string) => api.post<Ok>(`/api/runs/${id}/cancel`),
    onSuccess: invalidate,
  });
}

// ---------------------------------------------------------------- 内置反指纹采集引擎 & 独立代理 IP 池

export function useScraperConfig() {
  return useQuery({
    queryKey: qk.scraperConfig,
    queryFn: () => api.get<ScraperPublicConfig>('/api/scraper/config'),
  });
}

export function useSaveScraperConfig() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: ScraperConfigUpdate) => api.put<ScraperPublicConfig>('/api/scraper/config', body),
    onSuccess: (res) => {
      qc.setQueryData(qk.scraperConfig, res);
      void qc.invalidateQueries({ queryKey: qk.overview });
    },
  });
}

export function useTestScraper() {
  return useMutation({
    mutationFn: (body: ScraperTestRequest) => api.post<ScraperTestResponse>('/api/scraper/test', body),
  });
}

export function useTestCdpChrome() {
  return useMutation({
    mutationFn: (endpoint?: string) => api.post<CdpTestResponse>('/api/scraper/test-cdp', { endpoint }),
  });
}

export function useProxies(refetchInterval?: number) {
  return useQuery({
    queryKey: qk.proxies,
    queryFn: () => api.get<ProxyRow[]>('/api/proxies'),
    refetchInterval,
  });
}

export function useCreateProxies() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: ProxyCreateInput) => api.post<ProxyRow[]>('/api/proxies', body),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: qk.proxies });
      void qc.invalidateQueries({ queryKey: qk.overview });
    },
  });
}

export function useUpdateProxy() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, body }: { id: number; body: ProxyUpdateInput }) => api.patch<ProxyRow>(`/api/proxies/${id}`, body),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: qk.proxies });
      void qc.invalidateQueries({ queryKey: qk.overview });
    },
  });
}

export function useDeleteProxy() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: number) => api.del<Ok>(`/api/proxies/${id}`),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: qk.proxies });
      void qc.invalidateQueries({ queryKey: qk.overview });
      void qc.invalidateQueries({ queryKey: qk.tracks });
    },
  });
}

export function useTestProxy() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: number) => api.post<ProxyTestResponse>(`/api/proxies/${id}/test`),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: qk.proxies });
      void qc.invalidateQueries({ queryKey: qk.overview });
    },
  });
}

export function useProbeAllProxies() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (subscriptionId?: number) =>
      api.post<{ probed: number; healthy: number; dead: number }>('/api/proxies/probe-all', {
        ...(subscriptionId ? { subscriptionId } : {}),
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: qk.proxies });
      void qc.invalidateQueries({ queryKey: qk.proxySubscriptions });
      void qc.invalidateQueries({ queryKey: qk.overview });
    },
  });
}

export function useResetProxyCooldowns() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body?: ProxyResetCooldownsInput) =>
      api.post<ProxyResetCooldownsResponse>('/api/proxies/reset-cooldowns', body ?? {}),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: qk.proxies });
      void qc.invalidateQueries({ queryKey: qk.accounts });
      void qc.invalidateQueries({ queryKey: qk.overview });
      void qc.invalidateQueries({ queryKey: qk.gateEventsAll });
    },
  });
}

export function useProxySubscriptions(refetchInterval?: number) {
  return useQuery({
    queryKey: qk.proxySubscriptions,
    queryFn: () => api.get<ProxySubscription[]>('/api/proxies/subscriptions'),
    refetchInterval,
  });
}

export function useCreateProxySubscription() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: ProxySubscriptionCreateInput) =>
      api.post<ProxySubscriptionSyncResponse>('/api/proxies/subscriptions', body),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: qk.proxySubscriptions });
      void qc.invalidateQueries({ queryKey: qk.proxies });
      void qc.invalidateQueries({ queryKey: qk.overview });
    },
  });
}

export function useSyncProxySubscription() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: number) => api.post<ProxySubscriptionSyncResponse>(`/api/proxies/subscriptions/${id}/sync`, {}),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: qk.proxySubscriptions });
      void qc.invalidateQueries({ queryKey: qk.proxies });
      void qc.invalidateQueries({ queryKey: qk.overview });
    },
  });
}

export function useUpdateProxySubscription() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, body }: { id: number; body: ProxySubscriptionUpdateInput }) =>
      api.patch<ProxySubscription>(`/api/proxies/subscriptions/${id}`, body),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: qk.proxySubscriptions });
      void qc.invalidateQueries({ queryKey: qk.proxies });
      void qc.invalidateQueries({ queryKey: qk.overview });
    },
  });
}

export function useDeleteProxySubscription() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: number) => api.del<Ok>(`/api/proxies/subscriptions/${id}`),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: qk.proxySubscriptions });
      void qc.invalidateQueries({ queryKey: qk.proxies });
      void qc.invalidateQueries({ queryKey: qk.overview });
    },
  });
}

// ---------------------------------------------------------------- 平台买家登录账号池 & 远程浏览器交互接管

export function usePlatformAccounts(refetchInterval?: number) {
  return useQuery({
    queryKey: qk.accounts,
    queryFn: () => api.get<PlatformAccount[]>('/api/accounts'),
    refetchInterval,
  });
}

export function useCreatePlatformAccount() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: PlatformAccountCreateInput) => api.post<PlatformAccount>('/api/accounts', body),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: qk.accounts });
    },
  });
}

export function useBatchInitAccounts() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: BatchInitAccountsInput) => api.post<BatchInitAccountsResponse>('/api/accounts/batch-init', body),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: qk.accounts });
      void qc.invalidateQueries({ queryKey: qk.proxies });
      void qc.invalidateQueries({ queryKey: qk.overview });
    },
  });
}

export function useResetAccountReady() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: number) => api.post<PlatformAccount>(`/api/accounts/${id}/reset-ready`, {}),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: qk.accounts });
      void qc.invalidateQueries({ queryKey: qk.gateEventsAll });
      void qc.invalidateQueries({ queryKey: qk.overview });
    },
  });
}

export function useGateEvents(platform?: Platform, refetchInterval?: number) {
  return useQuery({
    queryKey: qk.gateEvents(platform),
    queryFn: () =>
      api.get<GateEventRow[]>(`/api/scraper/gate-events?${toQueryString({ platform, limit: 80 })}`),
    refetchInterval,
  });
}

export function useClearGateEvents() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api.del<{ ok: boolean; deleted: number }>('/api/scraper/gate-events'),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: qk.gateEventsAll });
    },
  });
}

export function useTestGateWebhook() {
  return useMutation({
    mutationFn: (webhookUrl?: string) =>
      api.post<{ ok: boolean; status?: number; message: string }>('/api/scraper/test-gate-webhook', {
        ...(webhookUrl?.trim() ? { webhookUrl: webhookUrl.trim() } : {}),
      }),
  });
}

export function useWorkerBridgeStatus(refetchInterval?: number) {
  return useQuery({
    queryKey: qk.workerStatus,
    queryFn: () => api.get<WorkerBridgeStatus>('/api/scraper/worker-status'),
    refetchInterval,
  });
}

export function useTestWorkerHub() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: { workerHubUrl?: string; workerToken?: string; workerLabel?: string }) =>
      api.post<{ ok: boolean; latencyMs: number; message: string }>('/api/scraper/test-worker-hub', body),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: qk.workerStatus });
    },
  });
}

export function useUpdatePlatformAccount() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, body }: { id: number; body: PlatformAccountUpdateInput }) => api.patch<PlatformAccount>(`/api/accounts/${id}`, body),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: qk.accounts });
      void qc.invalidateQueries({ queryKey: qk.tracks });
    },
  });
}

export function useDeletePlatformAccount() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: number) => api.del<Ok>(`/api/accounts/${id}`),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: qk.accounts });
      void qc.invalidateQueries({ queryKey: qk.tracks });
    },
  });
}

export function useStartAccountLogin() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (accountId: number) => api.post<InteractiveFrame>(`/api/accounts/${accountId}/login-session`),
    onSuccess: (frame) => {
      qc.setQueryData(qk.interactiveFrame(frame.session.sessionId), frame);
      void qc.invalidateQueries({ queryKey: qk.accounts });
      void qc.invalidateQueries({ queryKey: qk.interactiveSessions });
      void qc.invalidateQueries({ queryKey: qk.browserWindows });
    },
  });
}

export function useImportAccountCookies() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, body }: { id: number; body: AccountCookieImportInput }) =>
      api.post<{ account: PlatformAccount; importedCount: number }>(`/api/accounts/${id}/import-cookies`, body),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: qk.accounts });
    },
  });
}

export function useBrowserWindows(opts?: { enabled?: boolean; activePolling?: boolean }) {
  return useQuery({
    queryKey: qk.browserWindows,
    queryFn: () => api.get<BrowserWindowsResponse>('/api/browser/windows'),
    enabled: opts?.enabled ?? true,
    refetchInterval: (query) => {
      if (opts?.activePolling) return 2_500;
      return (query.state.data?.windows.length ?? 0) > 0 ? 3_000 : 10_000;
    },
    meta: { silent: true },
  });
}

export function useFocusBrowserWindow() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (windowId: string) =>
      api.post<BrowserWindowFocusResponse>(
        `/api/browser/windows/${encodeURIComponent(windowId)}/focus`,
        {},
      ),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: qk.browserWindows });
    },
  });
}

export function useCloseBrowserWindow() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ windowId, force }: { windowId: string; force?: boolean }) =>
      api.del<BrowserWindowCloseResponse>(
        `/api/browser/windows/${encodeURIComponent(windowId)}${force ? '?force=1' : ''}`,
      ),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: qk.browserWindows });
      void qc.invalidateQueries({ queryKey: qk.interactiveSessions });
      void qc.invalidateQueries({ queryKey: qk.accounts });
      void qc.invalidateQueries({ queryKey: qk.overview });
    },
  });
}

export function useCloseAllBrowserWindows() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api.post<BrowserWindowCloseAllResponse>('/api/browser/windows/close-all', {}),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: qk.browserWindows });
      void qc.invalidateQueries({ queryKey: qk.interactiveSessions });
      void qc.invalidateQueries({ queryKey: qk.accounts });
      void qc.invalidateQueries({ queryKey: qk.overview });
    },
  });
}

export function useInteractiveSessions(refetchInterval?: number, enabled = true) {
  return useQuery({
    queryKey: qk.interactiveSessions,
    queryFn: () => api.get<InteractiveSession[]>('/api/scraper/sessions'),
    refetchInterval,
    enabled,
  });
}

export function useInteractiveFrame(sessionId: string | null, opts?: { paused?: boolean }) {
  return useQuery({
    queryKey: qk.interactiveFrame(sessionId ?? ''),
    queryFn: () => api.get<InteractiveFrame>(`/api/browser/sessions/${encodeURIComponent(sessionId!)}/frame`),
    enabled: Boolean(sessionId) && !(opts?.paused ?? false),
    refetchInterval: (query) => {
      if (opts?.paused) return false;
      const err = query.state.error;
      if (isApiError(err) && (err.status === 404 || err.status === 410)) return false;
      if (query.state.errorUpdateCount >= 3) return false;
      return 750;
    },
    retry: false,
    meta: { silent: true },
  });
}

export function useInteractiveAction() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ sessionId, action }: { sessionId: string; action: InteractiveActionInput }) =>
      api.post<InteractiveFrame>(`/api/browser/sessions/${encodeURIComponent(sessionId)}/action`, action),
    onSuccess: (frame, vars) => {
      qc.setQueryData(qk.interactiveFrame(vars.sessionId), frame);
    },
    meta: { silent: true },
  });
}

export function useClosePreviewSession() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (sessionId: string) => api.del<Ok>(`/api/browser/sessions/${encodeURIComponent(sessionId)}`),
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: qk.browserWindows });
      void qc.invalidateQueries({ queryKey: qk.interactiveSessions });
    },
    meta: { silent: true },
  });
}

export function useOpenCleanViewer() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: CleanViewerOpenRequest) => api.post<CleanViewerOpenResponse>('/api/browser/open', body),
    onSuccess: (res) => {
      if (res.sessionId) {
        void qc.invalidateQueries({ queryKey: qk.interactiveFrame(res.sessionId) });
      }
      void qc.invalidateQueries({ queryKey: qk.browserWindows });
      void qc.invalidateQueries({ queryKey: qk.interactiveSessions });
    },
  });
}

export function useResetCleanViewer() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body?: CleanViewerResetRequest) =>
      api.post<{ ok: boolean; closedWindows: number; site: string }>('/api/browser/reset', body ?? {}),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: qk.browserWindows });
      void qc.invalidateQueries({ queryKey: qk.interactiveSessions });
    },
  });
}

export function useFinishAccountLogin() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ sessionId, saveLogin }: { sessionId: string; saveLogin: boolean }) =>
      api.post<{ ok: boolean; account: PlatformAccount | null; cookieCount: number }>(
        `/api/scraper/sessions/${encodeURIComponent(sessionId)}/finish-login`,
        { saveLogin },
      ),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: qk.accounts });
      void qc.invalidateQueries({ queryKey: qk.interactiveSessions });
      void qc.invalidateQueries({ queryKey: qk.browserWindows });
    },
  });
}

export function useResolveVerifySession() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ sessionId, outcome }: { sessionId: string; outcome: 'resumed' | 'aborted' }) =>
      api.post<Ok>(`/api/scraper/sessions/${encodeURIComponent(sessionId)}/resolve-verify`, { outcome }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: qk.interactiveSessions });
      void qc.invalidateQueries({ queryKey: qk.browserWindows });
      void qc.invalidateQueries({ queryKey: qk.overview });
      void qc.invalidateQueries({ queryKey: qk.runsAll });
    },
  });
}

// ---------------------------------------------------------------- 设置

export function useSettings() {
  return useQuery({ queryKey: qk.settings, queryFn: () => api.get<Settings>('/api/settings') });
}

export function useSaveSettings() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: Settings) => api.put<Settings>('/api/settings', body),
    onSuccess: (saved) => {
      qc.setQueryData(qk.settings, saved);
      void qc.invalidateQueries({ queryKey: qk.productsAll });
    },
  });
}

export function useRates() {
  return useQuery({ queryKey: qk.rates, queryFn: () => api.get<ExchangeRate[]>('/api/exchange-rates') });
}

export function useSaveRates() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (rates: Array<{ currency: string; usdPerUnit: number }>) => api.put<Ok>('/api/exchange-rates', { rates }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: qk.rates });
      void qc.invalidateQueries({ queryKey: qk.productsAll });
    },
  });
}

export function useEvents() {
  return useQuery({ queryKey: qk.events, queryFn: () => api.get<EventRow[]>('/api/events') });
}

export function usePurge() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api.post<{ deletedProducts: number }>('/api/maintenance/purge', { confirm: '清空采集数据' }),
    onSuccess: () => {
      void qc.invalidateQueries();
    },
  });
}

// ---------------------------------------------------------------- AI 智选与全网搜索插件

export type WebIntelListItem = WebIntelSnapshot & {
  productTitle: string | null;
  platform: Platform | null;
  site: string | null;
  priceUsd: number | null;
  image: string | null;
};

export function useAiConfig() {
  return useQuery({ queryKey: qk.aiConfig, queryFn: () => api.get<AiConfigResponse>('/api/ai/config') });
}

export function useSaveAiConfig() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: AiConfigUpdate) => api.put<AiConfigResponse>('/api/ai/config', body),
    onSuccess: (saved) => {
      qc.setQueryData(qk.aiConfig, saved);
      void qc.invalidateQueries({ queryKey: qk.aiOverview });
      void qc.invalidateQueries({ queryKey: qk.events });
    },
  });
}

export function useTestAi() {
  return useMutation({
    mutationFn: (body: AiTestRequest) => api.post<AiTestResponse>('/api/ai/test', body),
  });
}

export function useAiOverview() {
  return useQuery({ queryKey: qk.aiOverview, queryFn: () => api.get<AiStatusOverview>('/api/ai/overview') });
}

export function useAiOrganize() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body?: AiOrganizeRequest) => api.post<{ profiled: number; clusters: number }>('/api/ai/organize', body ?? {}),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: qk.aiOverview });
      void qc.invalidateQueries({ queryKey: qk.aiClusters });
    },
  });
}

export function useAiClusters(limit = 30) {
  return useQuery({ queryKey: [...qk.aiClusters, limit], queryFn: () => api.get<ProductCluster[]>(`/api/ai/clusters?limit=${limit}`) });
}

export function useAiIntelList(limit = 30) {
  return useQuery({ queryKey: [...qk.aiIntel, limit], queryFn: () => api.get<WebIntelListItem[]>(`/api/ai/intel?limit=${limit}`) });
}

export function useAiReports(limit = 20) {
  return useQuery({ queryKey: [...qk.aiReports, limit], queryFn: () => api.get<AiReport[]>(`/api/ai/reports?limit=${limit}`) });
}

export function useAiAsk() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: AiAskRequest) => api.post<AiReport>('/api/ai/ask', body),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: qk.aiReports });
      void qc.invalidateQueries({ queryKey: qk.aiOverview });
      void qc.invalidateQueries({ queryKey: qk.tracks });
      void qc.invalidateQueries({ queryKey: qk.shops });
      void qc.invalidateQueries({ queryKey: qk.overview });
      void qc.invalidateQueries({ queryKey: qk.productsAll });
    },
  });
}

export function useMcpWorkbench() {
  return useQuery({
    queryKey: qk.mcpWorkbench,
    queryFn: () => api.get<McpWorkbenchStatus>('/api/mcp/workbench'),
  });
}

export function useRotateMcpToken() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api.post<McpWorkbenchStatus>('/api/mcp/workbench/rotate-token'),
    onSuccess: (next) => {
      qc.setQueryData(qk.mcpWorkbench, next);
    },
  });
}

export function useBindLocalCodex() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api.post<{ ok: boolean; message: string }>('/api/mcp/workbench/bind-codex'),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: qk.mcpWorkbench });
      void qc.invalidateQueries({ queryKey: qk.aiOverview });
    },
  });
}

export function useProductAi(productId: number | null) {
  return useQuery({
    queryKey: qk.productAi(productId ?? 0),
    queryFn: () => api.get<ProductAiBundle>(`/api/ai/products/${productId}`),
    enabled: productId != null && productId > 0,
  });
}

export function useResearchProductAi(productId: number) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (opts?: { forceRefresh?: boolean }) => api.post<ProductAiBundle>(`/api/ai/products/${productId}/research`, opts ?? {}),
    onSuccess: (bundle) => {
      qc.setQueryData(qk.productAi(productId), bundle);
      void qc.invalidateQueries({ queryKey: qk.aiOverview });
      void qc.invalidateQueries({ queryKey: qk.aiIntel });
      void qc.invalidateQueries({ queryKey: qk.aiClusters });
    },
  });
}

export function useApplyAiCost(productId: number) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api.post<{ supplyCostCny: number | null; shippingCostCny: number | null; feeRate: number }>(`/api/ai/products/${productId}/apply-cost`),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: qk.product(productId) });
      void qc.invalidateQueries({ queryKey: qk.productsAll });
    },
  });
}
