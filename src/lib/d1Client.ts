import type {
  Branch,
  ClientProfile,
  CompanyProfile,
  InventoryItem,
  Order,
  PromoCode,
  ServiceItem,
  TaxSettings,
  User,
} from '../types';

export type D1Collection =
  | 'companies'
  | 'branches'
  | 'users'
  | 'serviceItems'
  | 'orders'
  | 'inventoryItems'
  | 'promoCodes'
  | 'clientProfiles';

export interface D1HealthResponse {
  ok: boolean;
  backend: 'd1';
  needsSetup: boolean;
}

export interface D1BootstrapPayload {
  user: User;
  companies: CompanyProfile[];
  branches: Branch[];
  users: User[];
  serviceItems: ServiceItem[];
  orders: Order[];
  inventoryItems: InventoryItem[];
  promoCodes: PromoCode[];
  clientProfiles: ClientProfile[];
  taxSettings: TaxSettings | null;
}

// Session token is intentionally kept in memory only (never localStorage/sessionStorage).
let sessionToken: string | null = null;

export function setD1SessionToken(token: string | null): void {
  sessionToken = token;
}

export function getD1SessionToken(): string | null {
  return sessionToken;
}

async function apiRequest<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers || {});
  if (init.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  if (sessionToken) {
    headers.set('Authorization', `Bearer ${sessionToken}`);
  }

  const res = await fetch(path, {
    ...init,
    headers,
    credentials: 'same-origin',
  });

  const contentType = res.headers.get('content-type') || '';
  if (!contentType.includes('application/json')) {
    throw new Error('Non-JSON response from API');
  }

  const data = (await res.json()) as T & { ok?: boolean; error?: string };
  if (!res.ok) {
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return data;
}

/**
 * Probes whether the Cloudflare Worker D1 API is active on this origin.
 * Returns null when running on a static Vite dev server without a D1 Worker.
 */
export async function checkD1Health(): Promise<D1HealthResponse | null> {
  try {
    const res = await fetch('/api/health', {
      method: 'GET',
      headers: { Accept: 'application/json' },
    });
    const contentType = res.headers.get('content-type') || '';
    if (!res.ok || !contentType.includes('application/json')) {
      return null;
    }
    const data = (await res.json()) as Partial<D1HealthResponse>;
    if (data.ok === true && data.backend === 'd1') {
      return {
        ok: true,
        backend: 'd1',
        needsSetup: Boolean(data.needsSetup),
      };
    }
    return null;
  } catch {
    return null;
  }
}

export async function d1SetupOwner(payload: {
  username: string;
  name: string;
  email?: string;
  phone?: string;
  password: string;
}): Promise<{ token: string; user: User }> {
  return apiRequest<{ token: string; user: User }>('/api/auth/setup', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export async function d1Login(
  identifier: string,
  password: string
): Promise<{ token: string; user: User }> {
  return apiRequest<{ token: string; user: User }>('/api/auth/login', {
    method: 'POST',
    body: JSON.stringify({ identifier, password }),
  });
}

export async function d1Logout(): Promise<void> {
  if (!sessionToken) return;
  try {
    await apiRequest<{ ok: boolean }>('/api/auth/logout', { method: 'POST' });
  } finally {
    sessionToken = null;
  }
}

export async function d1Bootstrap(): Promise<D1BootstrapPayload> {
  return apiRequest<D1BootstrapPayload>('/api/bootstrap', { method: 'GET' });
}

export async function d1PutRecord<T extends { id: string }>(
  collection: D1Collection,
  record: T
): Promise<T> {
  const res = await apiRequest<{ ok: boolean; record: T }>(
    `/api/${collection}/${encodeURIComponent(record.id)}`,
    {
      method: 'PUT',
      body: JSON.stringify(record),
    }
  );
  return res.record;
}

export async function d1DeleteRecord(
  collection: D1Collection,
  id: string
): Promise<void> {
  await apiRequest<{ ok: boolean }>(
    `/api/${collection}/${encodeURIComponent(id)}`,
    {
      method: 'DELETE',
    }
  );
}

export async function d1SaveTaxSettings(settings: TaxSettings): Promise<TaxSettings> {
  const res = await apiRequest<{ ok: boolean; settings: TaxSettings }>(
    '/api/settings/taxSettings',
    {
      method: 'PUT',
      body: JSON.stringify(settings),
    }
  );
  return res.settings;
}

export async function d1SeedInitialData(payload: {
  companies?: CompanyProfile[];
  branches?: Branch[];
  serviceItems?: ServiceItem[];
  orders?: Order[];
  inventoryItems?: InventoryItem[];
  promoCodes?: PromoCode[];
  clientProfiles?: ClientProfile[];
  taxSettings?: TaxSettings;
}): Promise<void> {
  await apiRequest<{ ok: boolean }>('/api/seed', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}
