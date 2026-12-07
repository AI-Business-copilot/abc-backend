/**
 * The demo shop's base data: staff, categories, products and SKUs, suppliers with their price lists and return terms,
 * cash book categories. Everything goes through the same services the app uses. Running it again only adds what is
 * missing (products are found by their code), and it never deletes or changes what is there.
 *
 *   npm run demo:base -- --business <business_id> [--at YYYY-MM-DD]
 */
import { prisma } from "../../src/shared/infrastructure/database/prisma.client";
import { cashbookService } from "../../src/modules/cashbook/cashbook.service";
import { CategoriesService } from "../../src/modules/categories/categories.service";
import { employeesService } from "../../src/modules/hr/employees.service";
import { AttributesService } from "../../src/modules/products/services/attributes.service";
import { ProductTemplatesService } from "../../src/modules/products/services/product-templates.service";
import { VariantGeneratorService } from "../../src/modules/products/services/variant-generator.service";
import { purchasesWriteService } from "../../src/modules/purchases/purchases-write.service";
import { supplierProductsService } from "../../src/modules/purchases/supplier-products.service";
import {
  CATEGORIES, EXPENSE_CATEGORIES, NOT_RETURNABLE, OTHER_OFFERS, PRODUCTS, STAFF, SUPPLIERS,
  productByCode, supplierByKey, variantKey, variantsOf, type ProductSpec, type SupplierKey,
} from "./catalog";

export interface Member { id: string; authUserId: string; fullName: string }
export interface VariantRef { id: string; key: string; product: ProductSpec; templateId: string; share: number }

export interface Base {
  businessId: string;
  owner: Member;
  staff: Array<Member & { employeeId: string; salary: number }>;
  categories: Map<string, string>;
  templates: Map<string, string>;
  variants: Map<string, VariantRef>;
  suppliers: Map<SupplierKey, string>;
}

const categoriesService = new CategoriesService();
const attributesService = new AttributesService();
const templatesService = new ProductTemplatesService();
const variantGenerator = new VariantGeneratorService();

const log = (message: string) => console.log(`  ${message}`);

async function ownerOf(businessId: string): Promise<Member> {
  const membership = await prisma.businessMembership.findFirst({
    where: { businessId, status: "ACTIVE", role: { code: "OWNER" } },
    include: { user: true },
  });
  if (!membership) throw new Error(`Cửa hàng ${businessId} không có chủ cửa hàng đang hoạt động.`);
  return { id: membership.user.id, authUserId: membership.user.authUserId, fullName: membership.user.fullName };
}

/**
 * The staff member's account in the project's Supabase Auth, which every user row must point to. It has no password and
 * an address that can never receive mail, so nobody can sign in with it. An account made by an earlier run is reused.
 */
async function authAccount(email: string, fullName: string): Promise<string> {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new Error("Cần SUPABASE_URL và SUPABASE_SERVICE_ROLE_KEY trong .env để tạo tài khoản nhân viên demo.");
  const headers = { apikey: key, Authorization: `Bearer ${key}`, "Content-Type": "application/json" };
  const created = await fetch(`${url}/auth/v1/admin/users`, {
    method: "POST", headers, body: JSON.stringify({ email, email_confirm: true, user_metadata: { full_name: fullName } }),
  });
  if (created.ok) return ((await created.json()) as { id: string }).id;
  if (created.status !== 422) throw new Error(`Không tạo được tài khoản ${email}: ${created.status} ${await created.text()}`);
  for (let page = 1; page <= 50; page += 1) {
    const listed = await fetch(`${url}/auth/v1/admin/users?page=${page}&per_page=200`, { headers });
    if (!listed.ok) throw new Error(`Không đọc được danh sách tài khoản: ${listed.status}`);
    const users = ((await listed.json()) as { users?: Array<{ id: string; email?: string }> }).users ?? [];
    const found = users.find((user) => user.email?.toLowerCase() === email);
    if (found) return found.id;
    if (users.length < 200) break;
  }
  throw new Error(`Tài khoản ${email} đã có nhưng không tìm thấy.`);
}

/** Staff who cannot log in: they exist so scrap orders and stock counts have real staff behind them. */
async function ensureStaff(businessId: string) {
  const role = await prisma.role.findFirst({ where: { code: "STAFF", businessId: null } });
  if (!role) throw new Error("Không tìm thấy vai trò STAFF.");
  const tag = businessId.slice(0, 8);
  const staff: Base["staff"] = [];
  for (const person of STAFF) {
    const email = `demo-${person.key.toLowerCase()}-${tag}@abc-demo.invalid`;
    let user = await prisma.user.findUnique({ where: { email } });
    if (!user) {
      const authUserId = await authAccount(email, person.fullName);
      // A database trigger may already have made the row from the new account.
      user = (await prisma.user.findUnique({ where: { authUserId } })) ?? (await prisma.user.create({ data: { authUserId, email, fullName: person.fullName } }));
      log(`Nhân viên ${person.fullName}`);
    }
    const membership = await prisma.businessMembership.findFirst({ where: { businessId, userId: user.id } });
    if (!membership) await prisma.businessMembership.create({ data: { businessId, userId: user.id, roleId: role.id } });
    const code = `DEMO-${person.key}`;
    let employee = await prisma.employee.findFirst({ where: { businessId, code } });
    if (!employee) {
      await employeesService.create(businessId, { fullName: person.fullName, phone: person.phone, email, code });
      employee = await prisma.employee.findFirstOrThrow({ where: { businessId, code } });
    }
    staff.push({ id: user.id, authUserId: user.authUserId, fullName: user.fullName, employeeId: employee.id, salary: person.salary });
  }
  return staff;
}

async function ensureExpenseCategories(businessId: string) {
  for (const category of EXPENSE_CATEGORIES) {
    const existing = await prisma.cashVoucherCategory.findFirst({ where: { businessId, direction: "OUT", code: category.code } });
    if (!existing) await cashbookService.addCategory(businessId, { direction: "OUT", ...category });
  }
}

async function ensureCategories(businessId: string) {
  const ids = new Map<string, string>();
  const find = async (name: string) => (await prisma.category.findFirst({ where: { businessId, name } }))?.id;
  for (const branch of CATEGORIES) {
    const parentId = (await find(branch.name)) ?? (await categoriesService.create(businessId, { name: branch.name, level: 1, description: `Ngành hàng ${branch.name.toLowerCase()}` })).id;
    ids.set(branch.name, parentId);
    for (const child of branch.children) {
      ids.set(child, (await find(child)) ?? (await categoriesService.create(businessId, { name: child, level: 2, parentId })).id);
    }
  }
  return ids;
}

/** Attribute name -> (value -> id), creating what is missing. */
async function ensureAttributes(businessId: string) {
  const wanted = new Map<string, Set<string>>();
  for (const product of PRODUCTS) for (const attribute of product.attributes ?? []) {
    const values = wanted.get(attribute.name) ?? new Set<string>();
    attribute.values.forEach((value) => values.add(value));
    wanted.set(attribute.name, values);
  }
  const result = new Map<string, { id: string; values: Map<string, string> }>();
  for (const [name, values] of wanted) {
    const attribute = (await prisma.attribute.findFirst({ where: { businessId, name } })) ?? (await attributesService.create(businessId, { name }));
    const existing = await prisma.attributeValue.findMany({ where: { businessId, attributeId: attribute.id } });
    const byValue = new Map(existing.map((row) => [row.value, row.id]));
    for (const value of values) {
      if (!byValue.has(value)) byValue.set(value, (await attributesService.addValue(businessId, { attributeId: attribute.id, value })).id);
    }
    result.set(name, { id: attribute.id, values: byValue });
  }
  return result;
}

/** The product's template and SKUs, created when missing. */
async function ensureProduct(base: Pick<Base, "businessId" | "categories" | "templates" | "variants">, product: ProductSpec, attributes: Awaited<ReturnType<typeof ensureAttributes>>) {
  const { businessId } = base;
  let template = await prisma.productTemplate.findFirst({ where: { businessId, code: product.code } });
  if (!template) {
    template = await templatesService.create(businessId, {
      code: product.code, name: product.name, categoryId: base.categories.get(product.category), unitOfMeasure: product.unit,
      hasLotTracking: product.branch === "COSMETICS", description: product.description,
    } as never);
    await variantGenerator.generate({
      businessId, templateId: template.id,
      attributes: (product.attributes ?? []).map((attribute) => {
        const known = attributes.get(attribute.name)!;
        return { attributeId: known.id, attributeValueIds: attribute.values.map((value) => known.values.get(value)!) };
      }),
      defaults: { basePrice: product.price, costPrice: product.cost },
    });
    log(`Sản phẩm ${product.code} ${product.name}`);
  }
  base.templates.set(product.code, template.id);
  const rows = await prisma.productVariant.findMany({
    where: { businessId, templateId: template.id },
    include: { variantAttributeValues: { include: { attributeValue: true } } },
  });
  const shares = new Map(variantsOf(product).map((variant) => [variant.key, variant.share]));
  const order = (product.attributes ?? []).map((attribute) => attribute.name);
  for (const row of rows) {
    const values = order.map((name) => row.variantAttributeValues.find((link) => link.attributeId === attributes.get(name)?.id)?.attributeValue.value ?? "");
    const key = variantKey(product.code, values);
    base.variants.set(key, { id: row.id, key, product, templateId: template.id, share: shares.get(key) ?? 0 });
  }
}

async function ensureSuppliers(businessId: string, owner: Member) {
  const ids = new Map<SupplierKey, string>();
  for (const supplier of SUPPLIERS) {
    const existing = await prisma.supplier.findFirst({ where: { businessId, supplierCode: supplier.supplierCode } });
    const created = existing ?? (await purchasesWriteService.createSupplier(businessId, {
      name: supplier.name, supplierCode: supplier.supplierCode, phone: supplier.phone, contactPerson: supplier.contactPerson,
      address: supplier.address, note: supplier.returnPolicy ? "Nhận trả hàng cận date theo chính sách." : "Hàng thời trang, không theo lô.",
    }, owner.authUserId));
    ids.set(supplier.key, created.id);
  }
  return ids;
}

/** The return terms of the cosmetics suppliers: one row for every product, plus the products they never take back. */
async function ensureReturnPolicies(base: Base) {
  for (const supplier of SUPPLIERS) {
    if (!supplier.returnPolicy) continue;
    const supplierId = base.suppliers.get(supplier.key)!;
    if (await prisma.supplierReturnPolicy.count({ where: { businessId: base.businessId, supplierId } })) continue;
    const policies: Array<Record<string, unknown>> = [{ returnable: true, ...supplier.returnPolicy, note: "Áp dụng cho mọi sản phẩm của nhà cung cấp." }];
    for (const row of NOT_RETURNABLE.filter((item) => item.supplier === supplier.key)) {
      const variant = [...base.variants.values()].find((item) => item.product.code === row.product);
      if (variant) policies.push({ variantId: variant.id, returnable: false, note: "Hàng nước không nhận trả." });
    }
    await purchasesWriteService.saveReturnPolicies(base.businessId, base.owner.authUserId, supplierId, { policies });
  }
}

/** The supplier's price list for every SKU of the product: the main supplier is preferred, other offers are not. */
export async function ensureSupplierProducts(base: Base, productCode: string) {
  const product = productByCode.get(productCode)!;
  const offers = [{ supplier: product.supplier, price: product.cost, preferred: true }, ...OTHER_OFFERS.filter((offer) => offer.product === productCode).map((offer) => ({ supplier: offer.supplier, price: offer.price, preferred: false }))];
  for (const variant of [...base.variants.values()].filter((item) => item.product.code === productCode)) {
    for (const offer of offers) {
      const supplierId = base.suppliers.get(offer.supplier)!;
      const existing = await prisma.supplierProduct.findFirst({ where: { businessId: base.businessId, supplierId, variantId: variant.id } });
      if (existing) continue;
      await supplierProductsService.save(base.businessId, supplierId, {
        variantId: variant.id, supplyPrice: offer.price, minOrderQty: product.minOrderQty, orderMultiple: product.orderMultiple,
        leadTimeDays: supplierByKey.get(offer.supplier)!.leadTimeDays, isPreferred: offer.preferred,
      });
    }
  }
}

/**
 * Creates (or finds) the base data and returns the ids the simulation needs. `products` limits which products exist
 * now; a product launched later is added with `addProduct`.
 */
export async function seedBase(businessId: string, options: { products?: string[] } = {}): Promise<Base> {
  const business = await prisma.business.findUnique({ where: { id: businessId } });
  if (!business) throw new Error(`Không tìm thấy cửa hàng ${businessId}.`);
  console.log(`Dữ liệu nền cho "${business.name}"`);
  const owner = await ownerOf(businessId);
  const staff = await ensureStaff(businessId);
  await ensureExpenseCategories(businessId);
  const categories = await ensureCategories(businessId);
  const suppliers = await ensureSuppliers(businessId, owner);
  const base: Base = { businessId, owner, staff, categories, templates: new Map(), variants: new Map(), suppliers };
  const attributes = await ensureAttributes(businessId);
  const wanted = options.products ?? PRODUCTS.map((product) => product.code);
  for (const code of wanted) await ensureProduct(base, productByCode.get(code)!, attributes);
  await ensureReturnPolicies(base);
  for (const code of wanted) await ensureSupplierProducts(base, code);
  return base;
}

/** Adds one more product (with its SKUs and price list) to a shop that already has its base data. */
export async function addProduct(base: Base, code: string) {
  const attributes = await ensureAttributes(base.businessId);
  await ensureProduct(base, productByCode.get(code)!, attributes);
  await ensureSupplierProducts(base, code);
}

/** The base data as it is now, without creating anything: for reading a shop the simulation already made. */
export async function loadBase(businessId: string): Promise<Base> {
  const owner = await ownerOf(businessId);
  const tag = businessId.slice(0, 8);
  const staff: Base["staff"] = [];
  for (const person of STAFF) {
    const user = await prisma.user.findUnique({ where: { email: `demo-${person.key.toLowerCase()}-${tag}@abc-demo.invalid` } });
    const employee = await prisma.employee.findFirst({ where: { businessId, code: `DEMO-${person.key}` } });
    if (user && employee) staff.push({ id: user.id, authUserId: user.authUserId, fullName: user.fullName, employeeId: employee.id, salary: person.salary });
  }
  const categories = new Map((await prisma.category.findMany({ where: { businessId } })).map((row) => [row.name, row.id]));
  const suppliers = new Map<SupplierKey, string>();
  for (const supplier of SUPPLIERS) {
    const row = await prisma.supplier.findFirst({ where: { businessId, supplierCode: supplier.supplierCode } });
    if (row) suppliers.set(supplier.key, row.id);
  }
  const base: Base = { businessId, owner, staff, categories, templates: new Map(), variants: new Map(), suppliers };
  const attributes = new Map<string, { id: string; values: Map<string, string> }>();
  for (const row of await prisma.attribute.findMany({ where: { businessId }, include: { attributeValues: true } })) {
    attributes.set(row.name, { id: row.id, values: new Map(row.attributeValues.map((value) => [value.value, value.id])) });
  }
  for (const product of PRODUCTS) {
    if (await prisma.productTemplate.findFirst({ where: { businessId, code: product.code } })) await ensureProduct(base, product, attributes);
  }
  return base;
}

function argument(name: string) {
  const index = process.argv.indexOf(`--${name}`);
  return index > 0 ? process.argv[index + 1] : undefined;
}

if (require.main === module) {
  (async () => {
    const businessId = argument("business");
    if (!businessId) throw new Error("Thiếu --business <business_id>.");
    const at = argument("at");
    if (at) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(at)) throw new Error("--at phải có dạng YYYY-MM-DD.");
      const { setNow } = await import("./fake-time");
      setNow(new Date(`${at}T08:00:00+07:00`));
    }
    const base = await seedBase(businessId);
    console.log(`Xong: ${base.templates.size} sản phẩm, ${base.variants.size} SKU, ${base.suppliers.size} nhà cung cấp, ${base.staff.length} nhân viên.`);
  })()
    .catch((error) => { console.error(error); process.exitCode = 1; })
    .finally(() => prisma.$disconnect());
}
