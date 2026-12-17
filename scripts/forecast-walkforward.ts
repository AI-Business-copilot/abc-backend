/**
 * Read-only walk-forward check of one shop's forecasts with the rules as they stand in this code (see
 * `forecast-walkforward.ts`), and how often what sold fell inside the expected range shown for it. Writes nothing.
 *
 *   npx ts-node --transpile-only scripts/forecast-walkforward.ts --business <uuid> [--today YYYY-MM-DD] [--from YYYY-MM-DD] [--json]
 *
 * `--today` defaults to today in Vietnam; `--from` scores only forecasts made from that day on.
 */
import "dotenv/config";
import { prisma } from "../src/shared/infrastructure/database/prisma.client";
import { buildSnapshot } from "../src/modules/ai-insights/snapshot/build-snapshot";
import { aiInsightsService } from "../src/modules/ai-insights/ai-insights.service";
import { loadFactorEvidence } from "../src/modules/ai-forecast/forecast-factors.service";
import { BANDS, DAY_KINDS, intervalWalkForward, walkForward, WALK_METHODS, type Slice, type WalkMethod } from "../src/modules/ai-forecast/forecast-walkforward";

const argument = (name: string) => { const index = process.argv.indexOf(`--${name}`); return index > 0 ? process.argv[index + 1] : undefined; };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

const METHOD_LABELS: Record<WalkMethod, string> = {
  MODEL: "Mô hình", SERVED_THEN: "Đã phục vụ lúc đó", FACTORS: "Mô hình × hệ số (quy tắc hiện tại)",
  LEVEL: "Mô hình × mức bán (quy tắc hiện tại)", CURRENT: "Phục vụ theo quy tắc hiện tại", MEAN_28: "Trung bình 28 ngày",
};
const SLICE_LABELS: Record<Slice, string> = { ALL: "Tất cả", ORDINARY: "Ngày thường", PROMOTION: "Chỉ KM", EVENT: "Chỉ dịp", PROMO_EVENT: "KM trùng dịp" };
const pct = (value: number | null) => (value === null ? "—" : `${(value * 100).toFixed(1)}%`);
const pad = (text: string, width: number) => text + " ".repeat(Math.max(0, width - [...text].length));

async function main() {
  const businessId = argument("business");
  if (!businessId || !UUID.test(businessId)) throw new Error("--business <uuid> is required");
  const today = argument("today") ?? new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Ho_Chi_Minh" }).format(new Date());
  const from = argument("from");
  if (!DAY.test(today) || (from !== undefined && !DAY.test(from))) throw new Error("--today and --from take YYYY-MM-DD");

  const settings = await aiInsightsService.getSettings(businessId);
  const snapshot = await buildSnapshot(businessId, today);
  const evidence = await loadFactorEvidence(businessId, snapshot.variants, today, settings.forecast.closedRanges, true);
  const report = walkForward(evidence, { from });

  // The expected range of each whole judged week as the service gave it, and as the shop's calibration would have moved it.
  const intervals = intervalWalkForward(evidence.weeks ?? [], { from });
  const coverage = intervals.before;

  if (process.argv.includes("--json")) {
    console.log(JSON.stringify({ businessId, today, report, intervals }, null, 2));
    return;
  }
  console.log(`So sánh lùi đến ${today}: ${report.weeks} tuần-sản phẩm, ${report.products} sản phẩm, dự báo lập từ ${report.from} đến ${report.to}.`);
  const slices: Slice[] = ["ALL", ...DAY_KINDS];
  const totalSold = report.sold.ALL || 1;
  console.log(pad("", 38) + slices.map((slice) => pad(SLICE_LABELS[slice], 14)).join("") + "Lệch");
  console.log(pad("Đã bán (tỷ trọng)", 38) + slices.map((slice) => pad(`${report.sold[slice]} (${pct(report.sold[slice] / totalSold)})`, 14)).join(""));
  for (const method of WALK_METHODS) {
    console.log(pad(METHOD_LABELS[method], 38) + slices.map((slice) => pad(pct(report.error[method][slice]), 14)).join("") + pct(report.bias[method]));
  }
  console.log(pad("Sàn ngẫu nhiên (ước tính)", 38) + slices.map((slice) => pad(pct(report.chance[slice]), 14)).join(""));
  console.log(`Độ phân tán lượng bán tối đa (phương sai / trung bình): ${report.dispersionBound ?? "—"}; code đang giả định 1,5.${report.chanceAtBound !== null ? ` Theo mức tối đa đó, sàn ngẫu nhiên chung khoảng ${pct(report.chanceAtBound)}.` : ""}`);
  for (const [title, cover] of [["như dịch vụ AI đưa ra", coverage], ["sau hiệu chỉnh theo shop (quy tắc hiện tại)", intervals.after]] as const) {
    console.log(`\nKhoảng dự kiến 7 ngày ${title}, ${cover.weeks} tuần trọn vẹn:`);
    for (const [band, spec] of Object.entries(BANDS)) {
      const line = (["ALL", "ORDINARY", "SPECIAL"] as const).map((kind) => {
        const cell = cover.bands[band as keyof typeof BANDS][kind];
        return `${kind === "ALL" ? "tất cả" : kind === "ORDINARY" ? "tuần thường" : "tuần có KM/dịp"} ${pct(cell.inside)} (dưới ${pct(cell.below)}, trên ${pct(cell.above)}, n=${cell.weeks})`;
      }).join(" · ");
      console.log(`  ${spec.low}–${spec.high} (hứa ${pct(spec.nominal)}): ${line}`);
    }
  }
  const loss = intervals.loss;
  console.log(`\nSai số phân vị (càng thấp càng tốt), trước → sau: tất cả ${loss.ALL.before} → ${loss.ALL.after} · tuần thường ${loss.ORDINARY.before} → ${loss.ORDINARY.after} · tuần có KM/dịp ${loss.SPECIAL.before} → ${loss.SPECIAL.after}; ${intervals.moved} tuần được hiệu chỉnh.`);
}

main().catch((error) => { console.error(error); process.exitCode = 1; }).finally(() => prisma.$disconnect());
