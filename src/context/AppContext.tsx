import React, { createContext, useContext, useState, useEffect } from 'react';
import {
  Language,
  User,
  Branch,
  CompanyProfile,
  ServiceItem,
  Order,
  InventoryItem,
  UserRole,
  OrderStatus,
  PaymentMethod,
  AdminPermissions,
  CashierPermissions,
  PromoCode,
  ClientProfile,
  TaxSettings,
  BrandTheme,
} from '../types';
import {
  initialCompanies,
  initialBranches,
  initialUsers,
  initialServiceItems,
  initialOrders,
  initialInventory,
  initialPromoCodes,
  initialClientProfiles,
} from '../mockData';
import {
  checkD1Health,
  d1Bootstrap,
  d1DeleteRecord,
  d1Login,
  d1Logout,
  d1PutRecord,
  d1SaveTaxSettings,
  d1SeedInitialData,
  d1SetupOwner,
  setD1SessionToken,
} from '../lib/d1Client';
import {
  SUPPORTED_CURRENCIES,
  DEFAULT_CURRENCY,
  getCurrencyInfo,
  getCurrencySymbol,
  formatCurrency,
  resolveUserCurrency,
  isUserAssignedToCompany,
} from '../utils/currency';

interface AppContextType {
  language: Language;
  setLanguage: (lang: Language) => void;
  currentUser: User | null;
  setCurrentUserRole: (role: UserRole) => void;
  loginWithUsernameAndPassword: (username: string, password?: string) => Promise<{ success: boolean; error?: string }>;
  setupInitialOwner: (payload: {
    username: string;
    name: string;
    email?: string;
    phone?: string;
    password: string;
  }) => Promise<{ success: boolean; error?: string }>;
  d1Active: boolean;
  d1NeedsSetup: boolean;
  logoutUser: () => void;
  activeCurrency: string;
  activeCurrencySymbol: string;
  formatPrice: (amount: number | undefined | null, customCurrency?: string) => string;
  activeBranchId: string;
  setActiveBranchId: (branchId: string) => void;
  activeBranchIds: string[];
  setActiveBranchIds: (branchIds: string[]) => void;
  toggleActiveBranchId: (branchId: string) => void;
  selectAllActiveBranches: () => void;
  clearActiveBranches: () => void;
  users: User[];
  companies: CompanyProfile[];
  branches: Branch[];
  userBranches: Branch[];
  serviceItems: ServiceItem[];
  orders: Order[];
  inventory: InventoryItem[];
  promoCodes: PromoCode[];
  clientProfiles: ClientProfile[];

  // Order Actions
  createOrder: (order: Omit<Order, 'id' | 'receiptNumber' | 'createdAt'>) => Order;
  updateOrderStatus: (orderId: string, status: OrderStatus) => void;
  processPaymentAndHandover: (
    orderId: string,
    paymentMethod: PaymentMethod,
    updates?: {
      appliedPromoCode?: string;
      discountAmount?: number;
      taxAmount?: number;
      totalAmount?: number;
    }
  ) => void;
  markWhatsAppSent: (orderId: string) => void;
  cancelOrder: (orderId: string) => void;

  // Promo Code Actions
  createPromoCode: (promo: Omit<PromoCode, 'id' | 'usageCount' | 'createdAt'>) => PromoCode;
  updatePromoCode: (promo: PromoCode) => void;
  deletePromoCode: (promoId: string) => void;
  togglePromoCodeStatus: (promoId: string) => void;

  // Client Profile & Specific Discount Actions
  createOrUpdateClientProfile: (clientData: Omit<ClientProfile, 'id' | 'createdAt'> & { id?: string }) => ClientProfile;
  saveClientProfile?: (clientData: Omit<ClientProfile, 'id' | 'createdAt'> & { id?: string }) => ClientProfile;
  deleteClientProfile: (clientId: string) => void;

  // User & Access Actions
  createUser: (user: Omit<User, 'id' | 'createdAt' | 'isBlocked'>) => void;
  updateUser: (user: User) => void;
  deleteUser: (userId: string) => void;
  toggleUserBlock: (userId: string) => void;
  updateAdminPermissions: (userId: string, permissions: AdminPermissions) => void;
  updateAdminBranchLimit?: (userId: string, limit: number | undefined) => void;
  updateCashierPermissions: (userId: string, permissions: CashierPermissions) => void;

  // Company Profile Actions
  createCompanyProfile: (company: Omit<CompanyProfile, 'id' | 'createdAt'>) => CompanyProfile;
  updateCompanyProfile: (company: CompanyProfile) => void;
  assignCompanyToAdmin: (companyId: string, adminId: string | undefined) => void;
  deleteCompanyProfile: (companyId: string) => void;

  // Branch Actions
  createBranch: (branch: Omit<Branch, 'id' | 'isActive'>) => void;
  updateBranch: (branch: Branch) => void;
  deleteBranch: (branchId: string) => void;
  selectedBranchId?: string;

  // Catalog Actions
  addServiceItem: (item: Omit<ServiceItem, 'id' | 'isActive'>) => void;
  createServiceItem?: (item: Omit<ServiceItem, 'id' | 'isActive'>) => void;
  updateServiceItem: (item: ServiceItem) => void;
  deleteServiceItem: (itemId: string) => void;

  // Inventory Actions
  updateInventoryQty: (inventoryId: string, delta: number) => void;
  updateInventoryQuantity?: (inventoryId: string, delta: number) => void;
  addInventoryItem: (item: Omit<InventoryItem, 'id' | 'lastUpdated'>) => void;
  createInventoryItem?: (item: Omit<InventoryItem, 'id' | 'lastUpdated'>) => void;
  deleteInventoryItem?: (itemId: string) => void;
  
  // Tax & VAT Settings
  taxSettings: TaxSettings;
  updateTaxSettings: (newSettings: Partial<TaxSettings>) => void;

  // Theme & Profile Branding
  activeBranding: BrandTheme;
  updateAdminBranding: (branding: Partial<BrandTheme> & { adminId?: string }) => void;

  // Reset Data Demo
  resetToDefaults: () => void;
}

const AppContext = createContext<AppContextType | undefined>(undefined);

const LOCAL_STORAGE_KEY_PREFIX = 'laundry_pos_v1_';

/**
 * Returns strictly the branches assigned to a given user based on role and assignments.
 * - Owner: All branches in system.
 * - Admin: Only branches in user.branchIds OR (if none) branches belonging to user.companyId OR branches created by this admin.
 * - Cashier: Only branches in user.branchIds.
 */
export const getUserAssignedBranches = (user: User | null | undefined, allBranches: Branch[]): Branch[] => {
  if (!user) return [];
  if (user.role === 'owner') return allBranches;

  if (user.role === 'admin') {
    // 1. If admin has explicit assigned branchIds
    if (user.branchIds && user.branchIds.length > 0) {
      return allBranches.filter(
        (b) => user.branchIds!.includes(b.id) || (b.createdBy && b.createdBy === user.id)
      );
    }
    // 2. If admin has companyId assigned and no specific branchIds override
    if (user.companyId) {
      return allBranches.filter(
        (b) => b.companyId === user.companyId || (b.createdBy && b.createdBy === user.id)
      );
    }
    // 3. If neither companyId nor branchIds is set, only branches created by this admin
    return allBranches.filter((b) => b.createdBy && b.createdBy === user.id);
  }

  if (user.role === 'cashier') {
    if (user.branchIds && user.branchIds.length > 0) {
      return allBranches.filter((b) => user.branchIds!.includes(b.id));
    }
    return [];
  }

  return [];
};

export const AppProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  // 1. Language state
  const [language, setLanguageState] = useState<Language>(() => {
    const saved = localStorage.getItem(LOCAL_STORAGE_KEY_PREFIX + 'lang');
    return (saved as Language) || 'ar'; // Default to Arabic for Middle East laundry standard
  });

  const setLanguage = (lang: Language) => {
    setLanguageState(lang);
    localStorage.setItem(LOCAL_STORAGE_KEY_PREFIX + 'lang', lang);
  };

  useEffect(() => {
    document.documentElement.dir = language === 'ar' ? 'rtl' : 'ltr';
    document.documentElement.lang = language;
  }, [language]);

  // 2. Users state
  const [users, setUsers] = useState<User[]>(() => {
    const saved = localStorage.getItem(LOCAL_STORAGE_KEY_PREFIX + 'users');
    if (!saved) return initialUsers;
    try {
      const parsed = JSON.parse(saved) as User[];
      if (!Array.isArray(parsed) || parsed.length === 0) return initialUsers;
      return parsed.map((u) => ({
        ...u,
        username: u.username || u.id || (u.name ? u.name.toLowerCase().replace(/\s+/g, '') : 'user'),
        password: u.password || 'password123',
      }));
    } catch {
      return initialUsers;
    }
  });

  // Current logged in user (defaults to null so starting page is login page)
  const [currentUser, setCurrentUser] = useState<User | null>(null);
  const [d1Active, setD1Active] = useState<boolean>(false);
  const [d1NeedsSetup, setD1NeedsSetup] = useState<boolean>(false);

  useEffect(() => {
    let cancelled = false;
    checkD1Health().then((health) => {
      if (cancelled) return;
      if (health) {
        setD1Active(true);
        setD1NeedsSetup(health.needsSetup);
      } else {
        setD1Active(false);
        setD1NeedsSetup(false);
      }
    });
    return () => {
      cancelled = true;
    };
  }, []);

  // 2b. Companies state
  const [companies, setCompanies] = useState<CompanyProfile[]>(() => {
    const saved = localStorage.getItem(LOCAL_STORAGE_KEY_PREFIX + 'companies');
    if (!saved) return initialCompanies;
    try {
      const parsed = JSON.parse(saved) as CompanyProfile[];
      return Array.isArray(parsed) && parsed.length > 0 ? parsed : initialCompanies;
    } catch {
      return initialCompanies;
    }
  });

  // 3. Branches state
  const [branches, setBranches] = useState<Branch[]>(() => {
    const saved = localStorage.getItem(LOCAL_STORAGE_KEY_PREFIX + 'branches');
    if (!saved) return initialBranches;
    try {
      const parsed = JSON.parse(saved) as Branch[];
      return Array.isArray(parsed) && parsed.length > 0 ? parsed : initialBranches;
    } catch {
      return initialBranches;
    }
  });

  // Derived user branches (scoped strictly to current user)
  const userBranches = getUserAssignedBranches(currentUser, branches);

  // Active Branch & Multi-Branch Selection
  const [activeBranchIds, setActiveBranchIdsState] = useState<string[]>(() => {
    try {
      const saved = localStorage.getItem(LOCAL_STORAGE_KEY_PREFIX + 'active_branch_ids');
      if (saved) {
        const parsed = JSON.parse(saved);
        if (Array.isArray(parsed) && parsed.length > 0) return parsed;
      }
    } catch {
      // fallback
    }
    return initialBranches.map((b) => b.id);
  });

  const [activeBranchId, setActiveBranchIdState] = useState<string>(() => {
    return activeBranchIds[0] || branches[0]?.id || 'b1';
  });

  // Sync and clamp activeBranchIds whenever currentUser or branches change
  useEffect(() => {
    if (!currentUser) return;
    const assigned = getUserAssignedBranches(currentUser, branches);
    if (assigned.length === 0) return;

    const assignedIds = assigned.map((b) => b.id);
    const validSelected = activeBranchIds.filter((id) => assignedIds.includes(id));

    if (validSelected.length === 0) {
      // If none of current selections are in assigned branches, default to all assigned branches
      setActiveBranchIdsState(assignedIds);
      setActiveBranchIdState(assignedIds[0]);
      localStorage.setItem(LOCAL_STORAGE_KEY_PREFIX + 'active_branch_ids', JSON.stringify(assignedIds));
    } else if (validSelected.length !== activeBranchIds.length) {
      // If some selections belonged to another company/admin, clamp down to valid assigned ones
      setActiveBranchIdsState(validSelected);
      if (!validSelected.includes(activeBranchId)) {
        setActiveBranchIdState(validSelected[0]);
      }
      localStorage.setItem(LOCAL_STORAGE_KEY_PREFIX + 'active_branch_ids', JSON.stringify(validSelected));
    }
  }, [currentUser, branches]);

  const setCurrentUserRole = (role: UserRole) => {
    // Role switching requires logging out first or having matching authenticated role
    if (currentUser && currentUser.role !== role) {
      console.warn("Unauthorized role switch attempt prevented. Please log out to switch accounts.");
      return;
    }
    const matched = users.find((u) => u.role === role && !u.isBlocked);
    if (matched) {
      setCurrentUser(matched);
      const assigned = getUserAssignedBranches(matched, branches);
      const assignedIds = assigned.map((b) => b.id);
      if (assignedIds.length > 0) {
        setActiveBranchIdsState(assignedIds);
        setActiveBranchIdState(assignedIds[0]);
        localStorage.setItem(LOCAL_STORAGE_KEY_PREFIX + 'active_branch_ids', JSON.stringify(assignedIds));
      }
    }
  };

  const applyBootstrapFromD1 = (data: Awaited<ReturnType<typeof d1Bootstrap>>) => {
    if (Array.isArray(data.companies)) setCompanies(data.companies);
    if (Array.isArray(data.branches)) setBranches(data.branches);
    if (Array.isArray(data.users)) {
      setUsers(data.users);
    }
    if (Array.isArray(data.serviceItems)) setServiceItems(data.serviceItems);
    if (Array.isArray(data.orders)) setOrders(data.orders);
    if (Array.isArray(data.inventoryItems)) setInventory(data.inventoryItems);
    if (Array.isArray(data.promoCodes)) setPromoCodes(data.promoCodes);
    if (Array.isArray(data.clientProfiles)) setClientProfiles(data.clientProfiles);
    if (data.taxSettings) {
      setTaxSettings((prev) => ({ ...prev, ...data.taxSettings }));
    }
  };

  const loginWithUsernameAndPassword = async (
    identifier: string,
    password?: string
  ): Promise<{ success: boolean; error?: string }> => {
    const cleanId = (identifier || '').trim().toLowerCase();
    const cleanPass = (password || '').trim();

    if (!cleanId) {
      return {
        success: false,
        error: language === 'ar' ? 'الرجاء إدخال اسم المستخدم أو البريد الإلكتروني' : 'Please enter username or email',
      };
    }

    if (!cleanPass) {
      return {
        success: false,
        error: language === 'ar' ? 'الرجاء إدخال كلمة المرور' : 'Please enter password',
      };
    }

    // Cloudflare D1 Worker authentication path
    if (d1Active) {
      try {
        const res = await d1Login(cleanId, cleanPass);
        setD1SessionToken(res.token);
        const bootstrap = await d1Bootstrap();
        applyBootstrapFromD1(bootstrap);
        setCurrentUser(bootstrap.user || res.user);
        const assigned = getUserAssignedBranches(bootstrap.user || res.user, bootstrap.branches || []);
        const assignedIds = assigned.map((b) => b.id);
        if (assignedIds.length > 0) {
          setActiveBranchIdsState(assignedIds);
          setActiveBranchIdState(assignedIds[0]);
          localStorage.setItem(LOCAL_STORAGE_KEY_PREFIX + 'active_branch_ids', JSON.stringify(assignedIds));
        }
        return { success: true };
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Login failed';
        return { success: false, error: msg };
      }
    }

    // Local preview fallback (used when no D1 Worker is attached to Vite dev server)
    const matched = users.find((u) => {
      const uName = (u.username || '').trim().toLowerCase();
      const uEmail = (u.email || '').trim().toLowerCase();
      const uPhone = (u.phone || '').replace(/[\s\-\+\(\)]/g, '');
      const cleanPhone = cleanId.replace(/[\s\-\+\(\)]/g, '');
      const uId = (u.id || '').trim().toLowerCase();

      return (
        uName === cleanId ||
        (uEmail && uEmail === cleanId) ||
        (cleanPhone && uPhone && (uPhone === cleanPhone || uPhone.endsWith(cleanPhone))) ||
        uId === cleanId
      );
    });

    if (!matched) {
      return {
        success: false,
        error: language === 'ar'
          ? 'اسم المستخدم أو البريد الإلكتروني غير مسجل بالنظام'
          : 'Username or email not registered in system',
      };
    }

    if (matched.isBlocked) {
      return {
        success: false,
        error: language === 'ar' ? 'هذا الحساب معطل أو محظور' : 'This account is deactivated or blocked',
      };
    }

    const expectedPassword = (matched.password || 'password123').trim();
    if (cleanPass !== expectedPassword) {
      return {
        success: false,
        error: language === 'ar' ? 'كلمة المرور غير صحيحة' : 'Incorrect password',
      };
    }

    setCurrentUser(matched);
    const assigned = getUserAssignedBranches(matched, branches);
    const assignedIds = assigned.map((b) => b.id);
    if (assignedIds.length > 0) {
      setActiveBranchIdsState(assignedIds);
      setActiveBranchIdState(assignedIds[0]);
      localStorage.setItem(LOCAL_STORAGE_KEY_PREFIX + 'active_branch_ids', JSON.stringify(assignedIds));
    }
    return { success: true };
  };

  const setupInitialOwner = async (payload: {
    username: string;
    name: string;
    email?: string;
    phone?: string;
    password: string;
  }): Promise<{ success: boolean; error?: string }> => {
    try {
      const res = await d1SetupOwner(payload);
      setD1SessionToken(res.token);
      setD1NeedsSetup(false);

      // Seed initial catalog, companies, branches, inventory, promos, and tax settings
      // into the freshly claimed D1 database so the POS is immediately usable.
      await d1SeedInitialData({
        companies: initialCompanies,
        branches: initialBranches,
        serviceItems: initialServiceItems,
        orders: initialOrders,
        inventoryItems: initialInventory,
        promoCodes: initialPromoCodes,
        clientProfiles: initialClientProfiles,
        taxSettings,
      });

      const bootstrap = await d1Bootstrap();
      applyBootstrapFromD1(bootstrap);
      setCurrentUser(bootstrap.user || res.user);
      const assigned = getUserAssignedBranches(bootstrap.user || res.user, bootstrap.branches || []);
      const assignedIds = assigned.map((b) => b.id);
      if (assignedIds.length > 0) {
        setActiveBranchIdsState(assignedIds);
        setActiveBranchIdState(assignedIds[0]);
        localStorage.setItem(LOCAL_STORAGE_KEY_PREFIX + 'active_branch_ids', JSON.stringify(assignedIds));
      }
      return { success: true };
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Initial setup failed';
      return { success: false, error: msg };
    }
  };

  const logoutUser = () => {
    setCurrentUser(null);
    if (d1Active) {
      d1Logout().catch(() => {});
    }
  };

  const setActiveBranchId = (branchId: string) => {
    setActiveBranchIdState(branchId);
    if (!activeBranchIds.includes(branchId)) {
      const next = [...activeBranchIds, branchId];
      setActiveBranchIdsState(next);
      localStorage.setItem(LOCAL_STORAGE_KEY_PREFIX + 'active_branch_ids', JSON.stringify(next));
    }
  };

  const setActiveBranchIds = (branchIds: string[]) => {
    const assigned = getUserAssignedBranches(currentUser, branches);
    const validIds = branchIds.filter((id) => assigned.some((b) => b.id === id));
    const next = validIds.length > 0 ? validIds : (assigned[0] ? [assigned[0].id] : []);
    setActiveBranchIdsState(next);
    localStorage.setItem(LOCAL_STORAGE_KEY_PREFIX + 'active_branch_ids', JSON.stringify(next));
    if (!next.includes(activeBranchId)) {
      setActiveBranchIdState(next[0] || 'b1');
    }
  };

  const toggleActiveBranchId = (branchId: string) => {
    if (activeBranchIds.includes(branchId)) {
      if (activeBranchIds.length === 1) {
        return; // maintain at least one
      }
      const next = activeBranchIds.filter((id) => id !== branchId);
      setActiveBranchIdsState(next);
      localStorage.setItem(LOCAL_STORAGE_KEY_PREFIX + 'active_branch_ids', JSON.stringify(next));
      if (activeBranchId === branchId) {
        setActiveBranchIdState(next[0] || 'b1');
      }
    } else {
      const next = [...activeBranchIds, branchId];
      setActiveBranchIdsState(next);
      localStorage.setItem(LOCAL_STORAGE_KEY_PREFIX + 'active_branch_ids', JSON.stringify(next));
    }
  };

  const selectAllActiveBranches = () => {
    const assigned = getUserAssignedBranches(currentUser, branches);
    const allIds = assigned.map((b) => b.id);
    if (allIds.length > 0) {
      setActiveBranchIds(allIds);
    }
  };

  const clearActiveBranches = () => {
    const assigned = getUserAssignedBranches(currentUser, branches);
    if (assigned.length > 0) {
      setActiveBranchIds([assigned[0].id]);
    }
  };

  // 4. Service items catalog
  const [serviceItems, setServiceItems] = useState<ServiceItem[]>(() => {
    const saved = localStorage.getItem(LOCAL_STORAGE_KEY_PREFIX + 'serviceItems');
    if (!saved) return initialServiceItems;
    try {
      const parsed = JSON.parse(saved) as ServiceItem[];
      return parsed.map((item) => ({
        ...item,
        prices: {
          wash_iron: item.prices?.wash_iron ?? 0,
          dry_clean: item.prices?.dry_clean ?? 0,
          iron_only: item.prices?.iron_only ?? 0,
          urgent_wash: item.prices?.urgent_wash ?? (item.prices?.wash_iron ? item.prices.wash_iron * 1.5 : 1.5),
          urgent_iron: item.prices?.urgent_iron ?? (item.prices?.iron_only ? item.prices.iron_only * 1.5 : 0.8),
        },
      }));
    } catch {
      return initialServiceItems;
    }
  });

  // 5. Orders state
  const [orders, setOrders] = useState<Order[]>(() => {
    const saved = localStorage.getItem(LOCAL_STORAGE_KEY_PREFIX + 'orders');
    return saved ? JSON.parse(saved) : initialOrders;
  });

  // 6. Inventory state
  const [inventory, setInventory] = useState<InventoryItem[]>(() => {
    const saved = localStorage.getItem(LOCAL_STORAGE_KEY_PREFIX + 'inventory');
    return saved ? JSON.parse(saved) : initialInventory;
  });

  // 7. Promo Codes state
  const [promoCodes, setPromoCodes] = useState<PromoCode[]>(() => {
    const saved = localStorage.getItem(LOCAL_STORAGE_KEY_PREFIX + 'promoCodes');
    return saved ? JSON.parse(saved) : initialPromoCodes;
  });

  // 8. Client Profiles & Specific Discounts state
  const [clientProfiles, setClientProfiles] = useState<ClientProfile[]>(() => {
    const saved = localStorage.getItem(LOCAL_STORAGE_KEY_PREFIX + 'clientProfiles');
    return saved ? JSON.parse(saved) : initialClientProfiles;
  });

  // 9. Tax & VAT Settings state
  const [taxSettings, setTaxSettings] = useState<TaxSettings>(() => {
    const saved = localStorage.getItem(LOCAL_STORAGE_KEY_PREFIX + 'taxSettings');
    if (saved) {
      try {
        const parsed = JSON.parse(saved);
        return {
          isVatEnabled: parsed.isVatEnabled ?? true,
          vatPercentage: typeof parsed.vatPercentage === 'number' ? parsed.vatPercentage : 5,
          vatNumber: parsed.vatNumber || 'OM1100223344',
          taxInclusive: parsed.taxInclusive ?? false,
          customReceiptNote: parsed.customReceiptNote || '',
        };
      } catch {
        // fallback
      }
    }
    return {
      isVatEnabled: true,
      vatPercentage: 5,
      vatNumber: 'OM1100223344',
      taxInclusive: false,
      customReceiptNote: '',
    };
  });

  // Persist states to local storage
  useEffect(() => {
    localStorage.setItem(LOCAL_STORAGE_KEY_PREFIX + 'users', JSON.stringify(users));
  }, [users]);

  useEffect(() => {
    localStorage.setItem(LOCAL_STORAGE_KEY_PREFIX + 'companies', JSON.stringify(companies));
  }, [companies]);

  useEffect(() => {
    localStorage.setItem(LOCAL_STORAGE_KEY_PREFIX + 'branches', JSON.stringify(branches));
  }, [branches]);

  useEffect(() => {
    localStorage.setItem(LOCAL_STORAGE_KEY_PREFIX + 'serviceItems', JSON.stringify(serviceItems));
  }, [serviceItems]);

  useEffect(() => {
    localStorage.setItem(LOCAL_STORAGE_KEY_PREFIX + 'users', JSON.stringify(users));
  }, [users]);

  useEffect(() => {
    localStorage.setItem(LOCAL_STORAGE_KEY_PREFIX + 'companies', JSON.stringify(companies));
  }, [companies]);

  useEffect(() => {
    localStorage.setItem(LOCAL_STORAGE_KEY_PREFIX + 'branches', JSON.stringify(branches));
  }, [branches]);

  useEffect(() => {
    localStorage.setItem(LOCAL_STORAGE_KEY_PREFIX + 'orders', JSON.stringify(orders));
  }, [orders]);

  useEffect(() => {
    localStorage.setItem(LOCAL_STORAGE_KEY_PREFIX + 'inventory', JSON.stringify(inventory));
  }, [inventory]);

  useEffect(() => {
    localStorage.setItem(LOCAL_STORAGE_KEY_PREFIX + 'promoCodes', JSON.stringify(promoCodes));
  }, [promoCodes]);

  useEffect(() => {
    localStorage.setItem(LOCAL_STORAGE_KEY_PREFIX + 'clientProfiles', JSON.stringify(clientProfiles));
  }, [clientProfiles]);

  useEffect(() => {
    localStorage.setItem(LOCAL_STORAGE_KEY_PREFIX + 'taxSettings', JSON.stringify(taxSettings));
  }, [taxSettings]);

  // Helper to strip undefined values before saving to Cloudflare D1
  const cleanUndefined = <T,>(obj: T): T => {
    if (obj === null || obj === undefined || typeof obj !== 'object') {
      return obj;
    }
    if (Array.isArray(obj)) {
      return obj.map((item) => cleanUndefined(item)) as unknown as T;
    }
    const cleaned: Record<string, any> = {};
    for (const [key, value] of Object.entries(obj)) {
      if (value !== undefined) {
        cleaned[key] = cleanUndefined(value);
      }
    }
    return cleaned as T;
  };

  const persistD1Put = (
    collection: Parameters<typeof d1PutRecord>[0],
    record: { id: string }
  ) => {
    if (!d1Active) return;
    d1PutRecord(collection, cleanUndefined(record)).catch((err) => {
      console.error(`Cloudflare D1 write failed for ${collection}/${record.id}:`, err);
    });
  };

  const persistD1Delete = (
    collection: Parameters<typeof d1DeleteRecord>[0],
    id: string
  ) => {
    if (!d1Active) return;
    d1DeleteRecord(collection, id).catch((err) => {
      console.error(`Cloudflare D1 delete failed for ${collection}/${id}:`, err);
    });
  };

  // Cloudflare D1 Save Helpers (no-op when running on static Vite preview without Worker)
  const saveOrderToFirestore = (order: Order) => persistD1Put('orders', order);
  const saveUserToFirestore = (user: User) => persistD1Put('users', user);
  const deleteUserFromFirestore = (userId: string) => persistD1Delete('users', userId);
  const saveBranchToFirestore = (branch: Branch) => persistD1Put('branches', branch);
  const deleteBranchFromFirestore = (branchId: string) => persistD1Delete('branches', branchId);
  const saveCompanyToFirestore = (company: CompanyProfile) => persistD1Put('companies', company);
  const deleteCompanyFromFirestore = (companyId: string) => persistD1Delete('companies', companyId);
  const saveServiceItemToFirestore = (item: ServiceItem) => persistD1Put('serviceItems', item);
  const savePromoCodeToFirestore = (promo: PromoCode) => persistD1Put('promoCodes', promo);
  const deletePromoCodeFromFirestore = (promoId: string) => persistD1Delete('promoCodes', promoId);
  const saveClientProfileToFirestore = (client: ClientProfile) => persistD1Put('clientProfiles', client);
  const deleteClientProfileFromFirestore = (clientId: string) => persistD1Delete('clientProfiles', clientId);
  const saveInventoryItemToFirestore = (inv: InventoryItem) => persistD1Put('inventoryItems', inv);

  const saveTaxSettingsToFirestore = (settings: TaxSettings) => {
    if (!d1Active) return;
    d1SaveTaxSettings(cleanUndefined(settings)).catch((err) => {
      console.error('Cloudflare D1 write failed for settings/taxSettings:', err);
    });
  };

  const updateTaxSettings = (newSettings: Partial<TaxSettings>) => {
    setTaxSettings((prev) => {
      const updated: TaxSettings = {
        ...prev,
        ...newSettings,
      };
      saveTaxSettingsToFirestore(updated);
      return updated;
    });
  };

  const createOrder = (orderData: Omit<Order, 'id' | 'receiptNumber' | 'createdAt'>): Order => {
    const count = orders.length + 1005;
    const year = new Date().getFullYear();
    const receiptNumber = `INV-${year}-${count}`;
    const nowStr = new Date().toISOString().replace('T', ' ').substring(0, 16);

    const newOrder: Order = {
      ...orderData,
      id: 'ord-' + Date.now(),
      receiptNumber,
      createdAt: nowStr,
    };

    if (orderData.appliedPromoCode) {
      setPromoCodes((prev) =>
        prev.map((p) =>
          p.code.toUpperCase() === orderData.appliedPromoCode?.toUpperCase()
            ? { ...p, usageCount: p.usageCount + 1 }
            : p
        )
      );
    }

    setOrders((prev) => [newOrder, ...prev]);
    saveOrderToFirestore(newOrder);
    return newOrder;
  };

  const updateOrderStatus = (orderId: string, status: OrderStatus) => {
    setOrders((prev) =>
      prev.map((ord) => {
        if (ord.id === orderId) {
          const updated = { ...ord, status };
          saveOrderToFirestore(updated);
          return updated;
        }
        return ord;
      })
    );
  };

  const processPaymentAndHandover = (
    orderId: string,
    paymentMethod: PaymentMethod,
    updates?: {
      appliedPromoCode?: string;
      discountAmount?: number;
      taxAmount?: number;
      totalAmount?: number;
    }
  ) => {
    const nowStr = new Date().toISOString().replace('T', ' ').substring(0, 16);
    
    // Check if new promo code is applied
    const targetOrder = orders.find((o) => o.id === orderId);
    const isNewPromo = updates?.appliedPromoCode && updates.appliedPromoCode.trim() !== '' &&
      targetOrder?.appliedPromoCode?.toUpperCase() !== updates.appliedPromoCode.toUpperCase();

    setOrders((prev) =>
      prev.map((ord) => {
        if (ord.id === orderId) {
          const updated: Order = {
            ...ord,
            status: 'delivered',
            paymentStatus: 'paid',
            paymentMethod,
            deliveredAt: nowStr,
            ...(updates?.appliedPromoCode !== undefined ? { appliedPromoCode: updates.appliedPromoCode || undefined } : {}),
            ...(updates?.discountAmount !== undefined ? { discountAmount: updates.discountAmount } : {}),
            ...(updates?.taxAmount !== undefined ? { taxAmount: updates.taxAmount } : {}),
            ...(updates?.totalAmount !== undefined ? { totalAmount: updates.totalAmount } : {}),
          };
          saveOrderToFirestore(updated);
          return updated;
        }
        return ord;
      })
    );

    if (isNewPromo && updates?.appliedPromoCode) {
      setPromoCodes((prev) =>
        prev.map((p) => {
          if (p.code.toUpperCase() === updates.appliedPromoCode?.toUpperCase()) {
            const updatedPromo = { ...p, usageCount: (p.usageCount || 0) + 1 };
            savePromoCodeToFirestore(updatedPromo);
            return updatedPromo;
          }
          return p;
        })
      );
    }
  };

  const markWhatsAppSent = (orderId: string) => {
    setOrders((prev) =>
      prev.map((ord) =>
        ord.id === orderId ? { ...ord, whatsappNotificationSent: true } : ord
      )
    );
  };

  const cancelOrder = (orderId: string) => {
    setOrders((prev) =>
      prev.map((ord) =>
        ord.id === orderId ? { ...ord, status: 'cancelled' } : ord
      )
    );
  };

  const createUser = (userData: Omit<User, 'id' | 'createdAt' | 'isBlocked'>): User => {
    let userCurrency = userData.currency;
    let resolvedCompanyId = userData.companyId;
    let resolvedCompanyName = userData.companyName;

    // 1. If companyId is provided, resolve currency & companyName from it
    if (resolvedCompanyId) {
      const comp = companies.find((c) => c.id === resolvedCompanyId);
      if (comp) {
        if (comp.currency) userCurrency = comp.currency;
        if (!resolvedCompanyName) resolvedCompanyName = comp.nameEn;
      }
    }

    // 2. If created by an admin, inherit company & currency from creator
    if ((!userCurrency || !resolvedCompanyId) && userData.createdBy) {
      const creator = users.find((u) => u.id === userData.createdBy);
      if (creator) {
        if (!resolvedCompanyId && creator.companyId) {
          resolvedCompanyId = creator.companyId;
          resolvedCompanyName = creator.companyName;
        }
        if (!userCurrency) {
          userCurrency = resolveUserCurrency(creator, companies, users, branches);
        }
      }
    }

    // 3. If branches provided, inherit from branch company
    if ((!userCurrency || !resolvedCompanyId) && userData.branchIds && userData.branchIds.length > 0) {
      const branch = branches.find((b) => userData.branchIds?.includes(b.id));
      if (branch?.companyId) {
        const comp = companies.find((c) => c.id === branch.companyId);
        if (comp) {
          if (!resolvedCompanyId) resolvedCompanyId = comp.id;
          if (!resolvedCompanyName) resolvedCompanyName = comp.nameEn;
          if (!userCurrency) userCurrency = comp.currency;
        }
      }
    }

    if (!userCurrency && currentUser?.currency) {
      userCurrency = currentUser.currency;
    }
    if (!userCurrency) {
      userCurrency = DEFAULT_CURRENCY;
    }

    const newUser: User = {
      ...userData,
      companyId: resolvedCompanyId,
      companyName: resolvedCompanyName,
      currency: userCurrency,
      id: 'usr-' + Date.now(),
      createdBy: userData.createdBy || currentUser?.id,
      isBlocked: false,
      createdAt: new Date().toISOString().substring(0, 10),
    };
    setUsers((prev) => [...prev, newUser]);
    saveUserToFirestore(newUser);
    return newUser;
  };

  const updateUser = (updatedUser: User) => {
    let finalUser = { ...updatedUser };
    if (finalUser.companyId) {
      const comp = companies.find((c) => c.id === finalUser.companyId);
      if (comp?.currency) {
        finalUser.currency = comp.currency;
      }
      if (comp?.nameEn && !finalUser.companyName) {
        finalUser.companyName = comp.nameEn;
      }
    } else if (finalUser.branchIds && finalUser.branchIds.length > 0 && !finalUser.currency) {
      const branch = branches.find((b) => finalUser.branchIds?.includes(b.id));
      if (branch?.companyId) {
        const comp = companies.find((c) => c.id === branch.companyId);
        if (comp?.currency) {
          finalUser.currency = comp.currency;
          finalUser.companyId = comp.id;
          finalUser.companyName = comp.nameEn;
        }
      }
    }

    setUsers((prev) => {
      const updatedList = prev.map((u) => {
        if (u.id === finalUser.id) {
          return finalUser;
        }
        // If updating an admin with a company/currency, cascade to subordinate cashiers
        if (finalUser.role === 'admin' && (u.createdBy === finalUser.id || (finalUser.companyId && u.companyId === finalUser.companyId))) {
          const cascadedCashier = {
            ...u,
            companyId: finalUser.companyId || u.companyId,
            companyName: finalUser.companyName || u.companyName,
            currency: finalUser.currency || u.currency,
          };
          saveUserToFirestore(cascadedCashier);
          return cascadedCashier;
        }
        return u;
      });
      localStorage.setItem(LOCAL_STORAGE_KEY_PREFIX + 'users', JSON.stringify(updatedList));
      return updatedList;
    });

    setCurrentUser((prev) => {
      if (prev && prev.id === finalUser.id) {
        localStorage.setItem(LOCAL_STORAGE_KEY_PREFIX + 'currentUser', JSON.stringify(finalUser));
        return finalUser;
      }
      return prev;
    });
    saveUserToFirestore(finalUser);
  };

  const deleteUser = (userId: string) => {
    const targetUser = users.find((u) => u.id === userId);
    if (targetUser?.role === 'owner') {
      console.warn('Cannot delete the Superadmin Owner account');
      return;
    }

    // 1. Unassign from any company profile where this user was assignedAdminId
    setCompanies((prev) => {
      const updated = prev.map((comp) => {
        if (comp.assignedAdminId === userId) {
          const updatedComp = { ...comp, assignedAdminId: undefined };
          saveCompanyToFirestore(updatedComp);
          return updatedComp;
        }
        return comp;
      });
      localStorage.setItem(LOCAL_STORAGE_KEY_PREFIX + 'companies', JSON.stringify(updated));
      return updated;
    });

    // 2. Remove user from local state & storage
    setUsers((prev) => {
      const filtered = prev.filter((u) => u.id !== userId);
      localStorage.setItem(LOCAL_STORAGE_KEY_PREFIX + 'users', JSON.stringify(filtered));
      return filtered;
    });

    // 3. Delete from Firestore
    deleteUserFromFirestore(userId);
  };

  const toggleUserBlock = (userId: string) => {
    setUsers((prev) => {
      const updatedList = prev.map((u) => {
        if (u.id === userId) {
          const updated = { ...u, isBlocked: !u.isBlocked };
          saveUserToFirestore(updated);
          return updated;
        }
        return u;
      });
      localStorage.setItem(LOCAL_STORAGE_KEY_PREFIX + 'users', JSON.stringify(updatedList));
      return updatedList;
    });
  };

  const updateAdminPermissions = (userId: string, permissions: AdminPermissions) => {
    setUsers((prev) => {
      const updatedList = prev.map((u) => {
        if (u.id === userId) {
          const updated = { ...u, adminPermissions: permissions };
          saveUserToFirestore(updated);
          return updated;
        }
        return u;
      });
      localStorage.setItem(LOCAL_STORAGE_KEY_PREFIX + 'users', JSON.stringify(updatedList));
      return updatedList;
    });

    setCurrentUser((prev) => {
      if (prev && prev.id === userId) {
        const updated = { ...prev, adminPermissions: permissions };
        localStorage.setItem(LOCAL_STORAGE_KEY_PREFIX + 'currentUser', JSON.stringify(updated));
        return updated;
      }
      return prev;
    });
  };

  const updateAdminBranchLimit = (userId: string, limit: number | undefined) => {
    setUsers((prev) => {
      const updatedList = prev.map((u) => {
        if (u.id === userId) {
          const updated = { ...u, maxBranchesLimit: limit };
          saveUserToFirestore(updated);
          return updated;
        }
        return u;
      });
      localStorage.setItem(LOCAL_STORAGE_KEY_PREFIX + 'users', JSON.stringify(updatedList));
      return updatedList;
    });

    setCurrentUser((prev) => {
      if (prev && prev.id === userId) {
        const updated = { ...prev, maxBranchesLimit: limit };
        localStorage.setItem(LOCAL_STORAGE_KEY_PREFIX + 'currentUser', JSON.stringify(updated));
        return updated;
      }
      return prev;
    });
  };

  const updateCashierPermissions = (userId: string, permissions: CashierPermissions) => {
    setUsers((prev) => {
      const updatedList = prev.map((u) => {
        if (u.id === userId) {
          const updated = { ...u, cashierPermissions: permissions };
          saveUserToFirestore(updated);
          return updated;
        }
        return u;
      });
      localStorage.setItem(LOCAL_STORAGE_KEY_PREFIX + 'users', JSON.stringify(updatedList));
      return updatedList;
    });

    setCurrentUser((prev) => {
      if (prev && prev.id === userId) {
        const updated = { ...prev, cashierPermissions: permissions };
        localStorage.setItem(LOCAL_STORAGE_KEY_PREFIX + 'currentUser', JSON.stringify(updated));
        return updated;
      }
      return prev;
    });
  };

  // Company Profile Actions
  const createCompanyProfile = (companyData: Omit<CompanyProfile, 'id' | 'createdAt'>): CompanyProfile => {
    const currency = companyData.currency || DEFAULT_CURRENCY;
    const newCompany: CompanyProfile = {
      ...companyData,
      currency,
      id: 'comp-' + Date.now(),
      createdAt: new Date().toISOString().substring(0, 10),
    };
    setCompanies((prev) => [...prev, newCompany]);
    saveCompanyToFirestore(newCompany);

    // Sync currency & company details to all matching users (Assigned Admin & Subordinate Cashiers)
    const compBranchIds = branches.filter((b) => b.companyId === newCompany.id).map((b) => b.id);
    setUsers((prev) => {
      let changed = false;
      const updatedUsers = prev.map((u) => {
        const isAssigned = isUserAssignedToCompany(u, newCompany, prev, branches);
        if (isAssigned) {
          changed = true;
          const mergedBranchIds = compBranchIds.length > 0
            ? Array.from(new Set([...(u.branchIds || []), ...compBranchIds]))
            : u.branchIds;
          const updatedUser: User = {
            ...u,
            companyId: newCompany.id,
            companyName: newCompany.nameEn,
            currency,
            branchIds: mergedBranchIds,
          };
          saveUserToFirestore(updatedUser);
          return updatedUser;
        }
        return u;
      });
      if (changed) {
        localStorage.setItem(LOCAL_STORAGE_KEY_PREFIX + 'users', JSON.stringify(updatedUsers));
      }
      return updatedUsers;
    });

    setCurrentUser((prev) => {
      if (prev && isUserAssignedToCompany(prev, newCompany, users, branches)) {
        const updated: User = {
          ...prev,
          companyId: newCompany.id,
          companyName: newCompany.nameEn,
          currency,
        };
        localStorage.setItem(LOCAL_STORAGE_KEY_PREFIX + 'currentUser', JSON.stringify(updated));
        return updated;
      }
      return prev;
    });

    return newCompany;
  };

  const updateCompanyProfile = (companyData: CompanyProfile) => {
    const currency = companyData.currency || DEFAULT_CURRENCY;
    const cleanCompany: CompanyProfile = {
      ...companyData,
      currency,
    };

    setCompanies((prev) =>
      prev.map((c) => (c.id === cleanCompany.id ? cleanCompany : c))
    );
    saveCompanyToFirestore(cleanCompany);

    // Sync currency & company details to ALL users assigned to this company (Admins & Cashiers)
    const compBranchIds = branches.filter((b) => b.companyId === cleanCompany.id).map((b) => b.id);
    setUsers((prev) => {
      const updatedUsers = prev.map((u) => {
        const isAssigned = isUserAssignedToCompany(u, cleanCompany, prev, branches) ||
          u.companyId === cleanCompany.id ||
          cleanCompany.assignedAdminId === u.id ||
          (cleanCompany.assignedAdminId && u.createdBy === cleanCompany.assignedAdminId) ||
          (u.branchIds && u.branchIds.some((bId) => compBranchIds.includes(bId)));

        if (isAssigned) {
          const updatedUser: User = {
            ...u,
            companyId: cleanCompany.id,
            companyName: cleanCompany.nameEn,
            currency: currency,
          };
          saveUserToFirestore(updatedUser);
          return updatedUser;
        }
        return u;
      });
      localStorage.setItem(LOCAL_STORAGE_KEY_PREFIX + 'users', JSON.stringify(updatedUsers));
      return updatedUsers;
    });

    setCurrentUser((prev) => {
      if (prev) {
        const isAssigned = isUserAssignedToCompany(prev, cleanCompany, users, branches) ||
          prev.companyId === cleanCompany.id ||
          cleanCompany.assignedAdminId === prev.id ||
          (cleanCompany.assignedAdminId && prev.createdBy === cleanCompany.assignedAdminId) ||
          (prev.branchIds && prev.branchIds.some((bId) => compBranchIds.includes(bId)));

        if (isAssigned) {
          const updated: User = {
            ...prev,
            companyId: cleanCompany.id,
            companyName: cleanCompany.nameEn,
            currency: currency,
          };
          localStorage.setItem(LOCAL_STORAGE_KEY_PREFIX + 'currentUser', JSON.stringify(updated));
          return updated;
        }
      }
      return prev;
    });
  };

  const assignCompanyToAdmin = (companyId: string, adminId: string | undefined) => {
    setCompanies((prev) =>
      prev.map((c) => {
        if (c.id === companyId) {
          const updatedComp = { ...c, assignedAdminId: adminId };
          saveCompanyToFirestore(updatedComp);
          return updatedComp;
        }
        return c;
      })
    );

    const comp = companies.find((c) => c.id === companyId);
    if (!comp) return;
    const compCurrency = comp.currency || DEFAULT_CURRENCY;

    if (adminId) {
      const targetCompany = { ...comp, assignedAdminId: adminId };
      const companyBranchIds = branches.filter((b) => b.companyId === companyId).map((b) => b.id);
      
      setUsers((prev) => {
        const updatedUsers = prev.map((u) => {
          const isTargetAdmin = u.id === adminId;
          const isSubordinate = isUserAssignedToCompany(u, targetCompany, prev, branches);
          if (isTargetAdmin || isSubordinate) {
            const mergedBranchIds = isTargetAdmin
              ? Array.from(new Set([...(u.branchIds || []), ...companyBranchIds]))
              : u.branchIds;
            const updatedUser: User = {
              ...u,
              companyId,
              companyName: comp.nameEn,
              currency: compCurrency,
              branchIds: mergedBranchIds,
            };
            saveUserToFirestore(updatedUser);
            return updatedUser;
          }
          return u;
        });
        localStorage.setItem(LOCAL_STORAGE_KEY_PREFIX + 'users', JSON.stringify(updatedUsers));
        return updatedUsers;
      });

      setCurrentUser((prev) => {
        if (prev && (prev.id === adminId || isUserAssignedToCompany(prev, targetCompany, users, branches))) {
          const updated: User = {
            ...prev,
            companyId,
            companyName: comp.nameEn,
            currency: compCurrency,
          };
          localStorage.setItem(LOCAL_STORAGE_KEY_PREFIX + 'currentUser', JSON.stringify(updated));
          return updated;
        }
        return prev;
      });
    }
  };

  const deleteCompanyProfile = (companyId: string) => {
    // 1. Remove company from state and local storage
    setCompanies((prev) => {
      const filtered = prev.filter((c) => c.id !== companyId);
      localStorage.setItem(LOCAL_STORAGE_KEY_PREFIX + 'companies', JSON.stringify(filtered));
      return filtered;
    });

    // 2. Delete company from Firestore
    deleteCompanyFromFirestore(companyId);

    // 3. Clean up associated users
    setUsers((prev) => {
      const updated = prev.map((u) => {
        if (u.companyId === companyId) {
          const updatedUser = { ...u, companyId: undefined, companyName: undefined };
          saveUserToFirestore(updatedUser);
          return updatedUser;
        }
        return u;
      });
      localStorage.setItem(LOCAL_STORAGE_KEY_PREFIX + 'users', JSON.stringify(updated));
      return updated;
    });

    // 4. Clean up associated branches
    setBranches((prev) => {
      const updated = prev.map((b) => {
        if (b.companyId === companyId) {
          const updatedBranch = { ...b, companyId: undefined };
          saveBranchToFirestore(updatedBranch);
          return updatedBranch;
        }
        return b;
      });
      localStorage.setItem(LOCAL_STORAGE_KEY_PREFIX + 'branches', JSON.stringify(updated));
      return updated;
    });
  };

  const createBranch = (branchData: Omit<Branch, 'id' | 'isActive'>) => {
    const newId = 'b-' + Date.now();
    const resolvedCompanyId = branchData.companyId || (currentUser?.role === 'admin' ? currentUser.companyId : undefined);
    const newBranch: Branch = {
      ...branchData,
      id: newId,
      companyId: resolvedCompanyId,
      createdBy: branchData.createdBy || currentUser?.id,
      isActive: true,
    };
    setBranches((prev) => [...prev, newBranch]);
    saveBranchToFirestore(newBranch);

    if (currentUser?.role === 'admin') {
      const updatedAdmin: User = {
        ...currentUser,
        branchIds: Array.from(new Set([...(currentUser.branchIds || []), newId])),
      };
      setCurrentUser(updatedAdmin);
      setUsers((prevUsers) =>
        prevUsers.map((u) => (u.id === currentUser.id ? updatedAdmin : u))
      );
      saveUserToFirestore(updatedAdmin);
    }

    if (resolvedCompanyId) {
      const comp = companies.find((c) => c.id === resolvedCompanyId);
      if (comp && comp.assignedAdminId && comp.assignedAdminId !== currentUser?.id) {
        setUsers((prevUsers) =>
          prevUsers.map((u) => {
            if (u.id === comp.assignedAdminId) {
              const updatedUser = {
                ...u,
                branchIds: Array.from(new Set([...(u.branchIds || []), newId])),
              };
              saveUserToFirestore(updatedUser);
              return updatedUser;
            }
            return u;
          })
        );
      }
    }
  };

  const updateBranch = (branchData: Branch) => {
    setBranches((prev) =>
      prev.map((b) => (b.id === branchData.id ? branchData : b))
    );
    saveBranchToFirestore(branchData);
  };

  const deleteBranch = (branchId: string) => {
    setBranches((prev) => {
      const filtered = prev.filter((b) => b.id !== branchId);
      localStorage.setItem(LOCAL_STORAGE_KEY_PREFIX + 'branches', JSON.stringify(filtered));
      return filtered;
    });
    deleteBranchFromFirestore(branchId);

    // Clean up active branch selections
    setActiveBranchIdsState((prev) => {
      const next = prev.filter((id) => id !== branchId);
      const res = next.length > 0 ? next : (branches[0] ? [branches[0].id] : []);
      localStorage.setItem(LOCAL_STORAGE_KEY_PREFIX + 'active_branch_ids', JSON.stringify(res));
      return res;
    });

    // Clean up users assigned branchIds
    setUsers((prev) => {
      const updated = prev.map((u) => {
        if (u.branchIds && u.branchIds.includes(branchId)) {
          const nextUser = { ...u, branchIds: u.branchIds.filter((bId) => bId !== branchId) };
          saveUserToFirestore(nextUser);
          return nextUser;
        }
        return u;
      });
      localStorage.setItem(LOCAL_STORAGE_KEY_PREFIX + 'users', JSON.stringify(updated));
      return updated;
    });
  };

  const addServiceItem = (itemData: Omit<ServiceItem, 'id' | 'isActive'>) => {
    const newItem: ServiceItem = {
      ...itemData,
      id: 'item-' + Date.now(),
      isActive: true,
    };
    setServiceItems((prev) => [...prev, newItem]);
    saveServiceItemToFirestore(newItem);
  };

  const updateServiceItem = (itemData: ServiceItem) => {
    setServiceItems((prev) =>
      prev.map((item) => (item.id === itemData.id ? itemData : item))
    );
    saveServiceItemToFirestore(itemData);
  };

  const deleteServiceItem = (itemId: string) => {
    setServiceItems((prev) => prev.filter((i) => i.id !== itemId));
    persistD1Delete('serviceItems', itemId);
  };

  const updateInventoryQty = (inventoryId: string, delta: number) => {
    const today = new Date().toISOString().substring(0, 10);
    setInventory((prev) =>
      prev.map((inv) => {
        if (inv.id === inventoryId) {
          const updated = {
            ...inv,
            quantity: Math.max(0, inv.quantity + delta),
            lastUpdated: today,
          };
          saveInventoryItemToFirestore(updated);
          return updated;
        }
        return inv;
      })
    );
  };

  const addInventoryItem = (itemData: Omit<InventoryItem, 'id' | 'lastUpdated'>) => {
    const newItem: InventoryItem = {
      ...itemData,
      id: 'inv-' + Date.now(),
      lastUpdated: new Date().toISOString().substring(0, 10),
    };
    setInventory((prev) => [...prev, newItem]);
    saveInventoryItemToFirestore(newItem);
  };

  const deleteInventoryItem = (itemId: string) => {
    setInventory((prev) => prev.filter((inv) => inv.id !== itemId));
    persistD1Delete('inventoryItems', itemId);
  };

  // Promo Code Actions
  const createPromoCode = (promoData: Omit<PromoCode, 'id' | 'usageCount' | 'createdAt'>): PromoCode => {
    const newPromo: PromoCode = {
      ...promoData,
      id: 'promo-' + Date.now(),
      code: promoData.code.trim().toUpperCase(),
      usageCount: 0,
      createdAt: new Date().toISOString().substring(0, 10),
    };
    setPromoCodes((prev) => [newPromo, ...prev]);
    savePromoCodeToFirestore(newPromo);
    return newPromo;
  };

  const updatePromoCode = (promo: PromoCode) => {
    const updatedPromo = { ...promo, code: promo.code.trim().toUpperCase() };
    setPromoCodes((prev) =>
      prev.map((p) => (p.id === promo.id ? updatedPromo : p))
    );
    savePromoCodeToFirestore(updatedPromo);
  };

  const deletePromoCode = (promoId: string) => {
    setPromoCodes((prev) => prev.filter((p) => p.id !== promoId));
    deletePromoCodeFromFirestore(promoId);
  };

  const togglePromoCodeStatus = (promoId: string) => {
    setPromoCodes((prev) =>
      prev.map((p) => {
        if (p.id === promoId) {
          const updated = { ...p, isActive: !p.isActive };
          savePromoCodeToFirestore(updated);
          return updated;
        }
        return p;
      })
    );
  };

  // Client Profile & Specific Discount Actions
  const createOrUpdateClientProfile = (
    clientData: Omit<ClientProfile, 'id' | 'createdAt'> & { id?: string }
  ): ClientProfile => {
    const cleanPhone = clientData.phone.trim();
    const cleanDigits = cleanPhone.replace(/\D/g, '');
    const existing = clientData.id ? clientProfiles.find((c) => c.id === clientData.id) : undefined;

    if (existing) {
      const updated: ClientProfile = {
        ...existing,
        ...clientData,
        phone: cleanPhone,
        discountPercent: Math.max(0, Math.min(100, clientData.discountPercent || 0)),
      };
      setClientProfiles((prev) => prev.map((c) => (c.id === updated.id ? updated : c)));
      saveClientProfileToFirestore(updated);
      return updated;
    } else {
      // Isolate client match strictly by branchId / companyId to prevent cross-branch client leakage
      const matchByPhoneAndBranch = clientProfiles.find((c) => {
        const cDigits = c.phone.replace(/\D/g, '');
        const phoneMatches = (cleanDigits && cDigits === cleanDigits) || c.phone.trim() === cleanPhone;
        if (!phoneMatches) return false;

        // If target branch is specified, check branch isolation
        if (clientData.branchId) {
          return c.branchId === clientData.branchId || (c.branchIds && c.branchIds.includes(clientData.branchId));
        }

        // If companyId is specified, check company isolation
        if (clientData.companyId && c.companyId) {
          return c.companyId === clientData.companyId;
        }

        return true;
      });

      if (matchByPhoneAndBranch) {
        const updated: ClientProfile = {
          ...matchByPhoneAndBranch,
          ...clientData,
          phone: cleanPhone,
          discountPercent: Math.max(0, Math.min(100, clientData.discountPercent || 0)),
        };
        setClientProfiles((prev) => prev.map((c) => (c.id === updated.id ? updated : c)));
        saveClientProfileToFirestore(updated);
        return updated;
      }

      const newClient: ClientProfile = {
        id: 'client-' + Date.now(),
        name: clientData.name.trim(),
        phone: cleanPhone,
        email: clientData.email?.trim(),
        companyId: clientData.companyId,
        branchId: clientData.branchId,
        branchIds: clientData.branchIds || (clientData.branchId ? [clientData.branchId] : undefined),
        discountPercent: Math.max(0, Math.min(100, clientData.discountPercent || 0)),
        notes: clientData.notes?.trim(),
        createdAt: new Date().toISOString().substring(0, 10),
      };
      setClientProfiles((prev) => [newClient, ...prev]);
      saveClientProfileToFirestore(newClient);
      return newClient;
    }
  };

  const deleteClientProfile = (clientId: string) => {
    setClientProfiles((prev) => prev.filter((c) => c.id !== clientId));
    deleteClientProfileFromFirestore(clientId);
  };

  // Compute active branding dynamically based on active user role
  const activeBranding: BrandTheme = React.useMemo(() => {
    // 1. If admin is logged in
    if (currentUser?.role === 'admin') {
      const company = companies.find(
        (c) => (currentUser.companyId && c.id === currentUser.companyId) || c.assignedAdminId === currentUser.id
      );

      return {
        logoUrl: currentUser.companyLogo || company?.logoUrl,
        themeColor: currentUser.themeColor || company?.primaryColor || '#4f46e5',
        themePreset: currentUser.themePreset || company?.themePreset || 'indigo',
        companyNameEn: currentUser.companyName || company?.nameEn || 'Royal Modern Laundry',
        companyNameAr: currentUser.companyNameAr || company?.nameAr || 'مغسلة رويال الحديثة',
        taglineEn: currentUser.tagline || company?.taglineEn || 'Fast & Eco-Friendly Garment Care',
        taglineAr: currentUser.taglineAr || company?.taglineAr || 'عناية فائقة وسريعة بالملابس والأقمشة',
        crNumber: currentUser.crNumber || company?.crNumber || '10998877',
        vatNumber: currentUser.vatNumber || company?.vatNumber || taxSettings.vatNumber || 'OM1100223344',
        phone: currentUser.phone || company?.phone || '+968 9123 4567',
        email: currentUser.email || company?.email || 'admin@royallaundry.om',
        address: currentUser.address || company?.address || 'Muscat, Al Khuwair Main St, Sultanate of Oman',
        receiptHeader: currentUser.receiptHeaderNote || company?.receiptHeader || '',
        receiptFooter: currentUser.receiptFooterNote || company?.receiptFooter || '',
        website: currentUser.website || company?.website,
        instagram: currentUser.instagram || company?.instagram,
      };
    }

    // 2. If cashier is logged in: Inherit directly from their Admin or Company!
    if (currentUser?.role === 'cashier') {
      const creatorAdmin = users.find((u) => u.id === currentUser.createdBy && u.role === 'admin');
      const company = companies.find(
        (c) =>
          (currentUser.companyId && c.id === currentUser.companyId) ||
          (creatorAdmin?.companyId && c.id === creatorAdmin.companyId) ||
          (creatorAdmin && c.assignedAdminId === creatorAdmin.id)
      );

      return {
        logoUrl: creatorAdmin?.companyLogo || company?.logoUrl,
        themeColor: creatorAdmin?.themeColor || company?.primaryColor || '#4f46e5',
        themePreset: creatorAdmin?.themePreset || company?.themePreset || 'indigo',
        companyNameEn: creatorAdmin?.companyName || company?.nameEn || 'Royal Modern Laundry',
        companyNameAr: creatorAdmin?.companyNameAr || company?.nameAr || 'مغسلة رويال الحديثة',
        taglineEn: creatorAdmin?.tagline || company?.taglineEn || 'Fast & Eco-Friendly Garment Care',
        taglineAr: creatorAdmin?.taglineAr || company?.taglineAr || 'عناية فائقة وسريعة بالملابس والأقمشة',
        crNumber: creatorAdmin?.crNumber || company?.crNumber || '10998877',
        vatNumber: creatorAdmin?.vatNumber || company?.vatNumber || taxSettings.vatNumber || 'OM1100223344',
        phone: creatorAdmin?.phone || company?.phone || '+968 9123 4567',
        email: creatorAdmin?.email || company?.email || 'support@royallaundry.om',
        address: creatorAdmin?.address || company?.address || 'Muscat, Sultanate of Oman',
        receiptHeader: creatorAdmin?.receiptHeaderNote || company?.receiptHeader || '',
        receiptFooter: creatorAdmin?.receiptFooterNote || company?.receiptFooter || '',
        website: creatorAdmin?.website || company?.website,
        instagram: creatorAdmin?.instagram || company?.instagram,
      };
    }

    // 3. Owner or Default
    const firstCompany = companies[0];
    return {
      logoUrl: firstCompany?.logoUrl,
      themeColor: firstCompany?.primaryColor || '#4f46e5',
      themePreset: firstCompany?.themePreset || 'indigo',
      companyNameEn: firstCompany?.nameEn || 'Royal Laundry Express',
      companyNameAr: firstCompany?.nameAr || 'مغسلة رويال إكسبريس',
      taglineEn: firstCompany?.taglineEn || 'Premium Garment Care & Dry Cleaning',
      taglineAr: firstCompany?.taglineAr || 'خدمات الغسيل والكي الجاف الاحترافي',
      crNumber: firstCompany?.crNumber || '10998877',
      vatNumber: firstCompany?.vatNumber || taxSettings.vatNumber || 'OM1100223344',
      phone: firstCompany?.phone || '+968 9123 4567',
      email: firstCompany?.email || 'info@royallaundry.om',
      address: firstCompany?.address || 'Muscat, Sultanate of Oman',
      receiptHeader: firstCompany?.receiptHeader || '',
      receiptFooter: firstCompany?.receiptFooter || '',
    };
  }, [currentUser, users, companies, taxSettings]);

  const updateAdminBranding = (brandingData: Partial<BrandTheme> & { adminId?: string }) => {
    const targetAdminId = brandingData.adminId || currentUser?.id;
    if (!targetAdminId) return;

    const targetUser = users.find((u) => u.id === targetAdminId);
    if (!targetUser) return;

    const updatedUser: User = {
      ...targetUser,
      companyLogo: brandingData.logoUrl !== undefined ? brandingData.logoUrl : targetUser.companyLogo,
      themeColor: brandingData.themeColor !== undefined ? brandingData.themeColor : targetUser.themeColor,
      themePreset: brandingData.themePreset !== undefined ? brandingData.themePreset : targetUser.themePreset,
      companyName: brandingData.companyNameEn !== undefined ? brandingData.companyNameEn : targetUser.companyName,
      companyNameAr: brandingData.companyNameAr !== undefined ? brandingData.companyNameAr : targetUser.companyNameAr,
      tagline: brandingData.taglineEn !== undefined ? brandingData.taglineEn : targetUser.tagline,
      taglineAr: brandingData.taglineAr !== undefined ? brandingData.taglineAr : targetUser.taglineAr,
      crNumber: brandingData.crNumber !== undefined ? brandingData.crNumber : targetUser.crNumber,
      vatNumber: brandingData.vatNumber !== undefined ? brandingData.vatNumber : targetUser.vatNumber,
      address: brandingData.address !== undefined ? brandingData.address : targetUser.address,
      receiptHeaderNote: brandingData.receiptHeader !== undefined ? brandingData.receiptHeader : targetUser.receiptHeaderNote,
      receiptFooterNote: brandingData.receiptFooter !== undefined ? brandingData.receiptFooter : targetUser.receiptFooterNote,
      phone: brandingData.phone !== undefined ? brandingData.phone : targetUser.phone,
      email: brandingData.email !== undefined ? brandingData.email : targetUser.email,
      website: brandingData.website !== undefined ? brandingData.website : targetUser.website,
      instagram: brandingData.instagram !== undefined ? brandingData.instagram : targetUser.instagram,
    };

    updateUser(updatedUser);

    // Also sync with associated CompanyProfile
    const matchingCompany = companies.find(
      (c) => (targetUser.companyId && c.id === targetUser.companyId) || c.assignedAdminId === targetAdminId
    );

    if (matchingCompany) {
      const updatedCompany: CompanyProfile = {
        ...matchingCompany,
        nameEn: brandingData.companyNameEn || matchingCompany.nameEn,
        nameAr: brandingData.companyNameAr || matchingCompany.nameAr,
        logoUrl: brandingData.logoUrl !== undefined ? brandingData.logoUrl : matchingCompany.logoUrl,
        primaryColor: brandingData.themeColor || matchingCompany.primaryColor,
        themePreset: brandingData.themePreset || matchingCompany.themePreset,
        taglineEn: brandingData.taglineEn || matchingCompany.taglineEn,
        taglineAr: brandingData.taglineAr || matchingCompany.taglineAr,
        crNumber: brandingData.crNumber || matchingCompany.crNumber,
        vatNumber: brandingData.vatNumber || matchingCompany.vatNumber,
        phone: brandingData.phone || matchingCompany.phone,
        email: brandingData.email || matchingCompany.email,
        address: brandingData.address || matchingCompany.address,
        receiptHeader: brandingData.receiptHeader !== undefined ? brandingData.receiptHeader : matchingCompany.receiptHeader,
        receiptFooter: brandingData.receiptFooter !== undefined ? brandingData.receiptFooter : matchingCompany.receiptFooter,
        website: brandingData.website || matchingCompany.website,
        instagram: brandingData.instagram || matchingCompany.instagram,
      };
      updateCompanyProfile(updatedCompany);
    }
  };

  const resetToDefaults = () => {
    setCompanies(initialCompanies);
    setBranches(initialBranches);
    setUsers(initialUsers);
    setServiceItems(initialServiceItems);
    setOrders(initialOrders);
    setInventory(initialInventory);
    setPromoCodes(initialPromoCodes);
    setClientProfiles(initialClientProfiles);
    setTaxSettings({
      isVatEnabled: true,
      vatPercentage: 5,
      vatNumber: 'OM1100223344',
      taxInclusive: false,
      customReceiptNote: '',
    });
    setCurrentUser(null);
    setActiveBranchId('b1');
    localStorage.clear();
  };

  const activeCurrency = React.useMemo(() => {
    return resolveUserCurrency(currentUser, companies, users, branches);
  }, [currentUser, companies, users, branches]);
  const activeCurrencySymbol = getCurrencySymbol(activeCurrency, language);
  const formatPrice = (amount: number | undefined | null, customCurrency?: string) => {
    return formatCurrency(amount, customCurrency || activeCurrency, language);
  };

  return (
    <AppContext.Provider
      value={{
        language,
        setLanguage,
        currentUser,
        setCurrentUserRole,
        loginWithUsernameAndPassword,
        setupInitialOwner,
        d1Active,
        d1NeedsSetup,
        logoutUser,
        activeCurrency,
        activeCurrencySymbol,
        formatPrice,
        activeBranchId,
        setActiveBranchId,
        users,
        companies,
        branches,
        userBranches,
        serviceItems,
        orders,
        inventory,
        promoCodes,
        clientProfiles,
        taxSettings,
        updateTaxSettings,
        activeBranding,
        updateAdminBranding,
        createOrder,
        updateOrderStatus,
        processPaymentAndHandover,
        markWhatsAppSent,
        cancelOrder,
        createPromoCode,
        updatePromoCode,
        deletePromoCode,
        togglePromoCodeStatus,
        createOrUpdateClientProfile,
        saveClientProfile: createOrUpdateClientProfile,
        deleteClientProfile,
        createUser,
        updateUser,
        deleteUser,
        toggleUserBlock,
        updateAdminPermissions,
        updateAdminBranchLimit,
        updateCashierPermissions,
        createCompanyProfile,
        updateCompanyProfile,
        assignCompanyToAdmin,
        deleteCompanyProfile,
        createBranch,
        updateBranch,
        deleteBranch,
        selectedBranchId: activeBranchId,
        activeBranchIds,
        setActiveBranchIds,
        toggleActiveBranchId,
        selectAllActiveBranches,
        clearActiveBranches,
        addServiceItem,
        createServiceItem: addServiceItem,
        updateServiceItem,
        deleteServiceItem,
        updateInventoryQty,
        updateInventoryQuantity: updateInventoryQty,
        addInventoryItem,
        createInventoryItem: addInventoryItem,
        deleteInventoryItem,
        resetToDefaults,
      }}
    >
      {children}
    </AppContext.Provider>
  );
};

export const useApp = () => {
  const context = useContext(AppContext);
  if (!context) {
    throw new Error('useApp must be used within an AppProvider');
  }
  return context;
};
