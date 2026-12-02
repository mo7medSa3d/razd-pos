import type { ErpState } from '../types/erp';

const STAFF_NAME_EN: Record<string, string> = {
  'أحمد العتيبي': 'Ahmed Al-Otaibi',
  'سارة القحطاني': 'Sarah Al-Qahtani',
  'خالد الشهري': 'Khalid Al-Shehri',
};

const CATEGORY_EN: Record<string, string> = {
  'القهوة والمشروبات': 'Coffee & Drinks',
  'المخبوزات والحلويات': 'Bakery & Sweets',
  'الساندويتشات': 'Sandwiches',
  'منتجات التجزئة': 'Retail Goods',
  'عام': 'General',
};

const CUSTOMER_NAME_EN: Record<string, string> = {
  'فهد الدوسري': 'Fahad Al-Dosari',
  'شركة المدار للتقنية (B2B)': 'Al-Madar Tech Co. (B2B)',
  'نورة السبيعي': 'Noura Al-Subaie',
  'مكتب آفاق للاستشارات': 'Afaq Consulting Office',
  'عميل نقدي': 'Walk-in Customer',
};

function lookup(map: Record<string, string>, key: string): string {
  return Object.prototype.hasOwnProperty.call(map, key) ? map[key] : key;
}

export function localizeStaffName(name: string, lang: 'ar' | 'en'): string {
  if (lang === 'ar') return name;
  return lookup(STAFF_NAME_EN, name);
}

export function localizeCategory(cat: string, lang: 'ar' | 'en'): string {
  if (lang === 'ar') return cat;
  return lookup(CATEGORY_EN, cat);
}

export function localizeCustomerName(name: string, lang: 'ar' | 'en'): string {
  if (lang === 'ar') return name;
  return lookup(CUSTOMER_NAME_EN, name);
}

export function localizeActiveBranch(state: ErpState, lang: 'ar' | 'en'): string {
  const active = state.branches.find((b) => b.id === state.config.activeBranchId);
  if (active) return lang === 'ar' ? active.nameAr : active.nameEn;
  return state.config.branchName;
}

export function localizeSellerName(state: ErpState, lang: 'ar' | 'en'): string {
  return lang === 'ar' ? state.config.sellerName : state.config.sellerNameEn || state.config.sellerName;
}

export function localizeItemName(
  state: ErpState,
  nameAr: string,
  nameEn: string | undefined,
  lang: 'ar' | 'en'
): string {
  if (lang === 'ar') return nameAr;
  if (nameEn && nameEn.trim()) return nameEn;
  const match = state.products.find((p) => p.nameAr === nameAr);
  return match?.nameEn ?? nameAr;
}
