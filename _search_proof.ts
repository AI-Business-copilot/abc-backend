/* Chứng minh tìm kiếm tiếng Việt hoạt động — chỉ in ASCII để tránh lỗi encoding terminal. */
import { normalizeForSearch } from './src/modules/products/utils/search-normalize';

const names = [
  'Sữa Rửa Mặt Cetaphil',
  'Bông tẩy trang Silcot',
  'Đường đen Hàn Quốc',
  'Kem chống nắng Anessa',
];

// Dữ liệu cũ có thể lưu ở dạng NFD (dấu tách rời) — mô phỏng đúng trường hợp đó.
const nfdName = 'Sữa Rửa Mặt Cetaphil'.normalize('NFD');

const cases: Array<[string, string, string]> = [
  ['NFC  -> khong dau', names[0], 'sua rua mat'],
  ['NFC  -> co dau HOA', names[0], 'SỮA RỬA MẶT'],
  ['NFC  -> co dau thuong', names[0], 'sữa rửa mặt'],
  ['NFC  -> thuong hieu', names[0], 'cetaphil'],
  ['NFC  -> d/Đ', names[2], 'duong den'],
  ['NFC  -> mot tu', names[1], 'bong'],
  ['NFD name -> khong dau', nfdName, 'sua rua mat'],
  ['NFD name -> co dau', nfdName, 'sữa'],
  ['khong khop', names[0], 'dau goi'],
];

let ok = 0;
for (const [label, name, query] of cases) {
  const hit = normalizeForSearch(name).includes(normalizeForSearch(query));
  const expect = label !== 'khong khop';
  const pass = hit === expect;
  if (pass) ok++;
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${label.padEnd(24)} hit=${String(hit).padEnd(5)} expect=${expect}`);
}

console.log(`\n${ok}/${cases.length} cases passed`);
process.exit(ok === cases.length ? 0 : 1);
