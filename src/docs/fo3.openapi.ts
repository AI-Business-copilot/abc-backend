type Schema = Record<string, unknown>;
const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const uuid = { type: "string", format: "uuid" };
const day = { type: "string", format: "date" };
const text = (maxLength: number) => ({ type: "string", minLength: 1, maxLength });
const money = { type: "string", pattern: "^\\d{1,10}(\\.\\d{1,2})?$", example: "50000.00", description: "Decimal không âm, tối đa 2 số lẻ, nhỏ hơn 10 tỷ." };
const totalMoney = { ...money, pattern: "^\\d{1,12}(\\.\\d{1,2})?$", description: "Decimal không âm, tối đa 2 số lẻ, nhỏ hơn 1 nghìn tỷ." };
const quantity = { type: "integer", minimum: 1, maximum: 2147483647 };
const purchaseUnitFields = {
  purchaseUnit: { ...text(50), nullable: true, description: "Tên đơn vị mua do người dùng khai báo. Không suy ra quy đổi từ tên lô/thùng/kiện." },
  purchaseQty: { ...quantity, nullable: true },
  unitsPerPurchase: { ...quantity, nullable: true, description: "Số đơn vị cơ sở của SKU trong mỗi đơn vị mua. Chứng từ lưu snapshot quy cách, có thể điền sẵn từ danh mục NCC." },
  purchasePrice: { ...money, nullable: true, description: "Giá mỗi đơn vị mua; với nhóm nhiều SKU là phần giá của SKU này." },
  purchaseGroup: { ...text(100), nullable: true, description: "Nhãn gom các dòng SKU trong cùng kiện. Tồn kho và giá trị vẫn ghi riêng từng SKU." },
};
const orderUnitFields = { ...purchaseUnitFields, purchaseQty: { ...quantity, minimum: 0, nullable: true, description: "Số thùng/lô. Có thể 0 nếu có extraQty > 0." }, extraQty: { ...quantity, nullable: true, description: "Số sản phẩm lẻ đi kèm cùng SKU; cộng vào orderedQty." }, extraPrice: { ...money, nullable: true, description: "Giá mỗi sản phẩm lẻ; đi cùng extraQty." } };
const object = (properties: Schema, required: string[] = []): Schema => ({ type: "object", properties, required });
const lines = (schema: Schema) => ({ type: "array", minItems: 1, maxItems: 500, items: schema });
const query = (name: string, schema: Schema, required = false) => ({ name, in: "query", required, schema });
const idParameter = { name: "id", in: "path", required: true, schema: uuid, description: "ID chứng từ/NCC trong cửa hàng hiện tại." };
const paging = [query("page", { type: "integer", minimum: 1, maximum: 1000000, default: 1 }), query("pageSize", { type: "integer", minimum: 1, maximum: 100, default: 20 }), query("search", { type: "string", maxLength: 255 })];
const orderStatuses = ["DRAFT", "ORDERED", "PARTIALLY_RECEIVED", "COMPLETED", "CLOSED_SHORT", "CANCELLED"];
const receiptStatuses = ["RECEIVED", "CANCELLED"];
const filters = (statuses: string[]) => [...paging, query("supplierId", uuid), query("status", { type: "string", enum: statuses }), query("from", day), query("to", day)];
const body = (schema: string, example?: unknown) => ({ required: true, content: { "application/json": { schema: ref(schema), ...(example ? { example } : {}) } } });
const importBody = (confirm = false) => ({ required: true, content: { "multipart/form-data": { schema: object({
  file: { type: "string", format: "binary", description: "File .xlsx hoặc CSV UTF-8, tối đa 5 MB và 500 dòng dữ liệu." },
  mapping: { type: "string", maxLength: 4096, description: 'JSON ánh xạ chỉ số cột từ 1. Thêm unitsPerPurchase cho số sản phẩm mỗi lần gửi; purchaseUnit là tên tùy chọn (mặc định Lô). suggestedRetailPrice là giá bán đề xuất cho 1 sản phẩm, ô có số sẽ cập nhật giá bán. File không có cột quy cách giữ quy cách đã lưu.' },
  priceBasis: { type: "string", enum: ["base", "purchase"], description: "base: giá mỗi sản phẩm; purchase: giá cả thùng/lô. FE mặc định base. Client cũ bỏ trường này vẫn dùng purchase khi ánh xạ purchaseUnit, còn lại base. Xác nhận gửi cùng giá trị từ preview." },
  ...(confirm ? { digest: { type: "string", pattern: "^[a-f0-9]{64}$", description: "Digest của bản preview với cùng file và mapping." } } : {}),
}, confirm ? ["file", "mapping", "digest"] : ["file"]) } } });
const json = (schema: Schema, description: string) => ({ description, content: { "application/json": { schema } } });
const list = (name: string) => object({ items: { type: "array", items: ref(name) }, pagination: ref("Pagination") });
const purchaseDescription = "Cần membership cửa hàng, inventory.read + finance.read. businessId được lấy từ membership; gửi businessId cửa hàng khác trả 403.";

function operation(operationId: string, tag: string, summary: string, response: Schema, options: {
  parameters?: unknown[]; requestBody?: unknown; status?: number; description?: string; write?: boolean; public?: boolean;
} = {}) {
  return {
    operationId, tags: [tag], summary,
    description: [tag.startsWith("0") && !["00. Đăng nhập", "01. Chuẩn bị và đối chiếu"].includes(tag) ? purchaseDescription : "", options.write ? "Quyền bổ sung: inventory.receive." : "", options.description].filter(Boolean).join("\n\n"),
    ...(options.public ? { security: [] } : {}),
    ...(options.parameters ? { parameters: options.parameters } : {}),
    ...(options.requestBody ? { requestBody: options.requestBody } : {}),
    responses: {
      [options.status ?? 200]: json(response, "Thành công"),
      ...Object.fromEntries(Object.entries({ 400: "Dữ liệu đầu vào không hợp lệ", 401: "Thiếu token hoặc token hết hạn", 403: "Thiếu quyền hoặc sai cửa hàng", 404: "Không tìm thấy dữ liệu trong cửa hàng", 409: "Xung đột trạng thái, dữ liệu đã thay đổi hoặc trùng mã", 503: "Dịch vụ xác thực hoặc khóa nháp chưa sẵn sàng" }).map(([code, description]) => [code, json(ref("Error"), description)])),
    },
  };
}

const supplierTag = "02. Nhà cung cấp";
const orderTag = "03. Đơn đặt mua";
const shiftTag = "04. Ca tiền mặt";
const receiptTag = "05. Nhận hàng và nháp";
const paymentTag = "06. Thanh toán và sửa phiếu";
const debtTag = "07. Đối soát công nợ";
const prepareTag = "01. Chuẩn bị và đối chiếu";

const orderProperties = { poCode: { ...text(50), example: "PO-FO3-001" }, supplierId: uuid, orderDate: day, expectedDeliveryDate: day, items: lines(ref("OrderItemInput")) };
const receiptExample = { receiptCode: "PR-FO3-001", paidAmount: "0.00", items: [{ poItemId: "11111111-1111-4111-8111-111111111111", receivedQty: 4, actualCost: "50000.00" }] };
const supplierFields = { name: text(255), phone: { ...text(20), nullable: true }, contactPerson: { ...text(100), nullable: true }, supplierCode: { ...text(50), nullable: true }, email: { ...text(255), format: "email", nullable: true }, address: { type: "string", nullable: true, maxLength: 5000 }, taxCode: { ...text(30), nullable: true }, note: { type: "string", nullable: true, maxLength: 5000 }, isActive: { type: "boolean", default: true } };
const schemas: Record<string, Schema> = {
  Error: object({ error: { type: "string" } }),
  Pagination: object({ page: { type: "integer" }, pageSize: { type: "integer" }, total: { type: "integer" }, totalPages: { type: "integer" } }),
  Login: object({ email: { type: "string", format: "email" }, password: { type: "string", format: "password", minLength: 1 }, gotrue_meta_security: object({ captcha_token: { type: "string", description: "Gửi nếu dự án Supabase bật CAPTCHA." } }) }, ["email", "password"]),
  Session: object({ access_token: { type: "string" }, token_type: { type: "string" }, expires_in: { type: "integer" }, refresh_token: { type: "string" }, user: { type: "object", additionalProperties: true } }),
  SupplierInput: { ...object({ ...supplierFields, returnPolicies: { type: "array", maxItems: 500, items: ref("ReturnPolicyInput"), description: "Chính sách đổi trả cận date nhập cùng form; kiểm tra trước khi ghi và lưu cùng NCC." } }, ["name"]), additionalProperties: false },
  SupplierUpdate: { ...object({ ...supplierFields, returnPolicies: { type: "array", maxItems: 500, items: ref("ReturnPolicyInput"), description: "Gửi thì thay toàn bộ danh sách chính sách đổi trả." } }), minProperties: 1, additionalProperties: false },
  ReturnPolicyInput: {
    ...object({
      variantId: { ...uuid, nullable: true, description: "Bỏ trống: áp dụng cho mọi sản phẩm của NCC. Có SKU: ghi đè dòng mặc định; SKU phải theo dõi lô." },
      returnable: { type: "boolean", description: "NCC có nhận trả hàng cận date không." },
      refundPct: { type: "number", minimum: 0, maximum: 100, nullable: true, description: "Bắt buộc khi nhận trả: % giá vốn được hoàn, tối đa 2 số lẻ." },
      minDaysLeft: { type: "integer", minimum: 0, maximum: 3650, nullable: true, description: "Bắt buộc khi nhận trả: lô được trả khi còn ít nhất số ngày này trước hạn dùng." },
      maxDaysLeft: { type: "integer", minimum: 1, maximum: 3650, nullable: true, description: "Bắt buộc khi nhận trả: lô được trả khi còn nhiều nhất số ngày này; mở sớm hơn mốc xử lý của SKU thì lô được cảnh báo sớm hơn." },
      packSize: { type: "integer", minimum: 1, nullable: true, description: "Số đơn vị trong một lốc/thùng; chỉ ở dòng SKU." },
      minOrderQty: { type: "integer", minimum: 1, nullable: true, description: "Dòng đặt hàng phải đặt ít nhất số này (bội số của packSize: 12, 24, 36…) thì lô mới được trả." },
      maxReturnQty: { type: "integer", minimum: 1, nullable: true, description: "Tối đa số đơn vị mỗi SKU được trả trong một chu kỳ; đi cùng returnCycle." },
      returnCycle: { type: "string", enum: ["DAYS_7", "DAYS_14", "MONTH", "YEAR"], nullable: true, description: "DAYS_7/DAYS_14: 7 or 14 days back including today; MONTH/YEAR: calendar month or year" },
      documentRef: { type: "string", maxLength: 255, nullable: true, description: "Số hoặc tên văn bản chính sách của NCC." },
      note: { type: "string", maxLength: 1000, nullable: true },
    }, ["returnable"]),
    additionalProperties: false,
  },
  ReturnPolicy: object({ id: uuid, variantId: { ...uuid, nullable: true }, variant: { type: "object", nullable: true, additionalProperties: true }, returnable: { type: "boolean" }, refundPct: { type: "number", nullable: true }, minDaysLeft: { type: "integer", nullable: true }, maxDaysLeft: { type: "integer", nullable: true }, packSize: { type: "integer", nullable: true }, minOrderQty: { type: "integer", nullable: true }, maxReturnQty: { type: "integer", nullable: true }, returnCycle: { type: "string", nullable: true }, documentRef: { type: "string", nullable: true }, note: { type: "string", nullable: true }, updatedAt: { type: "string", format: "date-time" } }),
  ReturnPolicies: object({ policies: { type: "array", items: ref("ReturnPolicy") } }),
  ReturnTermsInput: {
    ...object({
      nearExpiryReturnable: { type: "boolean", nullable: true },
      nearExpiryRefundPct: { type: "number", minimum: 0, maximum: 100, nullable: true },
      nearExpiryMinDays: { type: "integer", minimum: 0, maximum: 3650, nullable: true },
      nearExpiryMaxDays: { type: "integer", minimum: 0, maximum: 3650, nullable: true },
    }),
    additionalProperties: false,
  },
  Supplier: object({ id: uuid, ...supplierFields, debtAmount: { type: "string", nullable: true } }),
  SupplierTaxLookup: object({ taxCode: text(30), name: text(255), address: { type: "string", maxLength: 5000 }, source: { type: "string" } }),
  SupplierImportPreview: object({ priceBasis: { type: "string", enum: ["base", "purchase"] }, headers: { type: "array", items: { type: "string" } }, mapping: { type: "object", additionalProperties: { type: "integer", minimum: 1 } }, issues: { type: "array", items: { type: "string" } }, digest: { type: "string", pattern: "^[a-f0-9]{64}$" }, valid: { type: "boolean" }, items: { type: "array", items: object({ row: { type: "integer" }, sku: { type: "string" }, name: { type: "string" }, price: money, unit: { type: "string" }, basePrice: { ...money, nullable: true },
    suggestedRetailPrice: { ...money, nullable: true, description: "Giá bán đề xuất của NCC cho 1 sản phẩm. Có số thì áp dụng vào giá bán sản phẩm; null giữ giá hiện tại, SKU mới dùng 0." },
    currentSellingPrice: { ...money, nullable: true, description: "Giá bán hiện tại của SKU, null nếu SKU mới." },
    purchaseUnit: purchaseUnitFields.purchaseUnit, unitsPerPurchase: purchaseUnitFields.unitsPerPurchase, purchasePrice: purchaseUnitFields.purchasePrice, action: { type: "string", enum: ["create", "link", "update"] }, currentName: { type: "string", nullable: true }, error: { type: "string" } }) } }),
  SupplierImportResult: object({ created: { type: "integer" }, linked: { type: "integer" }, updated: { type: "integer" }, total: { type: "integer" } }),
  SupplierProductInput: { ...object({ variantId: uuid, supplyPrice: { ...money, description: "Giá mỗi đơn vị tồn kho. Nếu có purchasePrice phải khớp giá quy đổi, làm tròn HALF_UP đến 2 số lẻ." }, purchaseUnit: { ...text(50), nullable: true }, unitsPerPurchase: { ...quantity, nullable: true }, purchasePrice: { ...money, nullable: true }, supplierSku: { ...text(100), nullable: true }, supplierProductName: { ...text(255), nullable: true }, minOrderQty: quantity, orderMultiple: quantity, leadTimeDays: { type: "integer", minimum: 0, maximum: 2147483647, nullable: true }, isActive: { type: "boolean" }, isPreferred: { type: "boolean" }, note: { type: "string", nullable: true, maxLength: 5000 } }, ["variantId"]), anyOf: [{ required: ["supplyPrice"] }, { required: ["purchaseUnit", "unitsPerPurchase", "purchasePrice"] }], additionalProperties: false },
  SupplierProduct: object({ id: uuid, sku: text(100), supplyPrice: { ...money, nullable: true }, catalog: { type: "object", nullable: true, additionalProperties: true }, lastPurchase: { type: "object", nullable: true, additionalProperties: true } }),
  OrderItemInput: object({ variantId: uuid, orderedQty: quantity, unitPrice: money, ...orderUnitFields }, ["variantId", "orderedQty", "unitPrice"]),
  OrderInput: object(orderProperties, ["poCode", "supplierId", "expectedDeliveryDate", "items"]),
  OrderUpdate: { ...object(orderProperties), minProperties: 1, additionalProperties: false },
  OrderSummary: object({ id: uuid, poCode: { type: "string" }, supplierId: uuid, supplier: object({ id: uuid, name: { type: "string" } }), status: { type: "string", enum: orderStatuses }, orderDate: day, expectedDeliveryDate: { ...day, nullable: true }, totals: object({ orderedQty: { type: "integer" }, receivedQty: { type: "integer" }, orderedAmount: totalMoney, receivedAmount: totalMoney, paidAmount: totalMoney, debtAmount: totalMoney }) }),
  Order: object({ id: uuid, poCode: { type: "string" }, supplierId: uuid, status: { type: "string", enum: orderStatuses }, orderDate: day, expectedDeliveryDate: { ...day, nullable: true }, purchaseOrderItems: { type: "array", items: object({ id: uuid, variantId: uuid, orderedQty: quantity, receivedQty: { type: "integer" }, remainingQty: { type: "integer" }, unitPrice: money, ...orderUnitFields, subtotal: totalMoney }) }, purchaseReceipts: { type: "array", items: ref("Receipt") }, totals: object({ orderedQty: { type: "integer" }, receivedQty: { type: "integer" }, orderedAmount: totalMoney, receivedAmount: totalMoney, paidAmount: totalMoney, debtAmount: totalMoney }) }),
  ReceiptItemInput: object({ poItemId: uuid, receivedQty: quantity, actualCost: money, ...purchaseUnitFields, lotNumber: text(100), manufacturingDate: day, expirationDate: { ...day, description: "SKU quản lý lô bắt buộc số lô và hạn dùng; hạn dùng không trước hôm nay theo UTC+7. SKU không quản lý lô không gửi trường lô." } }, ["poItemId", "receivedQty", "actualCost"]),
  ReceiptInput: object({ receiptCode: { ...text(50), example: "PR-FO3-001" }, paidAmount: { ...totalMoney, default: "0.00" }, shiftId: { ...uuid, description: "Tùy chọn: ca OPEN của chính người thao tác. Trả tiền > 0 cần có ca OPEN." }, items: lines(ref("ReceiptItemInput")) }, ["receiptCode", "items"]),
  Receipt: object({ documentSnapshot: { type: "object", nullable: true, additionalProperties: true, description: "Versioned printable identities saved atomically on receiving. Null on legacy receipts; current persisted quantities, prices and payments remain authoritative." }, business: { type: "object", additionalProperties: true, description: "Current business details for printing legacy receipts." }, id: uuid, receiptCode: { type: "string" }, poId: uuid, supplierId: uuid, status: { type: "string", enum: receiptStatuses }, receivedAt: { type: "string", format: "date-time" }, totalAmount: totalMoney, paidAmount: totalMoney, debtAmount: totalMoney, purchaseReceiptItems: { type: "array", items: object({ id: uuid, poItemId: uuid, variantId: uuid, lotId: { ...uuid, nullable: true }, receivedQty: quantity, actualCost: money, ...purchaseUnitFields, subtotal: totalMoney, lot: { type: "object", nullable: true, additionalProperties: true }, poItem: { type: "object", additionalProperties: true }, inventoryLedger: { type: "array", items: { type: "object", additionalProperties: true } } }) } }),
  Draft: object({ status: { type: "string", enum: ["DRAFT"] }, persisted: { type: "boolean", enum: [false] }, draftToken: { type: "string" }, expiresAt: { type: "string", format: "date-time" }, receipt: { type: "object", additionalProperties: true }, totalAmount: totalMoney, debtAmount: totalMoney }),
  ConfirmDraft: object({ draftToken: { type: "string", minLength: 1, maxLength: 90000 } }, ["draftToken"]),
  PaymentInput: object({ paidAmount: { ...totalMoney, description: "TỔNG đã trả mới, không phải phần trả thêm. Không được giảm hoặc vượt tổng phiếu." }, shiftId: uuid }, ["paidAmount"]),
  CorrectionInput: object({ expectedTotalAmount: totalMoney, items: lines(object({ id: { ...uuid, description: "PurchaseReceiptItem.id, không phải poItemId." }, expectedReceivedQty: quantity, expectedActualCost: money, receivedQty: quantity, actualCost: money, ...purchaseUnitFields }, ["id", "expectedReceivedQty", "expectedActualCost", "receivedQty", "actualCost"])) }, ["expectedTotalAmount", "items"]),
  ShiftInput: object({ openingCash: { ...money, default: "0.00" } }),
  Shift: object({ id: uuid, userId: uuid, status: { type: "string", enum: ["OPEN", "CLOSED"] }, openingCash: money, openedAt: { type: "string", format: "date-time" } }),
  PaymentHistory: object({ receiptId: uuid, paidAmount: totalMoney, recordedPaymentAmount: totalMoney, untrackedPaidAmount: totalMoney, historyComplete: { type: "boolean" }, items: { type: "array", items: { type: "object", additionalProperties: true } } }),
  ReconcileInput: object({ apply: { type: "boolean", enum: [true] }, expectedDebtAmount: { type: "string", pattern: "^-?\\d{1,10}(\\.\\d{1,2})?$", example: "120000.00", description: "storedDebtAmount từ lần GET preview gần nhất; có thể âm." } }, ["apply", "expectedDebtAmount"]),
  Reconciliation: object({ supplierId: uuid, storedDebtAmount: { type: "string" }, receiptDebtAmount: { type: "string" }, vendorReturnCreditAmount: { type: "string" }, calculatedDebtAmount: { type: "string" }, difference: { type: "string" }, applied: { type: "boolean" }, basis: { type: "string" } }),
};

/** Runtime config only includes the public anon key, never the service-role key. */
export function createFo3Document() {
  const supabaseUrl = process.env.SUPABASE_URL;
  const anonKey = process.env.SUPABASE_ANON_KEY;
  return {
    openapi: "3.0.3",
    info: {
      title: "fo3", version: "1.0.0",
      description: `Swagger riêng cho F03: đặt mua, nhận hàng và thanh toán NCC.\n\n1. Mở POST /auth/v1/token, Try it out, nhập email/password rồi Execute. Swagger tự Authorize bằng access_token. Có thể dán token từ frontend vào nút Authorize.\n2. GET /auth/me để kiểm tra cửa hàng/quyền.\n3. Lấy SKU → tạo NCC → khai báo danh mục và giá chào → tạo PO → mở ca nếu trả tiền → nhận hàng → thanh toán → đối chiếu kho/nợ.\n\nThay các UUID mẫu bằng ID thật từ response trước; dùng mã PO/phiếu mới mỗi lần test. Tiền gửi bằng chuỗi decimal. Query ngày from/to bao gồm cả hai ngày theo UTC. Token chỉ giữ trong bộ nhớ trang, tải lại cần đăng nhập lại.${!supabaseUrl || !anonKey ? "\n\nChưa cấu hình SUPABASE_URL/SUPABASE_ANON_KEY trên backend: đăng nhập trực tiếp chưa sẵn sàng." : ""}`,
    },
    servers: [{ url: "/api", description: "Backend hiện tại" }],
    security: [{ bearerAuth: [] }],
    tags: ["00. Đăng nhập", prepareTag, supplierTag, orderTag, shiftTag, receiptTag, paymentTag, debtTag].map((name) => ({ name })),
    components: { securitySchemes: { bearerAuth: { type: "http", scheme: "bearer", bearerFormat: "JWT" } }, schemas },
    paths: {
      ...(supabaseUrl && anonKey ? {
        "/auth/v1/token": {
          post: {
            ...operation("fo3Login", "00. Đăng nhập", "Đăng nhập email/mật khẩu Supabase", ref("Session"), { public: true, requestBody: body("Login", { email: "your-email@example.com", password: "" }), description: "Dùng tài khoản đã tồn tại. Khi thành công Swagger tự gắn Bearer token cho các API backend. Nếu dùng Google, lấy access token từ frontend rồi dán vào Authorize." }),
            servers: [{ url: new URL(supabaseUrl).origin }],
            parameters: [query("grant_type", { type: "string", enum: ["password"], default: "password" }, true), { name: "apikey", in: "header", required: true, schema: { type: "string", default: anonKey }, description: "Public anon key của Supabase (được điền sẵn)." }],
          },
        },
      } : {}),
      "/health": { get: operation("fo3Health", prepareTag, "Kiểm tra server", object({ status: { type: "string" } }), { public: true }) },
      "/auth/me": { get: operation("fo3Me", "00. Đăng nhập", "Kiểm tra tài khoản, cửa hàng và quyền", object({ user: { type: "object", additionalProperties: true }, business: { type: "object", nullable: true, additionalProperties: true }, permissions: { type: "array", items: { type: "string" } }, platformRoles: { type: "array", items: { type: "string" } }, onboardingRequired: { type: "boolean" } })) },
      "/inventory/variants": { get: operation("fo3Variants", prepareTag, "Tìm SKU, tồn và giá vốn", { type: "object", additionalProperties: true }, { parameters: [query("search", { type: "string" }), query("categoryId", uuid), query("limit", { type: "integer", default: 20, maximum: 60 }), query("includeCategories", { type: "boolean", default: true }), query("pricedOnly", { type: "boolean", default: false })], description: "Cần inventory.read. Lấy ID SKU đang hoạt động để tạo PO. POS dùng pricedOnly=true để chỉ lấy SKU có giá niêm yết lớn hơn 0; bộ lọc áp dụng trước giới hạn kết quả, tổng SKU và số lượng theo danh mục. Mặc định tìm kho vẫn gồm SKU giá 0. Đặt includeCategories=false khi đã tải danh mục để bỏ truy vấn tổng hợp danh mục; categories trả về mảng rỗng, giá và tồn kho vẫn được truy vấn mới." }) },
      "/inventory/lots": { get: operation("fo3Lots", prepareTag, "Xem lô và tồn theo SKU", { type: "object", additionalProperties: true }, { parameters: [query("variantId", uuid, true)], description: "Cần inventory.read." }) },
      "/inventory/ledger": { get: operation("fo3Ledger", prepareTag, "Đối chiếu lịch sử nhập và điều chỉnh kho", { type: "object", additionalProperties: true }, { parameters: [...paging, query("type", { type: "string" }), query("from", day), query("to", day)], description: "Cần inventory.read. Ledger là lịch sử, không phải tồn hiện tại." }) },
      "/purchases/suppliers": {
        get: operation("fo3Suppliers", supplierTag, "Danh sách NCC và công nợ", list("Supplier"), { parameters: [...paging, query("isActive", { type: "string", enum: ["true", "false", "all"] })] }),
        post: operation("fo3CreateSupplier", supplierTag, "Tạo NCC", ref("Supplier"), { status: 201, write: true, requestBody: body("SupplierInput") }),
      },
      "/purchases/suppliers/{id}": { patch: operation("fo3UpdateSupplier", supplierTag, "Sửa hồ sơ / trạng thái NCC", ref("Supplier"), { parameters: [idParameter], write: true, requestBody: body("SupplierUpdate"), description: "Không sửa công nợ qua hồ sơ. Ngừng hợp tác chặn đặt mua mới; vẫn nhận và trả tiền cho đơn cũ." }) },
      "/purchases/suppliers/tax-lookup": { get: operation("fo3SupplierTaxLookup", supplierTag, "Tra cứu tên và địa chỉ theo mã số thuế", ref("SupplierTaxLookup"), { parameters: [query("taxCode", text(30), true)], write: true, description: "Chỉ đọc dữ liệu từ Casso IDKit, không lưu hồ sơ NCC. Cần inventory.receive và cấu hình CASSO_APP_ID/CASSO_APP_SECRET. Có thể trả 429 khi hết hạn mức." }) },
      "/purchases/suppliers/{id}/products/import/preview": { post: operation("fo3PreviewSupplierImport", supplierTag, "Xem trước nhập danh mục NCC từ Excel/CSV", ref("SupplierImportPreview"), { parameters: [idParameter], write: true, requestBody: importBody(), description: "Cần thêm products.manage. Chưa ghi dữ liệu. NCC phải đang hợp tác; sửa ánh xạ và xem trước lại nếu có lỗi." }) },
      "/purchases/suppliers/{id}/products/import/confirm": { post: operation("fo3ConfirmSupplierImport", supplierTag, "Xác nhận tạo/liên kết/cập nhật danh mục NCC", ref("SupplierImportResult"), { parameters: [idParameter], write: true, requestBody: importBody(true), description: "Cần thêm products.manage. Gửi cùng file, mapping và digest từ preview hợp lệ. Dữ liệu đổi trả 409, cần preview lại. Có giá bán đề xuất của NCC thì áp dụng cho SKU mới và đã có theo 1 sản phẩm; ô trống giữ giá hiện tại, SKU mới dùng 0. Không thay tồn kho hoặc giá vốn. Người dùng có thể chỉnh giá bán sau khi nhập." }) },
      "/purchases/suppliers/{id}/products": {
        get: operation("fo3SupplierProducts", supplierTag, "Danh mục cung cấp hoặc hàng đã mua", { ...list("SupplierProduct"), properties: { items: { type: "array", items: ref("SupplierProduct") }, supplier: ref("Supplier"), pagination: ref("Pagination") } }, { parameters: [idParameter, ...paging, query("kind", { type: "string", enum: ["catalog", "history"], default: "catalog" }), query("isActive", { type: "string", enum: ["true", "false", "all"], default: "true" })] }),
        put: operation("fo3SaveSupplierProduct", supplierTag, "Lưu giá chào và điều kiện cung cấp", { type: "object", additionalProperties: true }, { parameters: [idParameter], write: true, requestBody: body("SupplierProductInput"), description: "Kích hoạt lại dòng cũ. Lưu quy cách mặc định bằng đủ purchaseUnit, unitsPerPurchase, purchasePrice; supplyPrice vẫn là giá cơ sở. Gửi cả ba null và supplyPrice để chuyển về mua lẻ. Bỏ ba trường sẽ giữ quy cách hiện có và cập nhật giá mua theo giá cơ sở mới. Không đổi giá vốn / chứng từ. Tối đa một NCC ưu tiên hoạt động cho mỗi SKU." }),
      },
      "/purchases/suppliers/{id}/return-policies": {
        get: operation("fo3ReturnPolicies", supplierTag, "Chính sách đổi trả cận date của NCC", ref("ReturnPolicies"), { parameters: [idParameter], description: "Dòng mặc định (variantId null) trước, rồi từng SKU." }),
        put: operation("fo3SaveReturnPolicies", supplierTag, "Thay toàn bộ chính sách đổi trả cận date", ref("ReturnPolicies"), { parameters: [idParameter], write: true, requestBody: body("ReturnPolicies"), description: "Gửi { policies: [...ReturnPolicyInput] }. Dòng bỏ đi sẽ bị xóa. Lô đã nhập giữ điều kiện đã chụp lúc nhập; lô nhập sau áp dụng chính sách mới (đơn đặt dưới số lượng tối thiểu thì không được trả)." }),
      },
      "/purchases/suppliers/{id}/products/{variantId}": { delete: operation("fo3RetireSupplierProduct", supplierTag, "Ngừng cung cấp SKU", object({ removed: { type: "boolean" } }), { parameters: [idParameter, { name: "variantId", in: "path", required: true, schema: uuid }], write: true, description: "Ngừng cung cấp và bỏ ưu tiên, giữ dòng và lịch sử nhập." }) },
      "/purchases/orders": {
        get: operation("fo3Orders", orderTag, "Danh sách PO, SKU, đợt nhận và totals", { anyOf: [list("Order"), list("OrderSummary")] }, { parameters: [...filters(orderStatuses), query("view", { type: "string", enum: ["summary"], description: "summary: chỉ trả thông tin đơn, NCC và totals, không trả purchaseOrderItems/purchaseReceipts. Bỏ trống giữ response đầy đủ." })] }),
        post: operation("fo3CreateOrder", orderTag, "Tạo PO ở trạng thái ORDERED", ref("Order"), { status: 201, write: true, requestBody: body("OrderInput", { poCode: "PO-FO3-001", supplierId: "11111111-1111-4111-8111-111111111111", items: [{ variantId: "22222222-2222-4222-8222-222222222222", orderedQty: 10, unitPrice: "50000.00" }] }), description: "NCC và liên kết SKU phải đang hoạt động. Lượng đặt phải đạt tối thiểu và đúng bội số của NCC. Không lặp SKU. Tạo PO chưa làm thay đổi tồn kho/công nợ." }),
      },
      "/purchases/orders/{id}": {
        get: operation("fo3Order", orderTag, "Chi tiết PO", ref("Order"), { parameters: [idParameter] }),
        patch: operation("fo3UpdateOrder", orderTag, "Sửa PO chưa có phiếu nhận", ref("Order"), { parameters: [idParameter], write: true, requestBody: body("OrderUpdate", { items: [{ variantId: "22222222-2222-4222-8222-222222222222", orderedQty: 12, unitPrice: "49000.00" }] }), description: "Chỉ PO ORDERED chưa từng có phiếu nhận. Gửi items sẽ thay toàn bộ danh sách." }),
      },
      "/purchases/orders/{id}/confirm": { post: operation("fo3ConfirmOrder", orderTag, "X?c nh?n ??n nh?p nh?p", ref("Order"), { parameters: [idParameter], write: true, description: "X?c nh?n PO DRAFT th?nh ORDERED tr??c khi nh?n h?ng." }) },
      "/purchases/orders/{id}/cancel": { post: operation("fo3CancelOrder", orderTag, "Hủy PO chưa nhận", ref("Order"), { parameters: [idParameter], write: true, description: "Không cần body. Gửi lại sau thành công trả PO CANCELLED, không ghi thêm." }) },
      "/purchases/orders/{id}/close": { post: operation("fo3CloseOrder", orderTag, "Đóng phần giao thiếu", ref("Order"), { parameters: [idParameter], write: true, description: "Không cần body. Chỉ PO đã nhận một phần và còn thiếu; thành CLOSED_SHORT." }) },
      "/purchases/orders/{id}/receipts": { post: operation("fo3ReceiveOrder", receiptTag, "Nhận hàng ngay và nhập kho", ref("Receipt"), { status: 201, parameters: [idParameter], write: true, requestBody: body("ReceiptInput", receiptExample), description: "Cộng tồn, cập nhật giá vốn, công nợ và khoản chi trong cùng transaction. Có thể lặp poItemId để chia lô, tổng lượng không vượt phần còn thiếu." }) },
      "/purchases/orders/{id}/receipt-drafts": { post: operation("fo3PreviewReceipt", receiptTag, "Kiểm đếm nháp, chưa ghi dữ liệu", ref("Draft"), { status: 201, parameters: [idParameter], write: true, requestBody: body("ReceiptInput", receiptExample), description: "Token nháp sống 1 giờ, client tự giữ; không giữ chỗ mã/lượng. Cần PURCHASE_DRAFT_SECRET ít nhất 32 ký tự trên backend, nếu thiếu trả 503." }) },
      "/purchases/orders/{id}/receipt-drafts/confirm": { post: operation("fo3ConfirmReceipt", receiptTag, "Xác nhận token nháp và nhập kho", ref("Receipt"), { status: 201, parameters: [idParameter], write: true, requestBody: body("ConfirmDraft"), description: "Kiểm tra lại PO và điều kiện nhận trong transaction. PO thay đổi hoặc token hết hạn trả 409, cần preview lại." }) },
      "/purchases/receipts": { get: operation("fo3Receipts", receiptTag, "Danh sách phiếu nhận", list("Receipt"), { parameters: [...filters(receiptStatuses), query("poId", uuid)] }) },
      "/purchases/receipts/{id}": { get: operation("fo3Receipt", receiptTag, "Chi tiết phiếu, SKU/lô/PO và ledger", ref("Receipt"), { parameters: [idParameter] }) },
      "/purchases/receipts/{id}/payment": { patch: operation("fo3UpdatePayment", paymentTag, "Cập nhật tổng đã trả NCC", ref("Receipt"), { parameters: [idParameter], write: true, requestBody: body("PaymentInput", { paidAmount: "150000.00" }), description: "Gửi TỔNG đã trả. Khoản chi mới = tổng mới − tổng cũ. Cùng tổng không tạo thêm khoản chi. Trả thêm cần ca OPEN." }) },
      "/purchases/receipts/{id}/items/{itemId}/return-terms": { patch: operation("fo3UpdateReturnTerms", receiptTag, "Sửa điều kiện đổi trả cận date của một dòng lô đã nhập", { type: "object", additionalProperties: true }, { parameters: [idParameter, { name: "itemId", in: "path", required: true, schema: uuid }], write: true, requestBody: body("ReturnTermsInput"), description: "Chỉ dòng có lô của phiếu RECEIVED. Không đổi tồn kho, giá vốn hay công nợ; bỏ điều kiện số lượng đặt tối thiểu của chính sách cho dòng này." }) },
      "/purchases/receipts/{id}/payments": { get: operation("fo3PaymentHistory", paymentTag, "Lịch sử các khoản chi cho phiếu", ref("PaymentHistory"), { parameters: [idParameter] }) },
      "/purchases/receipts/{id}/items": { patch: operation("fo3CorrectReceipt", paymentTag, "Sửa lượng/giá phiếu đã nhận", ref("Receipt"), { parameters: [idParameter], write: true, requestBody: body("CorrectionInput", { expectedTotalAmount: "200000.00", items: [{ id: "11111111-1111-4111-8111-111111111111", expectedReceivedQty: 4, expectedActualCost: "50000.00", receivedQty: 3, actualCost: "49000.00" }] }), description: "Cần thêm inventory.adjust. Dùng expected từ phiếu hiện tại; chưa có giao dịch kho tiếp theo trên SKU. Chỉ gửi dòng sửa; không thêm/xóa dòng hoặc đổi SKU/lô. Dữ liệu cũ không khớp trả 409." }) },
      "/purchases/cash-shifts": { post: operation("fo3OpenShift", shiftTag, "Mở hoặc lấy ca OPEN của chính người thao tác", ref("Shift"), { write: true, requestBody: { ...body("ShiftInput", { openingCash: "0.00" }), required: false }, description: "Trả 200 kể cả khi mở ca mới. Gửi lại trả ca đang OPEN, không cộng thêm openingCash." }) },
      "/purchases/cash-shifts/current": { get: operation("fo3CurrentShift", shiftTag, "Ca OPEN hiện tại hoặc null", { ...schemas.Shift, nullable: true }) },
      "/purchases/suppliers/{id}/debt-reconciliation": {
        get: operation("fo3PreviewDebt", debtTag, "Preview công nợ tính lại, không ghi dữ liệu", ref("Reconciliation"), { parameters: [idParameter], description: "Công nợ = nợ phiếu RECEIVED − giá trị trả NCC COMPLETED. Không gồm nợ đầu kỳ/điều chỉnh ngoài chứng từ." }),
        post: operation("fo3ApplyDebt", debtTag, "Áp dụng công nợ từ chứng từ", ref("Reconciliation"), { parameters: [idParameter], write: true, requestBody: body("ReconcileInput"), description: "Lấy expectedDebtAmount từ storedDebtAmount ở GET preview. Nợ thay đổi sau preview trả 409. Response báo storedDebtAmount/difference trước áp dụng." }),
      },
    },
  };
}
