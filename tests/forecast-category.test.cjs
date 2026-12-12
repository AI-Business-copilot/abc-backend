require("ts-node/register/transpile-only");
const test = require("node:test");
const assert = require("node:assert/strict");
const { modelCategoryOf, plainText, MODEL_CATEGORIES, SECTOR_OF } = require("../src/modules/ai-forecast/forecast-category");

const of = (name, ...path) => modelCategoryOf(name, path).category;

test("plain text drops accents and punctuation so Vietnamese names match whole words", () => {
  assert.equal(plainText("Sữa rửa mặt dịu nhẹ 150ml"), " sua rua mat diu nhe 150ml ");
  assert.equal(plainText("Đầm & Váy"), " dam vay ");
});

test("the product name decides first, so one shop category can hold several model groups", () => {
  assert.equal(of("Áo thun cotton basic", "Áo", "Thời trang"), "ao_thun");
  assert.equal(of("Áo sơ mi Oxford", "Áo", "Thời trang"), "ao_thun");
  assert.equal(of("Áo hoodie nỉ bông", "Áo", "Thời trang"), "ao_khoac");
  assert.equal(of("Áo khoác gió hai lớp", "Áo", "Thời trang"), "ao_khoac");
  assert.equal(of("Quần jean slim fit", "Quần"), "quan_jean");
  assert.equal(of("Giày sneaker trắng", "Giày dép"), "phu_kien");
  assert.equal(of("Nón lưỡi trai thêu chữ", "Phụ kiện"), "phu_kien");
  assert.equal(of("Vớ cổ ngắn (combo 3 đôi)", "Phụ kiện"), "phu_kien");
  assert.equal(of("Thắt lưng da khóa kim", "Phụ kiện"), "phu_kien");
});

test("make-up and perfume are told apart from skin care even when the names share a word", () => {
  assert.equal(of("Son kem lì màu đỏ gạch", "Trang điểm", "Mỹ phẩm"), "trang_diem");
  assert.equal(of("Kem dưỡng ẩm ban ngày 50ml", "Dưỡng da", "Mỹ phẩm"), "cham_soc_da");
  assert.equal(of("Nước tẩy trang Micellar 400ml", "Làm sạch", "Mỹ phẩm"), "cham_soc_da");
  assert.equal(of("Kem chống nắng SPF50 50ml", "Chống nắng & xịt khoáng"), "cham_soc_da");
  assert.equal(of("Nước hoa nữ 50ml", "Mỹ phẩm"), "nuoc_hoa_qua_tang");
  assert.equal(of("Dầu gội thảo dược 500ml", "Chăm sóc tóc", "Mỹ phẩm"), "cham_soc_da");
});

test("without a telling product name the nearest recognised category is used", () => {
  const match = modelCategoryOf("Mẫu số 12", ["Váy đầm", "Thời trang"]);
  assert.deepEqual(match, { category: "vay_dam", sector: "fashion", source: "CATEGORY" });
  assert.equal(of("Mẫu 7", "Đồ ngủ & Lụa (Theo Lô)"), "vay_dam");
  assert.equal(of("Mẫu 8", "Kính Mát Thời Trang"), "phu_kien");
});

test("an unrecognised name keeps only the sector it shows, or nothing", () => {
  assert.deepEqual(modelCategoryOf("Mẫu A", ["Hàng mới", "Thời trang"]), { category: null, sector: "fashion", source: "SECTOR_ONLY" });
  assert.deepEqual(modelCategoryOf("Mẫu A", ["Khác"]), { category: null, sector: null, source: "UNKNOWN" });
  assert.deepEqual(modelCategoryOf(null, []), { category: null, sector: null, source: "UNKNOWN" });
});

test("the groups and sectors match the model's training vocabulary", () => {
  assert.deepEqual([...MODEL_CATEGORIES], ["ao_thun", "ao_khoac", "quan_jean", "vay_dam", "phu_kien", "cham_soc_da", "trang_diem", "nuoc_hoa_qua_tang"]);
  for (const category of MODEL_CATEGORIES) assert.ok(["fashion", "cosmetics"].includes(SECTOR_OF[category]));
});
