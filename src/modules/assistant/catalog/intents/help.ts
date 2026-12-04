import type { Intent } from "../types";

interface Topic { id: string; title: string; questions: string[]; keywords: string[]; answer: string; steps: string; to: string; label: string }

const TOPICS: Topic[] = [
  { id: "order_goods", title: "Nhập hàng ở đâu", questions: ["Tạo đơn nhập hàng ở đâu?", "Làm sao để đặt hàng nhà cung cấp?", "Nhập hàng vào kho thế nào?"], keywords: ["tạo đơn nhập", "đặt hàng nhà cung cấp", "nhập kho"],
    answer: "Vào Gợi ý nhập hàng để xem mã nào cần nhập và tạo đơn đặt mua cho từng nhà cung cấp; đơn đã tạo được quản lý ở Đơn đặt mua.", steps: "Trợ lý kinh doanh › Gợi ý nhập hàng", to: "/app/replenishment", label: "Mở Gợi ý nhập hàng" },
  { id: "supplier_debt", title: "Xem công nợ nhà cung cấp ở đâu", questions: ["Xem công nợ nhà cung cấp ở đâu?", "Thanh toán tiền cho nhà cung cấp ở đâu?", "Làm sao để ghi nhận đã trả tiền nhà cung cấp?"], keywords: ["thanh toán nhà cung cấp"],
    answer: "Danh sách nhà cung cấp cho biết từng nơi đang nợ bao nhiêu; phiếu nhập cho phép ghi nhận thanh toán.", steps: "Đơn đặt mua › Nhà cung cấp", to: "/purchases/suppliers", label: "Mở nhà cung cấp" },
  { id: "promotion", title: "Tạo khuyến mãi ở đâu", questions: ["Tạo khuyến mãi ở đâu?", "Làm sao để giảm giá cho khách?", "Chạy chương trình giảm giá thế nào?"], keywords: ["chương trình giảm giá", "tạo khuyến mãi"],
    answer: "Trang Khuyến mãi cho phép đặt mức giảm, phạm vi áp dụng (toàn cửa hàng, nhóm hàng hoặc sản phẩm) và thời gian. Muốn biết giảm giá có lời không, hãy thử trước ở Mô phỏng lợi nhuận.", steps: "Vận hành › Khuyến mãi", to: "/promotions", label: "Mở trang Khuyến mãi" },
  { id: "cash", title: "Xem ca và tiền mặt ở đâu", questions: ["Xem ca làm việc và tiền mặt ở đâu?", "Chốt ca thế nào?", "Kiểm tra tiền trong két ở đâu?"], keywords: ["chốt ca", "két", "tiền mặt"],
    answer: "Ca trực & tiền mặt cho phép mở ca, ghi thu chi, chốt ca và xem chênh lệch tiền.", steps: "Vận hành › Ca trực & tiền mặt", to: "/app/cash-shifts", label: "Mở Ca trực & tiền mặt" },
  { id: "returns", title: "Xử lý đổi trả ở đâu", questions: ["Xử lý khách trả hàng ở đâu?", "Làm sao để hoàn tiền cho khách?", "Đổi trả hàng thế nào?"], keywords: ["khách trả", "hoàn tiền", "đổi hàng"],
    answer: "Trang Đổi trả hàng ghi nhận hàng khách trả, tiền hoàn và đưa hàng còn dùng được trở lại kho.", steps: "Vận hành › Đổi trả hàng", to: "/returns", label: "Mở Đổi trả hàng" },
  { id: "lots", title: "Xem lô hàng ở đâu", questions: ["Xem lô hàng và hạn dùng ở đâu?", "Kiểm tra ngày hết hạn của hàng ở đâu?", "Danh sách lô hàng nằm ở màn hình nào?"], keywords: ["lô hàng", "ngày hết hạn"],
    answer: "Trang Lô hàng liệt kê từng lô, số lượng còn lại và hạn dùng.", steps: "Sản phẩm & tồn kho › Lô hàng", to: "/inventory/lots", label: "Mở Lô hàng" },
];

export const helpIntents: Intent[] = TOPICS.map((topic) => ({
  id: `help.${topic.id}`, group: "help", title: topic.title, questions: topic.questions, keywords: [...topic.keywords, "ở đâu", "làm sao", "màn hình nào", "chỗ nào", "hướng dẫn"], permissions: [], slots: [],
  async run() {
    return {
      headline: topic.answer, tone: "info", basis: { sources: ["Hướng dẫn sử dụng"], notes: [`Đường dẫn: ${topic.steps}.`] },
      actions: [{ label: topic.label, to: topic.to }],
    };
  },
}));
