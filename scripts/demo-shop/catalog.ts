/**
 * What the demo shop sells and buys: one shop with a cosmetics branch (every product tracked by lot and expiry) and a
 * fashion branch (no lots). Margins are kept at 35-45% in both branches, so neither branch looks wrong next to the other.
 * Demand is the average units sold per day; the scenario shapes it over time.
 */

export type SupplierKey = "HB" | "TH" | "PN" | "ML";

export interface SupplierSpec {
  key: SupplierKey;
  name: string;
  supplierCode: string;
  phone: string;
  contactPerson: string;
  address: string;
  leadTimeDays: number;
  /** Near-expiry return terms for every product of the supplier (cosmetics only). */
  returnPolicy?: { refundPct: number; minDaysLeft: number; maxDaysLeft: number };
}

export const SUPPLIERS: SupplierSpec[] = [
  {
    key: "HB", name: "Công ty TNHH Mỹ phẩm Hoa Ban", supplierCode: "NCC-HB", phone: "0283 811 2201", contactPerson: "Chị Thu",
    address: "Quận Tân Bình, TP. Hồ Chí Minh", leadTimeDays: 3, returnPolicy: { refundPct: 50, minDaysLeft: 10, maxDaysLeft: 45 },
  },
  {
    key: "TH", name: "Nhà phân phối mỹ phẩm Thiên Hà", supplierCode: "NCC-TH", phone: "0283 822 4410", contactPerson: "Anh Khoa",
    address: "Quận 10, TP. Hồ Chí Minh", leadTimeDays: 4, returnPolicy: { refundPct: 40, minDaysLeft: 5, maxDaysLeft: 20 },
  },
  {
    key: "PN", name: "Xưởng may Phương Nam", supplierCode: "NCC-PN", phone: "0283 755 9012", contactPerson: "Chị Lan",
    address: "Quận 12, TP. Hồ Chí Minh", leadTimeDays: 5,
  },
  {
    key: "ML", name: "Phụ kiện thời trang Minh Long", supplierCode: "NCC-ML", phone: "0283 866 3307", contactPerson: "Anh Tùng",
    address: "Quận 5, TP. Hồ Chí Minh", leadTimeDays: 4,
  },
];

export type Branch = "COSMETICS" | "FASHION";

/** Two levels: the branch, then the group a product sits in. */
export const CATEGORIES: Array<{ name: string; branch: Branch; children: string[] }> = [
  { name: "Mỹ phẩm", branch: "COSMETICS", children: ["Làm sạch", "Dưỡng da", "Chống nắng & xịt khoáng", "Trang điểm", "Chăm sóc tóc"] },
  { name: "Thời trang", branch: "FASHION", children: ["Áo", "Quần", "Giày dép", "Phụ kiện"] },
];

/** The cosmetics category the stock audit counts. */
export const AUDIT_CATEGORY = "Dưỡng da";

export interface ProductSpec {
  code: string;
  name: string;
  branch: Branch;
  category: string;
  unit: string;
  price: number;
  cost: number;
  supplier: SupplierKey;
  /** Units a day, before the scenario's trends and the weekly pattern. */
  demand: number;
  /** Days from receipt to expiry for an ordinary lot. */
  shelfLifeDays?: number;
  /** Attribute name -> values; the variants are every combination. */
  attributes?: Array<{ name: string; values: string[] }>;
  /** Share of the product's demand per variant, keyed by the variant's values joined with "/". */
  mix?: Record<string, number>;
  minOrderQty: number;
  orderMultiple: number;
  description: string;
}

const COLOR = "Màu sắc";
const SIZE = "Kích cỡ";

export const PRODUCTS: ProductSpec[] = [
  // Cosmetics: every lot has an expiry date.
  { code: "MP-SERUM", name: "Serum B5 phục hồi da 30ml", branch: "COSMETICS", category: "Dưỡng da", unit: "Chai", price: 320_000, cost: 195_000, supplier: "HB", demand: 2.2, shelfLifeDays: 540, minOrderQty: 12, orderMultiple: 6, description: "Serum phục hồi, cấp ẩm cho da yếu." },
  { code: "MP-KCN", name: "Kem chống nắng SPF50 50ml", branch: "COSMETICS", category: "Chống nắng & xịt khoáng", unit: "Tuýp", price: 280_000, cost: 170_000, supplier: "HB", demand: 2.6, shelfLifeDays: 540, minOrderQty: 12, orderMultiple: 6, description: "Chống nắng phổ rộng, kiềm dầu." },
  { code: "MP-TAYTRANG", name: "Nước tẩy trang Micellar 400ml", branch: "COSMETICS", category: "Làm sạch", unit: "Chai", price: 190_000, cost: 118_000, supplier: "HB", demand: 2.0, shelfLifeDays: 540, minOrderQty: 12, orderMultiple: 6, description: "Tẩy trang dịu nhẹ cho da nhạy cảm." },
  { code: "MP-SRM", name: "Sữa rửa mặt dịu nhẹ 150ml", branch: "COSMETICS", category: "Làm sạch", unit: "Tuýp", price: 165_000, cost: 100_000, supplier: "TH", demand: 2.4, shelfLifeDays: 540, minOrderQty: 12, orderMultiple: 6, description: "Sữa rửa mặt pH cân bằng." },
  { code: "MP-TONER", name: "Toner cân bằng da 200ml", branch: "COSMETICS", category: "Làm sạch", unit: "Chai", price: 210_000, cost: 128_000, supplier: "TH", demand: 1.5, shelfLifeDays: 540, minOrderQty: 12, orderMultiple: 6, description: "Toner không cồn, cân bằng độ ẩm." },
  { code: "MP-MATNA", name: "Mặt nạ giấy cấp ẩm (hộp 10 miếng)", branch: "COSMETICS", category: "Dưỡng da", unit: "Hộp", price: 150_000, cost: 92_000, supplier: "HB", demand: 1.6, shelfLifeDays: 365, minOrderQty: 12, orderMultiple: 6, description: "Mặt nạ giấy chiết xuất lô hội." },
  { code: "MP-KDA", name: "Kem dưỡng ẩm ban ngày 50ml", branch: "COSMETICS", category: "Dưỡng da", unit: "Hũ", price: 260_000, cost: 160_000, supplier: "HB", demand: 1.0, shelfLifeDays: 540, minOrderQty: 12, orderMultiple: 6, description: "Kem dưỡng ẩm kết cấu gel." },
  { code: "MP-XITKHOANG", name: "Xịt khoáng dưỡng ẩm 150ml", branch: "COSMETICS", category: "Chống nắng & xịt khoáng", unit: "Chai", price: 175_000, cost: 108_000, supplier: "TH", demand: 0.8, shelfLifeDays: 540, minOrderQty: 12, orderMultiple: 6, description: "Xịt khoáng làm dịu da." },
  { code: "MP-KDD", name: "Kem dưỡng đêm 50g", branch: "COSMETICS", category: "Dưỡng da", unit: "Hũ", price: 350_000, cost: 205_000, supplier: "HB", demand: 1.2, shelfLifeDays: 540, minOrderQty: 12, orderMultiple: 6, description: "Kem dưỡng phục hồi ban đêm." },
  { code: "MP-SONKEM", name: "Son kem lì màu đỏ gạch", branch: "COSMETICS", category: "Trang điểm", unit: "Thỏi", price: 189_000, cost: 112_000, supplier: "HB", demand: 2.0, shelfLifeDays: 720, minOrderQty: 12, orderMultiple: 6, description: "Son kem lì lâu trôi." },
  { code: "MP-MASCARA", name: "Mascara dài mi chống lem", branch: "COSMETICS", category: "Trang điểm", unit: "Cây", price: 225_000, cost: 135_000, supplier: "HB", demand: 1.4, shelfLifeDays: 720, minOrderQty: 12, orderMultiple: 6, description: "Mascara làm dài mi, không lem." },
  { code: "MP-DAUGOI", name: "Dầu gội thảo dược 500ml", branch: "COSMETICS", category: "Chăm sóc tóc", unit: "Chai", price: 145_000, cost: 88_000, supplier: "HB", demand: 1.5, shelfLifeDays: 720, minOrderQty: 12, orderMultiple: 6, description: "Dầu gội bồ kết, giảm gãy rụng. Sản phẩm mới." },

  // Fashion: no lots.
  {
    code: "TT-AOTHUN", name: "Áo thun cotton basic", branch: "FASHION", category: "Áo", unit: "Cái", price: 159_000, cost: 95_000, supplier: "PN", demand: 6,
    attributes: [{ name: COLOR, values: ["Trắng", "Đen"] }, { name: SIZE, values: ["M", "L", "XL"] }],
    mix: { "Trắng/M": 0.17, "Trắng/L": 0.2, "Trắng/XL": 0.08, "Đen/M": 0.15, "Đen/L": 0.28, "Đen/XL": 0.12 },
    minOrderQty: 10, orderMultiple: 5, description: "Áo thun 100% cotton, form suông.",
  },
  {
    code: "TT-HOODIE", name: "Áo hoodie nỉ bông", branch: "FASHION", category: "Áo", unit: "Cái", price: 349_000, cost: 210_000, supplier: "PN", demand: 1.0,
    attributes: [{ name: COLOR, values: ["Đen", "Xám"] }, { name: SIZE, values: ["M", "L"] }],
    mix: { "Đen/M": 0.25, "Đen/L": 0.35, "Xám/M": 0.18, "Xám/L": 0.22 },
    minOrderQty: 10, orderMultiple: 5, description: "Hoodie nỉ bông dày, mùa lạnh bán chạy.",
  },
  {
    code: "TT-SOMI", name: "Áo sơ mi Oxford", branch: "FASHION", category: "Áo", unit: "Cái", price: 299_000, cost: 180_000, supplier: "PN", demand: 1.2,
    attributes: [{ name: SIZE, values: ["M", "L"] }], mix: { M: 0.45, L: 0.55 },
    minOrderQty: 10, orderMultiple: 5, description: "Sơ mi Oxford trắng công sở.",
  },
  {
    code: "TT-JEAN", name: "Quần jean slim fit", branch: "FASHION", category: "Quần", unit: "Cái", price: 429_000, cost: 260_000, supplier: "PN", demand: 1.5,
    attributes: [{ name: SIZE, values: ["30", "31", "32"] }], mix: { "30": 0.3, "31": 0.4, "32": 0.3 },
    minOrderQty: 10, orderMultiple: 5, description: "Quần jean co giãn nhẹ.",
  },
  { code: "TT-KHOACGIO", name: "Áo khoác gió hai lớp", branch: "FASHION", category: "Áo", unit: "Cái", price: 459_000, cost: 280_000, supplier: "PN", demand: 0, minOrderQty: 10, orderMultiple: 5, description: "Áo khoác gió chống nước." },
  { code: "TT-NON", name: "Nón lưỡi trai thêu chữ", branch: "FASHION", category: "Phụ kiện", unit: "Cái", price: 129_000, cost: 75_000, supplier: "ML", demand: 1.2, minOrderQty: 10, orderMultiple: 5, description: "Nón kaki thêu logo." },
  {
    code: "TT-SNEAKER", name: "Giày sneaker trắng", branch: "FASHION", category: "Giày dép", unit: "Đôi", price: 559_000, cost: 340_000, supplier: "ML", demand: 1.4,
    attributes: [{ name: SIZE, values: ["40", "41", "42"] }], mix: { "40": 0.3, "41": 0.4, "42": 0.3 },
    minOrderQty: 10, orderMultiple: 5, description: "Sneaker da tổng hợp đế cao su.",
  },
  { code: "TT-BALO", name: "Balo laptop chống sốc", branch: "FASHION", category: "Phụ kiện", unit: "Cái", price: 389_000, cost: 235_000, supplier: "ML", demand: 0.8, minOrderQty: 10, orderMultiple: 5, description: "Balo 15.6 inch nhiều ngăn." },
  { code: "TT-THATLUNG", name: "Thắt lưng da khóa kim", branch: "FASHION", category: "Phụ kiện", unit: "Cái", price: 249_000, cost: 150_000, supplier: "ML", demand: 0.7, minOrderQty: 10, orderMultiple: 5, description: "Thắt lưng da bò." },
  { code: "TT-VO", name: "Vớ cổ ngắn (combo 3 đôi)", branch: "FASHION", category: "Phụ kiện", unit: "Bộ", price: 59_000, cost: 34_000, supplier: "ML", demand: 2.5, minOrderQty: 20, orderMultiple: 10, description: "Vớ cotton thoáng khí." },
];

/** A supplier that also sells a product, cheaper but not the one the shop buys from. */
export const OTHER_OFFERS: Array<{ product: string; supplier: SupplierKey; price: number }> = [
  { product: "MP-SERUM", supplier: "TH", price: 182_000 },
];

/** Products the supplier will not take back, whatever its general terms say. */
export const NOT_RETURNABLE: Array<{ product: string; supplier: SupplierKey }> = [
  { product: "MP-TONER", supplier: "TH" },
];

/** The two staff members (no login: they exist so scrap orders and stock counts have real staff behind them). */
export const STAFF = [
  { key: "NV1", fullName: "Nguyễn Thị Mai", phone: "0901234561", salary: 6_500_000 },
  { key: "NV2", fullName: "Trần Văn Hùng", phone: "0901234562", salary: 6_000_000 },
];

/** Cash book categories for the shop's running costs (paid from the bank account). */
export const EXPENSE_CATEGORIES = [
  { code: "DEMO-RENT", name: "Tiền thuê mặt bằng", description: "Thuê cửa hàng hằng tháng" },
  { code: "DEMO-UTILITIES", name: "Tiền điện nước", description: "Điện, nước cửa hàng" },
  { code: "DEMO-INTERNET", name: "Internet & phần mềm", description: "Cước internet, phần mềm bán hàng" },
];

export const variantKey = (code: string, values: string[]) => (values.length ? `${code}:${values.join("/")}` : code);

/** Every variant of a product with its share of the product's demand. */
export function variantsOf(product: ProductSpec): Array<{ key: string; values: string[]; share: number }> {
  if (!product.attributes?.length) return [{ key: product.code, values: [], share: 1 }];
  let combos: string[][] = [[]];
  for (const attribute of product.attributes) combos = combos.flatMap((combo) => attribute.values.map((value) => [...combo, value]));
  const total = combos.reduce((sum, combo) => sum + (product.mix?.[combo.join("/")] ?? 1), 0);
  return combos.map((values) => ({ key: variantKey(product.code, values), values, share: (product.mix?.[values.join("/")] ?? 1) / total }));
}

export const productByCode = new Map(PRODUCTS.map((product) => [product.code, product]));
export const supplierByKey = new Map(SUPPLIERS.map((supplier) => [supplier.key, supplier]));

/**
 * The handling mark of a lot-tracked product, in days before expiry: the supplier's return window when it opens earlier
 * than the shop's 30-day clearance, as the lot handling decides it.
 */
export function markDays(product: ProductSpec, clearanceDays = 30) {
  const policy = supplierByKey.get(product.supplier)?.returnPolicy;
  const returnable = policy && !NOT_RETURNABLE.some((row) => row.product === product.code && row.supplier === product.supplier);
  return returnable && policy.maxDaysLeft > clearanceDays ? policy.maxDaysLeft : clearanceDays;
}
