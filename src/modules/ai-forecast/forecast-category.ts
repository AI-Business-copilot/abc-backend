/**
 * The forecast model knows eight product groups from its training (abc-ml `schema.CATEGORY_NAMES`) and two sectors.
 * A shop names its categories freely ("Áo", "Dưỡng da", ...), so the name is translated here: first from the product's own
 * name, which is the most specific, then from its category and the categories above it. A name the rules do not recognise
 * is sent as unknown, which is what the model saw for every product before this translation existed.
 */
export const MODEL_CATEGORIES = [
  "ao_thun", "ao_khoac", "quan_jean", "vay_dam", "phu_kien", "cham_soc_da", "trang_diem", "nuoc_hoa_qua_tang",
] as const;
export type ModelCategory = (typeof MODEL_CATEGORIES)[number];
export type ModelSector = "fashion" | "cosmetics";

export const SECTOR_OF: Record<ModelCategory, ModelSector> = {
  ao_thun: "fashion", ao_khoac: "fashion", quan_jean: "fashion", vay_dam: "fashion", phu_kien: "fashion",
  cham_soc_da: "cosmetics", trang_diem: "cosmetics", nuoc_hoa_qua_tang: "cosmetics",
};

/** Names shown to the owner. */
export const MODEL_CATEGORY_LABELS: Record<ModelCategory, string> = {
  ao_thun: "Áo thun, áo sơ mi", ao_khoac: "Áo khoác, áo len", quan_jean: "Quần", vay_dam: "Váy, đầm", phu_kien: "Phụ kiện, giày dép",
  cham_soc_da: "Chăm sóc da, tóc", trang_diem: "Trang điểm", nuoc_hoa_qua_tang: "Nước hoa, quà tặng",
};

/** Lower case, no Vietnamese accents, words separated by single spaces. */
export function plainText(value: string): string {
  return ` ${value.normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/đ/g, "d").replace(/Đ/g, "d").toLowerCase()
    .replace(/[^a-z0-9]+/g, " ").trim()} `;
}

// Checked in order, so the specific groups come before the general ones: "son kem" is make-up before "kem" is skin care,
// "áo khoác" is a jacket before "áo" is a shirt. Each entry is a whole word or phrase of the plain text.
const RULES: Array<[ModelCategory, string[]]> = [
  ["nuoc_hoa_qua_tang", ["nuoc hoa", "perfume", "body mist", "qua tang", "set qua", "hop qua", "gift"]],
  ["trang_diem", ["son", "lipstick", "trang diem", "makeup", "phan", "mascara", "ke mat", "ke may", "kem nen", "cushion", "ma hong", "che khuyet diem", "tint"]],
  ["cham_soc_da", [
    "cham soc da", "duong da", "duong am", "kem duong", "serum", "mat na", "toner", "nuoc hoa hong", "sua rua mat", "rua mat", "tay trang",
    "lam sach", "chong nang", "kem chong nang", "xit khoang", "tay te bao chet", "lotion", "skincare", "cham soc toc", "dau goi", "dau xa",
    "u toc", "sua tam", "duong the", "lam dep", "my pham",
  ]],
  ["ao_khoac", ["ao khoac", "khoac", "hoodie", "jacket", "cardigan", "blazer", "ao len", "sweater", "ao ni", "ao gio", "ao phao"]],
  ["vay_dam", ["vay", "dam", "chan vay", "dress", "skirt", "do ngu", "pijama", "pyjama"]],
  ["quan_jean", ["quan", "jean", "jeans", "denim", "kaki", "jogger", "short", "legging"]],
  ["ao_thun", ["ao thun", "ao phong", "t shirt", "tshirt", "ao polo", "polo", "ao so mi", "so mi", "ao kieu", "croptop", "ao"]],
  ["phu_kien", [
    "phu kien", "non", "mu", "balo", "ba lo", "tui", "tui xach", "vi", "that lung", "day lung", "vo", "tat", "kinh", "kinh mat",
    "giay", "giay dep", "sneaker", "sandal", "dep le", "dep quai", "boot", "trang suc", "khan", "dong ho", "cap toc", "kep toc",
  ]],
];

function matchIn(text: string): ModelCategory | null {
  for (const [category, words] of RULES) if (words.some((word) => text.includes(` ${word} `))) return category;
  return null;
}

const FASHION_WORDS = ["thoi trang", "quan ao", "fashion", "do mac"];
const COSMETIC_WORDS = ["my pham", "lam dep", "cosmetic", "beauty", "cham soc"];

export interface ModelCategoryMatch {
  category: ModelCategory | null;
  sector: ModelSector | null;
  /** Where the answer came from, for the owner to see why. */
  source: "PRODUCT_NAME" | "CATEGORY" | "SECTOR_ONLY" | "UNKNOWN";
}

/**
 * The model group of a product. `categoryPath` is the product's category followed by the categories above it, nearest
 * first; the nearest category that the rules recognise wins.
 */
export function modelCategoryOf(productName: string | null | undefined, categoryPath: ReadonlyArray<string | null | undefined>): ModelCategoryMatch {
  const fromName = productName ? matchIn(plainText(productName)) : null;
  if (fromName) return { category: fromName, sector: SECTOR_OF[fromName], source: "PRODUCT_NAME" };
  for (const name of categoryPath) {
    if (!name) continue;
    const found = matchIn(plainText(name));
    if (found) return { category: found, sector: SECTOR_OF[found], source: "CATEGORY" };
  }
  for (const name of categoryPath) {
    if (!name) continue;
    const text = plainText(name);
    if (COSMETIC_WORDS.some((word) => text.includes(` ${word} `))) return { category: null, sector: "cosmetics", source: "SECTOR_ONLY" };
    if (FASHION_WORDS.some((word) => text.includes(` ${word} `))) return { category: null, sector: "fashion", source: "SECTOR_ONLY" };
  }
  return { category: null, sector: null, source: "UNKNOWN" };
}
