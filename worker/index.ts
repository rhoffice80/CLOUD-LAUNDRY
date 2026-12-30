import type { D1Database, ExecutionContext, Fetcher } from '@cloudflare/workers-types';

export interface Env {
  ASSETS: Fetcher;
  DB: D1Database;
}

type UserRole = 'owner' | 'admin' | 'cashier';

interface SafeUser {
  id: string;
  username: string;
  name: string;
  email?: string;
  phone: string;
  role: UserRole;
  companyId?: string;
  branchIds?: string[];
  isBlocked: boolean;
  adminPermissions?: Record<string, boolean>;
  cashierPermissions?: Record<string, boolean>;
  createdAt: string;
  [key: string]: unknown;
}

type CollectionKey =
  | 'companies'
  | 'branches'
  | 'users'
  | 'serviceItems'
  | 'orders'
  | 'inventoryItems'
  | 'promoCodes'
  | 'clientProfiles';

const ALLOWED_COLLECTIONS = new Set<CollectionKey>([
  'companies',
  'branches',
  'users',
  'serviceItems',
  'orders',
  'inventoryItems',
  'promoCodes',
  'clientProfiles',
]);

const ID_PATTERN = /^[a-zA-Z0-9_-]{1,128}$/;
const PBKDF2_ITERATIONS = 100_000;
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
const MAX_BODY_BYTES = 2 * 1024 * 1024; // 2 MB

// --- Binary & Crypto Helpers (Web Crypto native, zero Node deps) ---

function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

function hexToBytes(hex: string): Uint8Array | null {
  if (hex.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(hex)) return null;
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

async function hashPassword(password: string): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(password),
    'PBKDF2',
    false,
    ['deriveBits']
  );
  const derived = await crypto.subtle.deriveBits(
    {
      name: 'PBKDF2',
      salt,
      iterations: PBKDF2_ITERATIONS,
      hash: 'SHA-256',
    },
    keyMaterial,
    256
  );
  return `pbkdf2$${PBKDF2_ITERATIONS}$${bytesToHex(salt)}$${bytesToHex(new Uint8Array(derived))}`;
}

async function verifyPassword(password: string, storedHash: string): Promise<boolean> {
  const parts = storedHash.split('$');
  if (parts.length !== 4 || parts[0] !== 'pbkdf2') return false;
  const iterations = Number(parts[1]);
  const salt = hexToBytes(parts[2]);
  const expected = hexToBytes(parts[3]);
  if (!Number.isFinite(iterations) || iterations < 10_000 || iterations > 500_000 || !salt || !expected) {
    return false;
  }
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(password),
    'PBKDF2',
    false,
    ['deriveBits']
  );
  const derived = await crypto.subtle.deriveBits(
    {
      name: 'PBKDF2',
      salt,
      iterations,
      hash: 'SHA-256',
    },
    keyMaterial,
    expected.length * 8
  );
  return timingSafeEqual(new Uint8Array(derived), expected);
}

async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  return bytesToHex(new Uint8Array(digest));
}

function generateToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return bytesToHex(bytes);
}

// --- Response & Validation Helpers ---

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

function errorJson(message: string, status: number): Response {
  return json({ ok: false, error: message }, status);
}

function isValidId(id: string): boolean {
  return ID_PATTERN.test(id);
}

function asString(val: unknown, fallback = '', maxLen = 500): string {
  if (typeof val !== 'string') return fallback;
  return val.slice(0, maxLen);
}

function asNumber(val: unknown, fallback = 0, min = 0): number {
  const n = typeof val === 'number' ? val : Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, n);
}

function sanitizeUser(dataJson: string): SafeUser {
  const parsed = JSON.parse(dataJson) as Record<string, unknown>;
  delete parsed.password;
  delete parsed.password_hash;
  return parsed as SafeUser;
}

function stripPassword(record: Record<string, unknown>): Record<string, unknown> {
  const copy = { ...record };
  delete copy.password;
  delete copy.password_hash;
  return copy;
}

function safeParseJson<T>(raw: string, fallback: T): T {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

async function readJsonBody(request: Request): Promise<Record<string, unknown> | null> {
  const contentLength = Number(request.headers.get('content-length') || '0');
  if (contentLength > MAX_BODY_BYTES) return null;
  const text = await request.text();
  if (text.length > MAX_BODY_BYTES) return null;
  try {
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

function extractBearerToken(request: Request): string | null {
  const header = request.headers.get('Authorization') || '';
  if (!header.startsWith('Bearer ')) return null;
  const token = header.slice(7).trim();
  if (!/^[0-9a-fA-F]{32,128}$/.test(token)) return null;
  return token;
}

function normalizePhone(phone: string): string {
  return phone.replace(/[\s\-+()]/g, '');
}

async function createSession(db: D1Database, userId: string): Promise<string> {
  const rawToken = generateToken();
  const tokenHash = await sha256Hex(rawToken);
  const now = Date.now();
  const expiresAt = now + SESSION_TTL_MS;

  // Cleanup expired sessions opportunistically and insert new session
  await db.batch([
    db.prepare('DELETE FROM sessions WHERE expires_at < ?').bind(now),
    db
      .prepare('INSERT INTO sessions (token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)')
      .bind(tokenHash, userId, expiresAt, now),
  ]);

  return rawToken;
}

async function getAuthenticatedUser(request: Request, db: D1Database): Promise<SafeUser | null> {
  const token = extractBearerToken(request);
  if (!token) return null;
  const tokenHash = await sha256Hex(token);
  const now = Date.now();

  const row = await db
    .prepare(
      `SELECT u.data_json, u.is_blocked, s.expires_at
       FROM sessions s
       JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = ?`
    )
    .bind(tokenHash)
    .first<{ data_json: string; is_blocked: number; expires_at: number }>();

  if (!row || row.expires_at < now || row.is_blocked === 1) {
    return null;
  }
  return sanitizeUser(row.data_json);
}

// --- RBAC Helpers ---

function userBranchIds(user: SafeUser): string[] {
  return Array.isArray(user.branchIds) ? user.branchIds.filter((b): b is string => typeof b === 'string') : [];
}

function canMutateCollection(
  user: SafeUser,
  collection: CollectionKey,
  method: 'PUT' | 'DELETE',
  payload: Record<string, unknown> | null,
  existingRecord: Record<string, unknown> | null
): boolean {
  if (user.role === 'owner') return true;

  const adminPerms = user.adminPermissions || {};
  const cashierPerms = user.cashierPermissions || {};

  if (collection === 'companies') {
    return false;
  }

  if (collection === 'users') {
    if (user.role !== 'admin') return false;
    if (method === 'DELETE') {
      return (
        existingRecord !== null &&
        existingRecord.role === 'cashier' &&
        existingRecord.companyId === user.companyId &&
        existingRecord.id !== user.id
      );
    }
    const targetRole = (payload?.role as string) || (existingRecord?.role as string);
    // Admins can only create or manage cashiers inside their own company
    if (targetRole !== 'cashier') return false;
    if (existingRecord && existingRecord.companyId && existingRecord.companyId !== user.companyId) return false;
    if (payload && payload.companyId && payload.companyId !== user.companyId) return false;
    return adminPerms.canManageCashiers !== false;
  }

  if (collection === 'branches') {
    if (user.role !== 'admin') return false;
    if (existingRecord && existingRecord.companyId && existingRecord.companyId !== user.companyId) return false;
    if (payload && payload.companyId && payload.companyId !== user.companyId) return false;
    return true;
  }

  if (collection === 'serviceItems') {
    if (user.role === 'admin') {
      return adminPerms.canManagePricing !== false;
    }
    return method === 'PUT' && cashierPerms.canAddItems === true;
  }

  if (collection === 'orders') {
    if (method === 'DELETE') {
      if (user.role === 'admin') return adminPerms.canDeleteOrders !== false;
      return cashierPerms.canCancelOrders === true;
    }
    // Check branch scope on non-owners
    const targetBranch = (payload?.branchId || existingRecord?.branchId) as string | undefined;
    const assigned = userBranchIds(user);
    if (user.role === 'cashier' && targetBranch && assigned.length > 0 && !assigned.includes(targetBranch)) {
      return false;
    }
    return true;
  }

  if (collection === 'inventoryItems') {
    if (user.role === 'admin') return adminPerms.canManageInventory !== false;
    return method === 'PUT' && cashierPerms.canManageInventory === true;
  }

  if (collection === 'promoCodes') {
    if (user.role === 'admin') return adminPerms.canIssueDiscounts !== false;
    return method === 'PUT' && cashierPerms.canCreatePromoCodes === true;
  }

  if (collection === 'clientProfiles') {
    if (user.role === 'admin') return true;
    return method === 'PUT' && cashierPerms.canManageClients !== false;
  }

  return false;
}

// --- Scoped Reads ---

async function loadBootstrapData(db: D1Database, user: SafeUser) {
  const [
    companiesRes,
    branchesRes,
    usersRes,
    serviceItemsRes,
    ordersRes,
    inventoryRes,
    promoCodesRes,
    clientsRes,
    taxRow,
  ] = await db.batch([
    db.prepare('SELECT data_json FROM companies ORDER BY created_at ASC'),
    db.prepare('SELECT data_json FROM branches ORDER BY id ASC'),
    db.prepare('SELECT data_json FROM users ORDER BY created_at ASC'),
    db.prepare('SELECT data_json FROM service_items ORDER BY id ASC'),
    db.prepare('SELECT data_json FROM orders ORDER BY created_at DESC LIMIT 1000'),
    db.prepare('SELECT data_json FROM inventory_items ORDER BY id ASC'),
    db.prepare('SELECT data_json FROM promo_codes ORDER BY created_at DESC'),
    db.prepare('SELECT data_json FROM client_profiles ORDER BY created_at DESC'),
    db.prepare('SELECT data_json FROM settings WHERE key = ?').bind('taxSettings'),
  ]);

  const getRowJson = (row: unknown): string => String((row as { data_json?: string })?.data_json || '{}');

  const allCompanies = (companiesRes.results || []).map((r) => safeParseJson<Record<string, unknown>>(getRowJson(r), {}));
  const allBranches = (branchesRes.results || []).map((r) => safeParseJson<Record<string, unknown>>(getRowJson(r), {}));
  const allUsers = (usersRes.results || []).map((r) => sanitizeUser(getRowJson(r)));
  const allServiceItems = (serviceItemsRes.results || []).map((r) => safeParseJson<Record<string, unknown>>(getRowJson(r), {}));
  const allOrders = (ordersRes.results || []).map((r) => safeParseJson<Record<string, unknown>>(getRowJson(r), {}));
  const allInventory = (inventoryRes.results || []).map((r) => safeParseJson<Record<string, unknown>>(getRowJson(r), {}));
  const allPromos = (promoCodesRes.results || []).map((r) => safeParseJson<Record<string, unknown>>(getRowJson(r), {}));
  const allClients = (clientsRes.results || []).map((r) => safeParseJson<Record<string, unknown>>(getRowJson(r), {}));

  const firstTaxRow = taxRow.results?.[0] as { data_json?: string } | undefined;
  const taxSettings = firstTaxRow?.data_json
    ? safeParseJson<Record<string, unknown>>(String(firstTaxRow.data_json), null)
    : null;

  if (user.role === 'owner') {
    return {
      companies: allCompanies,
      branches: allBranches,
      users: allUsers,
      serviceItems: allServiceItems,
      orders: allOrders,
      inventoryItems: allInventory,
      promoCodes: allPromos,
      clientProfiles: allClients,
      taxSettings,
    };
  }

  // Scope records strictly for admin/cashier
  const assignedBranches = new Set(
    allBranches
      .filter((b) => {
        const bId = String(b.id || '');
        const bComp = b.companyId ? String(b.companyId) : '';
        const bCreatedBy = b.createdBy ? String(b.createdBy) : '';
        if (user.role === 'admin') {
          if (userBranchIds(user).length > 0) return userBranchIds(user).includes(bId) || bCreatedBy === user.id;
          if (user.companyId) return bComp === user.companyId || bCreatedBy === user.id;
          return bCreatedBy === user.id;
        }
        return userBranchIds(user).includes(bId);
      })
      .map((b) => String(b.id))
  );

  return {
    companies: allCompanies.filter((c) => !user.companyId || c.id === user.companyId),
    branches: allBranches.filter((b) => assignedBranches.has(String(b.id))),
    users:
      user.role === 'admin'
        ? allUsers.filter((u) => u.id === user.id || (u.role === 'cashier' && u.companyId === user.companyId))
        : allUsers.filter((u) => u.id === user.id),
    serviceItems: allServiceItems.filter((item) => !item.companyId || !user.companyId || item.companyId === user.companyId),
    orders: allOrders.filter((o) => assignedBranches.has(String(o.branchId))),
    inventoryItems: allInventory.filter((inv) => assignedBranches.has(String(inv.branchId))),
    promoCodes: allPromos.filter((p) => !p.companyId || !user.companyId || p.companyId === user.companyId),
    clientProfiles: allClients.filter((c) => {
      if (c.companyId && user.companyId) return c.companyId === user.companyId;
      if (c.branchId) return assignedBranches.has(String(c.branchId));
      return true;
    }),
    taxSettings,
  };
}

// --- Collection Persistence Helpers ---

async function readExisting(db: D1Database, collection: CollectionKey, id: string): Promise<Record<string, unknown> | null> {
  let stmt;
  switch (collection) {
    case 'companies':
      stmt = db.prepare('SELECT data_json FROM companies WHERE id = ?').bind(id);
      break;
    case 'branches':
      stmt = db.prepare('SELECT data_json FROM branches WHERE id = ?').bind(id);
      break;
    case 'users':
      stmt = db.prepare('SELECT data_json FROM users WHERE id = ?').bind(id);
      break;
    case 'serviceItems':
      stmt = db.prepare('SELECT data_json FROM service_items WHERE id = ?').bind(id);
      break;
    case 'orders':
      stmt = db.prepare('SELECT data_json FROM orders WHERE id = ?').bind(id);
      break;
    case 'inventoryItems':
      stmt = db.prepare('SELECT data_json FROM inventory_items WHERE id = ?').bind(id);
      break;
    case 'promoCodes':
      stmt = db.prepare('SELECT data_json FROM promo_codes WHERE id = ?').bind(id);
      break;
    case 'clientProfiles':
      stmt = db.prepare('SELECT data_json FROM client_profiles WHERE id = ?').bind(id);
      break;
  }
  const row = (await stmt.first()) as { data_json?: string } | null;
  if (!row || !row.data_json) return null;
  return safeParseJson<Record<string, unknown>>(row.data_json, {});
}

async function upsertRecord(
  db: D1Database,
  collection: CollectionKey,
  id: string,
  body: Record<string, unknown>
): Promise<{ ok: true; record: Record<string, unknown> } | { ok: false; error: string; status: number }> {
  const nowIso = new Date().toISOString();
  const payload: Record<string, unknown> = { ...body, id };

  switch (collection) {
    case 'companies': {
      const nameEn = asString(payload.nameEn, '', 150).trim();
      const nameAr = asString(payload.nameAr, '', 150).trim();
      if (!nameEn || !nameAr) return { ok: false, error: 'nameEn and nameAr are required', status: 400 };
      const assignedAdminId = payload.assignedAdminId ? asString(payload.assignedAdminId, '', 128) : null;
      const currency = asString(payload.currency, 'OMR', 16);
      const createdAt = asString(payload.createdAt, nowIso.slice(0, 10), 50);
      payload.createdAt = createdAt;
      await db
        .prepare(
          `INSERT INTO companies (id, name_en, name_ar, assigned_admin_id, currency, data_json, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             name_en = excluded.name_en,
             name_ar = excluded.name_ar,
             assigned_admin_id = excluded.assigned_admin_id,
             currency = excluded.currency,
             data_json = excluded.data_json,
             updated_at = excluded.updated_at`
        )
        .bind(id, nameEn, nameAr, assignedAdminId, currency, JSON.stringify(payload), createdAt, nowIso)
        .run();
      return { ok: true, record: payload };
    }

    case 'branches': {
      const nameEn = asString(payload.nameEn, '', 150).trim();
      const nameAr = asString(payload.nameAr, '', 150).trim();
      if (!nameEn || !nameAr) return { ok: false, error: 'nameEn and nameAr are required', status: 400 };
      const companyId = payload.companyId ? asString(payload.companyId, '', 128) : null;
      const createdBy = payload.createdBy ? asString(payload.createdBy, '', 128) : null;
      const isActive = payload.isActive === false ? 0 : 1;
      await db
        .prepare(
          `INSERT INTO branches (id, company_id, created_by, name_en, name_ar, is_active, data_json, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             company_id = excluded.company_id,
             created_by = excluded.created_by,
             name_en = excluded.name_en,
             name_ar = excluded.name_ar,
             is_active = excluded.is_active,
             data_json = excluded.data_json,
             updated_at = excluded.updated_at`
        )
        .bind(id, companyId, createdBy, nameEn, nameAr, isActive, JSON.stringify(payload), nowIso)
        .run();
      return { ok: true, record: payload };
    }

    case 'users': {
      const username = asString(payload.username, '', 100).trim().toLowerCase();
      const name = asString(payload.name, '', 150).trim();
      const role = asString(payload.role, '', 20) as UserRole;
      if (!username || !name || !['owner', 'admin', 'cashier'].includes(role)) {
        return { ok: false, error: 'Valid username, name, and role are required', status: 400 };
      }
      const email = payload.email ? asString(payload.email, '', 150).trim().toLowerCase() || null : null;
      const phone = asString(payload.phone, '', 50);
      const companyId = payload.companyId ? asString(payload.companyId, '', 128) : null;
      const isBlocked = payload.isBlocked === true ? 1 : 0;
      const createdAt = asString(payload.createdAt, nowIso.slice(0, 10), 50);
      payload.username = username;
      payload.createdAt = createdAt;
      if (email) payload.email = email;

      const rawPassword = typeof payload.password === 'string' ? payload.password.trim() : '';
      const cleanRecord = stripPassword(payload);

      const existingRow = await db
        .prepare('SELECT password_hash FROM users WHERE id = ?')
        .bind(id)
        .first<{ password_hash: string }>();

      let passwordHash: string;
      if (rawPassword.length > 0) {
        if (rawPassword.length < 6) {
          return { ok: false, error: 'Password must be at least 6 characters', status: 400 };
        }
        passwordHash = await hashPassword(rawPassword);
      } else if (existingRow) {
        passwordHash = existingRow.password_hash;
      } else {
        return { ok: false, error: 'Password is required when creating a new user', status: 400 };
      }

      await db
        .prepare(
          `INSERT INTO users (id, username, email, phone, name, role, password_hash, company_id, is_blocked, data_json, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             username = excluded.username,
             email = excluded.email,
             phone = excluded.phone,
             name = excluded.name,
             role = excluded.role,
             password_hash = excluded.password_hash,
             company_id = excluded.company_id,
             is_blocked = excluded.is_blocked,
             data_json = excluded.data_json,
             updated_at = excluded.updated_at`
        )
        .bind(
          id,
          username,
          email,
          phone,
          name,
          role,
          passwordHash,
          companyId,
          isBlocked,
          JSON.stringify(cleanRecord),
          createdAt,
          nowIso
        )
        .run();

      if (isBlocked === 1) {
        await db.prepare('DELETE FROM sessions WHERE user_id = ?').bind(id).run();
      }
      return { ok: true, record: cleanRecord };
    }

    case 'serviceItems': {
      const nameEn = asString(payload.nameEn, '', 150).trim();
      const nameAr = asString(payload.nameAr, '', 150).trim();
      const categoryEn = asString(payload.categoryEn, 'General', 100);
      const categoryAr = asString(payload.categoryAr, 'عام', 100);
      if (!nameEn || !nameAr) return { ok: false, error: 'nameEn and nameAr are required', status: 400 };
      const companyId = payload.companyId ? asString(payload.companyId, '', 128) : null;
      const isActive = payload.isActive === false ? 0 : 1;
      await db
        .prepare(
          `INSERT INTO service_items (id, company_id, name_en, name_ar, category_en, category_ar, is_active, data_json, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             company_id = excluded.company_id,
             name_en = excluded.name_en,
             name_ar = excluded.name_ar,
             category_en = excluded.category_en,
             category_ar = excluded.category_ar,
             is_active = excluded.is_active,
             data_json = excluded.data_json,
             updated_at = excluded.updated_at`
        )
        .bind(id, companyId, nameEn, nameAr, categoryEn, categoryAr, isActive, JSON.stringify(payload), nowIso)
        .run();
      return { ok: true, record: payload };
    }

    case 'orders': {
      const receiptNumber = asString(payload.receiptNumber, '', 50).trim();
      const branchId = asString(payload.branchId, '', 128).trim();
      const cashierId = asString(payload.cashierId, '', 128).trim();
      const clientPhone = asString(payload.clientPhone, '', 50).trim();
      const status = asString(payload.status, 'received', 30);
      const paymentStatus = asString(payload.paymentStatus, 'unpaid', 30);
      if (
        !receiptNumber ||
        !branchId ||
        !['received', 'in_progress', 'ready', 'delivered', 'cancelled'].includes(status) ||
        !['unpaid', 'paid', 'partially_paid'].includes(paymentStatus)
      ) {
        return { ok: false, error: 'Invalid order payload', status: 400 };
      }
      const totalAmount = asNumber(payload.totalAmount, 0, 0);
      const isExpress = payload.isExpress === true ? 1 : 0;
      const createdAt = asString(payload.createdAt, nowIso.replace('T', ' ').slice(0, 16), 50);
      payload.createdAt = createdAt;
      payload.totalAmount = totalAmount;
      await db
        .prepare(
          `INSERT INTO orders (id, receipt_number, branch_id, cashier_id, client_phone, status, payment_status, total_amount, is_express, created_at, data_json, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             receipt_number = excluded.receipt_number,
             branch_id = excluded.branch_id,
             cashier_id = excluded.cashier_id,
             client_phone = excluded.client_phone,
             status = excluded.status,
             payment_status = excluded.payment_status,
             total_amount = excluded.total_amount,
             is_express = excluded.is_express,
             data_json = excluded.data_json,
             updated_at = excluded.updated_at`
        )
        .bind(
          id,
          receiptNumber,
          branchId,
          cashierId,
          clientPhone,
          status,
          paymentStatus,
          totalAmount,
          isExpress,
          createdAt,
          JSON.stringify(payload),
          nowIso
        )
        .run();
      return { ok: true, record: payload };
    }

    case 'inventoryItems': {
      const branchId = asString(payload.branchId, '', 128).trim();
      const nameEn = asString(payload.nameEn, '', 150).trim();
      const nameAr = asString(payload.nameAr, '', 150).trim();
      if (!branchId || !nameEn || !nameAr) {
        return { ok: false, error: 'branchId, nameEn, and nameAr are required', status: 400 };
      }
      const quantity = asNumber(payload.quantity, 0, 0);
      const reorderThreshold = asNumber(payload.reorderThreshold, 0, 0);
      const lastUpdated = asString(payload.lastUpdated, nowIso.slice(0, 10), 50);
      payload.quantity = quantity;
      payload.reorderThreshold = reorderThreshold;
      payload.lastUpdated = lastUpdated;
      await db
        .prepare(
          `INSERT INTO inventory_items (id, branch_id, name_en, name_ar, quantity, reorder_threshold, last_updated, data_json)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             branch_id = excluded.branch_id,
             name_en = excluded.name_en,
             name_ar = excluded.name_ar,
             quantity = excluded.quantity,
             reorder_threshold = excluded.reorder_threshold,
             last_updated = excluded.last_updated,
             data_json = excluded.data_json`
        )
        .bind(id, branchId, nameEn, nameAr, quantity, reorderThreshold, lastUpdated, JSON.stringify(payload))
        .run();
      return { ok: true, record: payload };
    }

    case 'promoCodes': {
      const code = asString(payload.code, '', 50).trim().toUpperCase();
      const type = asString(payload.type, '', 20);
      if (!code || !['percentage', 'fixed'].includes(type)) {
        return { ok: false, error: 'Valid promo code and type are required', status: 400 };
      }
      const companyId = payload.companyId ? asString(payload.companyId, '', 128) : null;
      const value = asNumber(payload.value, 0, 0);
      const usageCount = Math.floor(asNumber(payload.usageCount, 0, 0));
      const isActive = payload.isActive === false ? 0 : 1;
      const createdAt = asString(payload.createdAt, nowIso.slice(0, 10), 50);
      payload.code = code;
      payload.value = value;
      payload.usageCount = usageCount;
      payload.createdAt = createdAt;
      await db
        .prepare(
          `INSERT INTO promo_codes (id, code, company_id, type, value, usage_count, is_active, created_at, data_json)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             code = excluded.code,
             company_id = excluded.company_id,
             type = excluded.type,
             value = excluded.value,
             usage_count = excluded.usage_count,
             is_active = excluded.is_active,
             data_json = excluded.data_json`
        )
        .bind(id, code, companyId, type, value, usageCount, isActive, createdAt, JSON.stringify(payload))
        .run();
      return { ok: true, record: payload };
    }

    case 'clientProfiles': {
      const name = asString(payload.name, '', 150).trim();
      const phone = asString(payload.phone, '', 50).trim();
      if (!name || !phone) return { ok: false, error: 'name and phone are required', status: 400 };
      const companyId = payload.companyId ? asString(payload.companyId, '', 128) : null;
      const branchId = payload.branchId ? asString(payload.branchId, '', 128) : null;
      const discountPercent = Math.min(100, asNumber(payload.discountPercent, 0, 0));
      const createdAt = asString(payload.createdAt, nowIso.slice(0, 10), 50);
      payload.discountPercent = discountPercent;
      payload.createdAt = createdAt;
      await db
        .prepare(
          `INSERT INTO client_profiles (id, company_id, branch_id, name, phone, discount_percent, created_at, data_json)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             company_id = excluded.company_id,
             branch_id = excluded.branch_id,
             name = excluded.name,
             phone = excluded.phone,
             discount_percent = excluded.discount_percent,
             data_json = excluded.data_json`
        )
        .bind(id, companyId, branchId, name, phone, discountPercent, createdAt, JSON.stringify(payload))
        .run();
      return { ok: true, record: payload };
    }
  }
}

async function deleteRecord(db: D1Database, collection: CollectionKey, id: string): Promise<void> {
  switch (collection) {
    case 'companies':
      await db.prepare('DELETE FROM companies WHERE id = ?').bind(id).run();
      return;
    case 'branches':
      await db.prepare('DELETE FROM branches WHERE id = ?').bind(id).run();
      return;
    case 'users':
      await db.batch([
        db.prepare('DELETE FROM sessions WHERE user_id = ?').bind(id),
        db.prepare('DELETE FROM users WHERE id = ?').bind(id),
      ]);
      return;
    case 'serviceItems':
      await db.prepare('DELETE FROM service_items WHERE id = ?').bind(id).run();
      return;
    case 'orders':
      await db.prepare('DELETE FROM orders WHERE id = ?').bind(id).run();
      return;
    case 'inventoryItems':
      await db.prepare('DELETE FROM inventory_items WHERE id = ?').bind(id).run();
      return;
    case 'promoCodes':
      await db.prepare('DELETE FROM promo_codes WHERE id = ?').bind(id).run();
      return;
    case 'clientProfiles':
      await db.prepare('DELETE FROM client_profiles WHERE id = ?').bind(id).run();
      return;
  }
}

// --- API Router ---

async function handleApi(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method.toUpperCase();

  try {
    // 1. Health & first-run setup status (public, no sensitive data)
    if (path === '/api/health' && method === 'GET') {
      const countRow = await env.DB.prepare('SELECT COUNT(*) as count FROM users').first<{ count: number }>();
      const userCount = Number(countRow?.count || 0);
      return json({ ok: true, backend: 'd1', needsSetup: userCount === 0 });
    }

    // 2. First-run atomic owner setup (locked once any user exists in D1)
    if (path === '/api/auth/setup' && method === 'POST') {
      const body = await readJsonBody(request);
      if (!body) return errorJson('Invalid request body', 400);

      const username = asString(body.username, '', 100).trim().toLowerCase();
      const name = asString(body.name, '', 150).trim();
      const email = body.email ? asString(body.email, '', 150).trim().toLowerCase() || null : null;
      const phone = asString(body.phone, '', 50).trim();
      const password = typeof body.password === 'string' ? body.password.trim() : '';

      if (!username || !name || password.length < 6) {
        return errorJson('Username, name, and a password of at least 6 characters are required', 400);
      }

      const id = 'owner-' + Date.now();
      const createdAt = new Date().toISOString().slice(0, 10);
      const nowIso = new Date().toISOString();
      const passwordHash = await hashPassword(password);

      const userRecord: SafeUser = {
        id,
        username,
        name,
        ...(email ? { email } : {}),
        phone,
        role: 'owner',
        isBlocked: false,
        createdAt,
      };

      const insertRes = await env.DB.prepare(
        `INSERT INTO users (id, username, email, phone, name, role, password_hash, company_id, is_blocked, data_json, created_at, updated_at)
         SELECT ?, ?, ?, ?, ?, 'owner', ?, NULL, 0, ?, ?, ?
         WHERE NOT EXISTS (SELECT 1 FROM users)`
      )
        .bind(id, username, email, phone, name, passwordHash, JSON.stringify(userRecord), createdAt, nowIso)
        .run();

      if ((insertRes.meta?.changes || 0) === 0) {
        return errorJson('Initial owner account has already been set up', 409);
      }

      const token = await createSession(env.DB, id);
      return json({ ok: true, token, user: userRecord }, 201);
    }

    // 3. Login (username, email, phone, or ID + password verified against PBKDF2 hash)
    if (path === '/api/auth/login' && method === 'POST') {
      const body = await readJsonBody(request);
      if (!body) return errorJson('Invalid request body', 400);

      const identifier = asString(body.identifier, '', 150).trim().toLowerCase();
      const password = typeof body.password === 'string' ? body.password.trim() : '';
      if (!identifier || !password) {
        return errorJson('Identifier and password are required', 400);
      }

      let row = await env.DB.prepare(
        `SELECT id, password_hash, is_blocked, data_json
         FROM users
         WHERE lower(username) = ? OR lower(email) = ? OR lower(id) = ?
         LIMIT 1`
      )
        .bind(identifier, identifier, identifier)
        .first<{ id: string; password_hash: string; is_blocked: number; data_json: string }>();

      if (!row) {
        // Fallback match by normalized phone digits
        const digits = normalizePhone(identifier);
        if (digits.length >= 6) {
          const allPhones = await env.DB.prepare(
            'SELECT id, phone, password_hash, is_blocked, data_json FROM users'
          ).all<{ id: string; phone: string; password_hash: string; is_blocked: number; data_json: string }>();
          row =
            (allPhones.results || []).find((u) => {
              const p = normalizePhone(u.phone || '');
              return p && (p === digits || p.endsWith(digits));
            }) || null;
        }
      }

      if (!row) {
        return errorJson('Invalid username or password', 401);
      }
      if (row.is_blocked === 1) {
        return errorJson('This account is deactivated or blocked', 403);
      }

      const valid = await verifyPassword(password, row.password_hash);
      if (!valid) {
        return errorJson('Invalid username or password', 401);
      }

      const user = sanitizeUser(row.data_json);
      const token = await createSession(env.DB, row.id);
      return json({ ok: true, token, user });
    }

    // 4. Logout
    if (path === '/api/auth/logout' && method === 'POST') {
      const token = extractBearerToken(request);
      if (token) {
        const tokenHash = await sha256Hex(token);
        await env.DB.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(tokenHash).run();
      }
      return json({ ok: true });
    }

    // --- All routes below require a valid authenticated session ---
    const user = await getAuthenticatedUser(request, env.DB);
    if (!user) {
      return errorJson('Authentication required', 401);
    }

    if (path === '/api/auth/me' && method === 'GET') {
      return json({ ok: true, user });
    }

    if (path === '/api/bootstrap' && method === 'GET') {
      const data = await loadBootstrapData(env.DB, user);
      return json({ ok: true, user, ...data });
    }

    // 5. Tax Settings
    if (path === '/api/settings/taxSettings' && method === 'PUT') {
      if (user.role !== 'owner') {
        return errorJson('Only owners can update global tax settings', 403);
      }
      const body = await readJsonBody(request);
      if (!body) return errorJson('Invalid request body', 400);
      const settings = {
        isVatEnabled: body.isVatEnabled !== false,
        vatPercentage: Math.min(100, asNumber(body.vatPercentage, 5, 0)),
        vatNumber: asString(body.vatNumber, '', 100),
        taxInclusive: body.taxInclusive === true,
        customReceiptNote: asString(body.customReceiptNote, '', 500),
      };
      await env.DB.prepare(
        `INSERT INTO settings (key, data_json, updated_at)
         VALUES ('taxSettings', ?, ?)
         ON CONFLICT(key) DO UPDATE SET data_json = excluded.data_json, updated_at = excluded.updated_at`
      )
        .bind(JSON.stringify(settings), new Date().toISOString())
        .run();
      return json({ ok: true, settings });
    }

    // 6. Optional initial catalog/data seeding (Owner only)
    if (path === '/api/seed' && method === 'POST') {
      if (user.role !== 'owner') {
        return errorJson('Only owners can seed initial data', 403);
      }
      const body = await readJsonBody(request);
      if (!body) return errorJson('Invalid request body', 400);

      const collections: CollectionKey[] = [
        'companies',
        'branches',
        'serviceItems',
        'orders',
        'inventoryItems',
        'promoCodes',
        'clientProfiles',
      ];
      for (const col of collections) {
        const items = body[col];
        if (!Array.isArray(items)) continue;
        for (const item of items.slice(0, 200)) {
          if (item && typeof item === 'object' && !Array.isArray(item)) {
            const obj = item as Record<string, unknown>;
            const id = asString(obj.id, '', 128);
            if (isValidId(id)) {
              await upsertRecord(env.DB, col, id, obj);
            }
          }
        }
      }
      if (body.taxSettings && typeof body.taxSettings === 'object' && !Array.isArray(body.taxSettings)) {
        const t = body.taxSettings as Record<string, unknown>;
        const settings = {
          isVatEnabled: t.isVatEnabled !== false,
          vatPercentage: Math.min(100, asNumber(t.vatPercentage, 5, 0)),
          vatNumber: asString(t.vatNumber, '', 100),
          taxInclusive: t.taxInclusive === true,
          customReceiptNote: asString(t.customReceiptNote, '', 500),
        };
        await env.DB.prepare(
          `INSERT INTO settings (key, data_json, updated_at)
           VALUES ('taxSettings', ?, ?)
           ON CONFLICT(key) DO UPDATE SET data_json = excluded.data_json, updated_at = excluded.updated_at`
        )
          .bind(JSON.stringify(settings), new Date().toISOString())
          .run();
      }
      return json({ ok: true });
    }

    // 7. Collection item PUT / DELETE routes: /api/:collection/:id
    const match = path.match(/^\/api\/([a-zA-Z]+)\/([^/]+)$/);
    if (match) {
      const collectionRaw = match[1] as CollectionKey;
      const id = decodeURIComponent(match[2]);
      if (!ALLOWED_COLLECTIONS.has(collectionRaw) || !isValidId(id)) {
        return errorJson('Invalid resource path', 400);
      }

      const existingRecord = await readExisting(env.DB, collectionRaw, id);

      if (method === 'PUT') {
        const body = await readJsonBody(request);
        if (!body) return errorJson('Invalid request body', 400);
        if (!canMutateCollection(user, collectionRaw, 'PUT', body, existingRecord)) {
          return errorJson('Insufficient permissions', 403);
        }
        const res = await upsertRecord(env.DB, collectionRaw, id, body);
        if ('error' in res) return errorJson(res.error, res.status);
        return json({ ok: true, record: res.record });
      }

      if (method === 'DELETE') {
        if (!canMutateCollection(user, collectionRaw, 'DELETE', null, existingRecord)) {
          return errorJson('Insufficient permissions', 403);
        }
        await deleteRecord(env.DB, collectionRaw, id);
        return json({ ok: true });
      }
    }

    return errorJson('Not found', 404);
  } catch (err) {
    console.error('Worker D1 error:', err);
    const msg = err instanceof Error ? err.message : 'Internal server error';
    if (msg.includes('UNIQUE constraint failed')) {
      return errorJson('A record with that unique value already exists', 409);
    }
    return errorJson('Database operation failed', 500);
  }
}

export default {
  async fetch(request: Request, env: Env, _ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/api/')) {
      return handleApi(request, env);
    }
    return (await env.ASSETS.fetch(request as unknown as Parameters<Fetcher['fetch']>[0])) as unknown as Response;
  },
};
