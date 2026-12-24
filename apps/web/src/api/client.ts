import type {
  ApiError as ApiErrorBody,
  CategoriesResponse,
  CategoryCount,
  ReclassifyResponse,
  SavedView,
  SavedViewCreateInput,
  SavedViewListResponse,
} from '@radar/contracts';

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details: unknown;

  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export function isApiError(err: unknown): err is ApiError {
  return err instanceof ApiError;
}

type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

const FALLBACK_MESSAGES: Record<number, string> = {
  400: '请求参数有误',
  401: '请先登录',
  403: '没有权限执行此操作',
  404: '内容不存在',
  409: '数据冲突',
  413: '提交的内容太大',
  429: '操作太频繁，请稍后再试',
  500: '服务器内部错误',
  502: '服务器暂时不可用（网关错误）',
  503: '服务器暂时不可用',
  504: '服务器响应超时',
};

/**
 * 同源 JSON 请求。非 GET 请求一律带 X-Radar-Client: web（后端据此拒绝跨站写请求）。
 * 只有有请求体时才设置 Content-Type，否则 Fastify 会因空 JSON 体报 400。
 */
export async function request<T>(method: Method, path: string, body?: unknown): Promise<T> {
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (method !== 'GET') headers['X-Radar-Client'] = 'web';
  if (body !== undefined) headers['Content-Type'] = 'application/json';

  let res: Response;
  try {
    res = await fetch(path, {
      method,
      headers,
      credentials: 'same-origin',
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new ApiError(0, 'network', '无法连接服务器，请检查网络或服务是否启动');
  }

  const text = await res.text();
  let data: unknown = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
  }

  if (!res.ok) {
    const err = (data ?? {}) as Partial<ApiErrorBody>;
    throw new ApiError(
      res.status,
      err.error ?? 'http_error',
      err.message || FALLBACK_MESSAGES[res.status] || `请求失败（HTTP ${res.status}）`,
      err.details,
    );
  }
  return data as T;
}

export const api = {
  get: <T>(path: string) => request<T>('GET', path),
  post: <T>(path: string, body?: unknown) => request<T>('POST', path, body),
  put: <T>(path: string, body?: unknown) => request<T>('PUT', path, body),
  patch: <T>(path: string, body?: unknown) => request<T>('PATCH', path, body),
  del: <T>(path: string) => request<T>('DELETE', path),
};

export type CategoryFacetRow = CategoryCount;
export type { CategoriesResponse, ReclassifyResponse, SavedView, SavedViewCreateInput, SavedViewListResponse };

export interface UpdateProductsCategoryBody {
  ids: Array<string | number>;
  category: string | null;
}

export interface UpdateProductsCategoryResponse {
  ok: boolean;
  updated: number;
  category: string | null;
  allCategories: string[];
  customCategories: string[];
}

export interface ManageCategoriesBody {
  action: 'add' | 'rename' | 'delete';
  name?: string;
  oldName?: string;
  newName?: string;
}

export interface ManageCategoriesResponse {
  ok: boolean;
  allCategories: string[];
  customCategories: string[];
}

export function getCategories() {
  return api.get<CategoriesResponse>('/api/categories');
}

export function updateProductsCategory(body: UpdateProductsCategoryBody) {
  return api.post<UpdateProductsCategoryResponse>('/api/products/category', {
    ids: body.ids.map((id) => String(id)),
    category: body.category,
  });
}

export function manageCategories(body: ManageCategoriesBody) {
  return api.post<ManageCategoriesResponse>('/api/categories', body);
}

export function reclassifyCategories() {
  return api.post<ReclassifyResponse>('/api/categories/reclassify', {});
}

export function getSavedDiscoverViews() {
  return api.get<SavedViewListResponse>('/api/discover/views');
}

export function saveDiscoverView(body: SavedViewCreateInput) {
  return api.post<SavedView>('/api/discover/views', body);
}

export function deleteDiscoverView(id: number) {
  return api.del<{ ok: boolean }>(`/api/discover/views/${id}`);
}
