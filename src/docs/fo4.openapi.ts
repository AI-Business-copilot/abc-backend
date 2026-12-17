import { createFo3Document } from "./fo3.openapi";

type Schema = Record<string, unknown>;
const uuid = { type: "string", format: "uuid" };
const money = { type: "string", pattern: "^\\d{1,10}(\\.\\d{1,2})?$", example: "100000.00" };
const object = (properties: Schema, required: string[] = []) => ({ type: "object", properties, required });
const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const query = (name: string, schema: Schema) => ({ name, in: "query", schema });
const paging = [query("page", { type: "integer", minimum: 1, maximum: 1000000, default: 1 }), query("pageSize", { type: "integer", minimum: 1, maximum: 100, default: 20 }), query("search", { type: "string", maxLength: 255 })];
const id = [{ name: "id", in: "path", required: true, schema: uuid }];
const text = (maxLength: number) => ({ type: "string", minLength: 1, maxLength });
function op(operationId: string, tag: string, summary: string, response: Schema, options: { input?: string; parameters?: unknown[]; status?: number; write?: boolean } = {}) {
  return { operationId, tags: [tag], summary,
    description: `Cần orders.read${options.write ? " + orders.create" : ""}. Cửa hàng lấy từ membership.`,
    ...(options.parameters ? { parameters: options.parameters } : {}),
    ...(options.input ? { requestBody: { required: true, content: { "application/json": { schema: ref(options.input) } } } } : {}),
    responses: {
      [options.status ?? 200]: { description: "Thành công", content: { "application/json": { schema: response } } },
      ...Object.fromEntries(Object.entries({ 400: "Dữ liệu không hợp lệ", 401: "Thiếu hoặc sai token", 403: "Thiếu quyền hoặc sai cửa hàng/người thao tác", 404: "Không tìm thấy", 409: "Thiếu tồn, khóa kiểm kê, ca đóng, trùng mã hoặc đơn đã xử lý" }).map(([code, description]) => [code, { description, content: { "application/json": { schema: ref("Error") } } }])),
    },
  };
}

export function createFo4Document() {
  const base = createFo3Document();
  const prepare: Record<string, unknown> = {};
  for (const path of ["/auth/v1/token", "/auth/me", "/health", "/inventory/variants", "/inventory/lots", "/inventory/ledger"]) {
    const source = (base.paths as Record<string, any>)[path];
    if (source) {
      const copy = JSON.parse(JSON.stringify(source));
      for (const method of Object.values(copy) as any[]) {
        method.operationId = method.operationId.replace("fo3", "fo4");
        method.tags = [path.startsWith("/auth") ? "00. Đăng nhập" : "01. Chuẩn bị và đối chiếu"];
        method.summary = ({ "/auth/v1/token": "Đăng nhập email/password Supabase", "/auth/me": "Kiểm tra tài khoản, cửa hàng và quyền", "/health": "Kiểm tra server", "/inventory/variants": "Tìm SKU và tồn kho", "/inventory/lots": "Xem lô và hạn dùng", "/inventory/ledger": "Đối chiếu lịch sử kho" } as Record<string, string>)[path];
        method.description = path === "/auth/v1/token" ? "Dùng tài khoản hiện có. Swagger tự Authorize access_token khi đăng nhập thành công. Có thể dán access token từ frontend vào Authorize." : "API chuẩn bị và đối chiếu F04.";
        if (path.startsWith("/inventory")) method.description = "Cần inventory.read. Lấy SKU, tồn và lịch sử để kiểm tra F04.";
      }
      prepare[path] = copy;
    }
  }
  const schemas: Record<string, Schema> = {};
  schemas.BankTransferStatus = object({ configured: { type: "boolean" }, ownerNotified: { type: "boolean" }, payment: { type: "object", nullable: true, properties: { qrCode: text(1000), amount: money, reference: text(25) } } });
  schemas.BankTransferConfirm = object({ confirmed: { type: "boolean", enum: [true], description: "Thu ngân đã kiểm tra ngân hàng và xác nhận nhận đủ tiền. QR không tự chứng minh thanh toán thành công." } }, ["confirmed"]);
  Object.assign(schemas.BankTransferStatus.properties as Record<string, Schema>, {
    completed: { type: "boolean", description: "Chỉ true khi đơn đã hoàn tất sau xác minh thanh toán." },
    status: { type: "string", nullable: true },
    reason: { type: "string", nullable: true, enum: ["BANK_MISSING", "CONNECTION_REQUIRED", "LEGACY_QR", null] },
    reconciliationRequired: { type: "boolean" },
  });
  schemas.PayosStatus = object({ configured: { type: "boolean" }, status: { type: "string", nullable: true, enum: ["PENDING", "PROCESSING", "PAID", "CANCELLED", "EXPIRED", null] }, payment: { type: "object", nullable: true, additionalProperties: true, description: "QR, link thanh toán, số tiền và tài khoản nhận từ PayOS. Không chứa khóa API." } });
  for (const name of ["Login", "Session", "Error", "Pagination", "ShiftInput", "Shift"]) schemas[name] = base.components.schemas[name];
  const customer = "02. Khách hàng", shift = "03. Ca bán hàng", order = "04. Đơn bán", payment = "05. Xác nhận thanh toán";
  Object.assign(schemas, {
    CustomerInput: object({ name: { ...text(150), example: "Khách F04" }, phone: { ...text(20), example: "0901234567" }, code: { ...text(50), description: "Mã khách hàng, để trống khi chưa gán." }, address: text(255), note: { type: "string", maxLength: 1000 }, avatarUrl: { type: "string", maxLength: 1000 } }, ["name", "phone"]),
    Customer: object({ id: uuid, name: text(150), phone: text(20), businessId: uuid, code: { type: "string", nullable: true }, address: { type: "string", nullable: true }, note: { type: "string", nullable: true }, avatarUrl: { type: "string", nullable: true }, createdAt: { type: "string", format: "date-time", nullable: true }, updatedAt: { type: "string", format: "date-time", nullable: true } }),
    CustomerDebt: object({ id: uuid, code: text(50), createdAt: { type: "string", format: "date-time" }, totalAmount: money, paidAmount: money, remainingAmount: money }),
    CustomerDebts: object({ items: { type: "array", items: ref("CustomerDebt") } }),
    OrderInput: object({ orderCode: { ...text(50), example: "POS-F04-001" }, shiftId: uuid, customerId: uuid, items: { type: "array", minItems: 1, maxItems: 500, items: object({ variantId: uuid, quantity: { type: "integer", minimum: 1, maximum: 2147483647 } }, ["variantId", "quantity"]) } }, ["orderCode", "items"]),
    PromotionPreviewInput: object({ items: { type: "array", minItems: 1, maxItems: 500, items: object({ variantId: uuid, quantity: { type: "integer", minimum: 1, maximum: 2147483647 } }, ["variantId", "quantity"]) } }, ["items"]),
    PromotionPreview: object({ totalGrossAmount: money, discountAmount: money, totalNetAmount: money, promotion: { type: "object", nullable: true, properties: { id: uuid, name: text(150) } }, lineDiscounts: { type: "object", additionalProperties: money } }),
    PaymentInput: object({ confirmed: { type: "boolean", enum: [true], description: "Chỉ gửi true sau khi đã xác nhận thu đủ tiền hoặc đơn được giảm 100%." }, paymentMethod: { type: "string", enum: ["CASH", "BANK_TRANSFER"] }, amount: { ...money, description: "Đúng tổng đơn, không phải số tiền khách đưa." }, paymentReference: text(100), cashReceived: { ...money, description: "Tiền khách đưa khi thanh toán tiền mặt, phải đủ tổng đơn. Server tính và lưu changeAmount = cashReceived - amount. Bỏ trống ở client cũ sẽ lưu null, không suy đoán tiền khách đưa. Không gửi cho chuyển khoản hoặc đơn giảm 100%." } }, ["confirmed", "paymentMethod", "amount"]),
    OrderItem: object({
      id: uuid,
      variantId: uuid,
      lotItemId: { ...uuid, nullable: true },
      quantity: { type: "integer" },
      unitPrice: money,
      unitCost: money,
      discountAmount: money,
      subtotal: money,
      variant: object({ sku: text(100), template: object({ name: text(255) }) }),
      lotItem: { ...object({ expirationDate: { type: "string", format: "date-time" }, lot: object({ lotNumber: text(100) }) }), nullable: true },
    }),
    Payment: object({ id: uuid, orderId: uuid, shiftId: uuid, paymentMethod: { type: "string", enum: ["CASH", "BANK_TRANSFER", "PROMOTION"] }, amount: money, paymentReference: { type: "string", nullable: true }, cashReceived: { ...money, nullable: true }, changeAmount: { ...money, nullable: true, description: "Tiền thối lại do server tính. Null ở dữ liệu cũ hoặc khi không thanh toán tiền mặt." }, createdAt: { type: "string", format: "date-time" } }),
    Order: object({ id: uuid, businessId: uuid, shiftId: uuid, cashierId: uuid, orderCode: text(50), customerId: { ...uuid, nullable: true }, promotionId: { ...uuid, nullable: true }, promotionSnapshot: { type: "object", nullable: true, additionalProperties: true }, status: { type: "string", enum: ["DRAFT", "COMPLETED", "CANCELLED"] }, totalGrossAmount: money, totalNetAmount: money, discountAmount: money, totalCogsAmount: money, grossProfit: { type: "string", description: "Có thể âm khi bán dưới giá vốn." }, customer: { type: "object", nullable: true, additionalProperties: true }, cashier: { type: "object", nullable: true, additionalProperties: true, description: "Người tạo đơn: id, fullName, email." }, orderItems: { type: "array", items: ref("OrderItem") }, orderPayments: { type: "array", items: ref("Payment") } }),
    OrderSummary: object({ orderCount: { type: "integer", description: "Số hóa đơn khớp bộ lọc, gồm cả đơn đã hủy." }, revenueOrderCount: { type: "integer", description: "Số hóa đơn được tính doanh thu (loại CANCELLED)." }, totalNetAmount: { ...money, description: "Tổng khách cần trả của các hóa đơn được tính doanh thu." }, totalDiscountAmount: { ...money, description: "Tổng giảm giá của các hóa đơn được tính doanh thu." } }),
    OrderDetail: { allOf: [ref("Order"), object({ inventoryLedger: { type: "array", items: { type: "object", additionalProperties: true } } })] },
    Orders: object({ items: { type: "array", items: ref("Order") }, pagination: ref("Pagination"), summary: ref("OrderSummary") }),
    OrderListItem: object({ id: uuid, orderCode: text(50), status: { type: "string", enum: ["DRAFT", "COMPLETED", "CANCELLED"] }, totalNetAmount: money, createdAt: { type: "string", format: "date-time" }, customer: { type: "object", nullable: true, additionalProperties: true }, cashier: { type: "object", nullable: true, additionalProperties: true }, orderPayments: { type: "array", items: object({ paymentMethod: { type: "string", enum: ["CASH", "BANK_TRANSFER", "PROMOTION"] } }) }, itemsSummary: { type: "string" }, returnCount: { type: "integer" }, returnedAmount: { type: "number" } }),
    CompactOrders: object({ items: { type: "array", items: ref("OrderListItem") }, pagination: ref("Pagination"), summary: ref("OrderSummary") }),
    Customers: object({ items: { type: "array", items: ref("Customer") }, pagination: ref("Pagination") }),
  });
  return {
    openapi: "3.0.3", info: { title: "fo4", version: "1.0.0", description: "F04 — Bán hàng tại quầy và thanh toán. Đăng nhập → lấy SKU → mở ca → tạo đơn DRAFT → áp dụng tự động một khuyến mãi phù hợp nhất → xác nhận thanh toán → đối chiếu đơn/kho/ledger. Đơn nháp không giữ chỗ hoặc giảm tồn; FEFO và giới hạn lượt khuyến mãi được kiểm tra lại khi thanh toán. Đơn được giảm 100% có thể hoàn tất mà không ghi nhận dòng tiền. Chuyển khoản dùng QR ngân hàng riêng theo cửa hàng; tự xác minh tiền qua kết nối PayOS riêng theo cửa hàng. Giao dịch PayOS cũ vẫn yêu cầu trạng thái PAID. Xác minh bằng API và webhook có chữ ký. Token chỉ lưu trong bộ nhớ trang. Swagger chuẩn bị/đối chiếu kho cần thêm inventory.read." },
    servers: [{ url: "/api" }], security: [{ bearerAuth: [] }], components: { securitySchemes: base.components.securitySchemes, schemas },
    tags: ["00. Đăng nhập", "01. Chuẩn bị và đối chiếu", customer, shift, order, payment].map(name => ({ name })),
    paths: {
      ...prepare,
      "/sales/customers": { get: op("fo4Customers", customer, "Tìm khách hàng", ref("Customers"), { parameters: paging }), post: op("fo4CreateCustomer", customer, "Tạo khách hàng (tùy chọn)", ref("Customer"), { input: "CustomerInput", write: true, status: 201 }) },
      "/sales/customers/{id}": { get: op("fo4Customer", customer, "Chi tiết khách hàng", ref("Customer"), { parameters: id }), patch: op("fo4UpdateCustomer", customer, "Cập nhật hồ sơ khách hàng", ref("Customer"), { input: "CustomerInput", parameters: id, write: true }) },
      "/sales/customers/{id}/debt": { get: op("fo4CustomerDebt", customer, "Công nợ từng hóa đơn của khách hàng", ref("CustomerDebts"), { parameters: [...id, query("from", { type: "string", format: "date" }), query("to", { type: "string", format: "date" })] }) },
      "/sales/cash-shifts/current": { get: op("fo4CurrentShift", shift, "Ca OPEN của chính người thao tác hoặc null", { ...ref("Shift"), nullable: true }) },
      "/sales/cash-shifts": { post: op("fo4OpenShift", shift, "Mở ca hoặc dùng lại ca OPEN hiện có", ref("Shift"), { input: "ShiftInput", write: true }) },
      "/sales/orders/promotion-preview": { post: op("fo4PromotionPreview", order, "Xem trước giá trị đơn và khuyến mãi tự động phù hợp nhất", ref("PromotionPreview"), { input: "PromotionPreviewInput" }) },
      "/sales/orders": { get: op("fo4Orders", order, "Danh sách đơn bán", { anyOf: [ref("Orders"), ref("CompactOrders")] }, { parameters: [...paging, query("compact", { type: "boolean", default: false, description: "true: chỉ tải dữ liệu dùng cho danh sách, bỏ các dòng sản phẩm chi tiết. Giữ tên khách, tên sản phẩm tóm tắt, phương thức thanh toán và thống kê." }), query("status", { type: "string", enum: ["DRAFT", "COMPLETED", "CANCELLED"] }), query("from", { type: "string", format: "date" }), query("to", { type: "string", format: "date" }), query("sort", { type: "string", enum: ["createdAt_desc", "createdAt_asc", "code_asc", "code_desc", "amount_desc", "amount_asc"], default: "createdAt_desc" })] }), post: op("fo4CreateOrder", order, "Tạo đơn nháp, kiểm tra tồn, chưa trừ kho", ref("Order"), { input: "OrderInput", write: true, status: 201 }) },
      "/sales/orders/{id}": { get: op("fo4Order", order, "Chi tiết đơn, thanh toán và ledger xuất bán", ref("OrderDetail"), { parameters: [...id, query("includeLedger", { type: "boolean", default: true, description: "false: tải bill cùng khách hàng, thanh toán và đổi/trả trong một truy vấn; inventoryLedger trả mảng rỗng. Chỉ bật true khi đối chiếu xuất kho." })] }) },
      "/sales/orders/{id}/payments": { post: op("fo4Pay", payment, "Xác nhận thu đủ tiền, FEFO và hoàn tất đơn", ref("Order"), { input: "PaymentInput", parameters: id, write: true }) },
      "/sales/orders/{id}/bank-transfer": {
        get: op("fo4BankTransferStatus", payment, "Xem QR của đơn, không trả cấu hình ngân hàng riêng", ref("BankTransferStatus"), { parameters: id, write: true }),
        post: op("fo4CreateBankTransfer", payment, "Tạo QR theo ngân hàng cửa hàng, hoặc gửi thông báo yêu cầu chủ bổ sung", ref("BankTransferStatus"), { parameters: id, write: true }),
      },
      "/sales/orders/{id}/bank-transfer/confirm": { post: op("fo4ConfirmBankTransfer", payment, "Chủ cửa hàng đối soát QR thủ công cũ, không dùng cho luồng tự động", object({ completed: { type: "boolean" } }), { input: "BankTransferConfirm", parameters: id, write: true }) },
      "/sales/orders/{id}/bank-transfer/check": { post: op("fo4AutomaticBankTransfer", payment, "Tự xác minh nhận đủ tiền từ PayOS, hoàn tất đơn và xuất kho đúng một lần; không nhận xác nhận thanh toán từ client", ref("BankTransferStatus"), { parameters: id, write: true }) },
      "/sales/orders/{id}/payos": {
        get: op("fo4PayosStatus", payment, "Kiểm tra trạng thái PayOS, không ghi nhận thanh toán", ref("PayosStatus"), { parameters: id, write: true }),
        post: op("fo4CreatePayos", payment, "Khôi phục QR/link PayOS cho giao dịch cũ đã có mã; không tạo giao dịch mới bằng cấu hình chung", ref("PayosStatus"), { parameters: id, write: true }),
      },
      "/sales/orders/{id}/payos/confirm": { post: op("fo4ConfirmPayos", payment, "Xác minh PayOS nhận đủ tiền rồi hoàn tất đơn và xuất kho", object({ completed: { type: "boolean" } }), { parameters: id, write: true }) },
      "/sales/orders/{id}/cancel": { post: op("fo4Cancel", order, "Hủy đơn nháp chưa thanh toán", ref("Order"), { parameters: id, write: true }) },
    },
  };
}
