export type Change = { difference: string; percent: string | null };

const grouped = new Intl.NumberFormat("vi-VN", { maximumFractionDigits: 0 });
const oneDecimal = new Intl.NumberFormat("vi-VN", { maximumFractionDigits: 1 });
const twoDecimals = new Intl.NumberFormat("vi-VN", { maximumFractionDigits: 2 });

export const int = (value: number | string) => grouped.format(Number(value));
export const dec = (value: number | string) => twoDecimals.format(Number(value));
export const dong = (value: number | string) => `${grouped.format(Math.round(Number(value)))} ₫`;
export const day = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}`;
export const fullDay = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}`;

/** "12,4 triệu ₫" for sentences; below a million the exact amount. */
export function compact(value: number | string): string {
  const number = Number(value);
  const abs = Math.abs(number);
  if (abs >= 1e9) return `${oneDecimal.format(number / 1e9)} tỷ ₫`;
  if (abs >= 1e6) return `${oneDecimal.format(number / 1e6)} triệu ₫`;
  return dong(number);
}

export const percent = (value: string | number | null) => (value === null ? "—" : `${oneDecimal.format(Number(value))}%`);

/** "tăng 8,5%", "giảm 4%", "không đổi"; says so when there is no ratio to give. */
export function changePhrase(change: Change): string {
  const difference = Number(change.difference);
  if (difference === 0) return "không đổi";
  const verb = difference > 0 ? "tăng" : "giảm";
  return change.percent === null ? verb : `${verb} ${oneDecimal.format(Math.abs(Number(change.percent)))}%`;
}

/** Short signed text for a table cell. */
export function changeChip(change: Change): string {
  const difference = Number(change.difference);
  if (difference === 0) return "Không đổi";
  if (change.percent === null) return difference > 0 ? "Mới" : "Giảm";
  return `${difference > 0 ? "+" : "-"}${oneDecimal.format(Math.abs(Number(change.percent)))}%`;
}

export const plural = (count: number, noun: string) => `${int(count)} ${noun}`;

/** "+1,2 triệu ₫" · "−350.000 ₫" for a change of money. */
export const signed = (value: number) => (value > 0 ? `+${compact(value)}` : value < 0 ? `−${compact(-value)}` : compact(0));

/** First letter up: "7 ngày qua" → "7 ngày qua", "hôm nay" → "Hôm nay". */
export const cap = (text: string) => text.replace(/^./u, (first) => first.toLocaleUpperCase("vi"));
