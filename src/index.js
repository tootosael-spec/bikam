const json = (data, status = 200) =>
  Response.json(data, { status, headers: { "Cache-Control": "no-store" } });

const hex = bytes => Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
const randomHex = (length = 32) => {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  return hex(bytes);
};
const hashToken = async token => {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  return hex(new Uint8Array(digest));
};
const readJson = async request => {
  try { return await request.json(); } catch { return null; }
};

async function writeAudit(env, storeId, memberId, action, details = null) {
  await env.DB.prepare(
    "INSERT INTO audit_log (store_id, member_id, action, details) VALUES (?, ?, ?, ?)"
  ).bind(storeId, memberId, action, details ? JSON.stringify(details) : null).run();
}

async function createStore(env, request) {
  const body = await readJson(request);
  if (!body || body.confirm !== true) return json({ error: "أكّد إنشاء المتجر." }, 400);

  const token = randomHex(32);
  const tokenHash = await hashToken(token);
  const slug = "s-" + randomHex(6);
  try {
    const result = await env.DB.prepare(
      "INSERT INTO stores (slug, trial_ends_at) VALUES (?, datetime('now', '+365 days'))"
    ).bind(slug).run();
    const storeId = result.meta.last_row_id;
    await env.DB.prepare(
      "INSERT INTO store_customer_settings (store_id) VALUES (?)"
    ).bind(storeId).run();
    await env.DB.prepare(
      "INSERT INTO store_members (store_id, role, token_hash, can_manage_products, can_edit_prices) VALUES (?, 'owner', ?, 1, 1)"
    ).bind(storeId, tokenHash).run();

    return json({
      ok: true,
      store: { id: storeId, slug, first_year_days: 365, annual_price_sar: 120 },
      customer_url: new URL("/?store=" + slug, request.url).toString(),
      management_url: new URL("/manage.html#" + token, request.url).toString(),
      warning: "رابط وQR الإدارة سريان. احفظهما ولا تشاركهما مع الزبائن."
    }, 201);
  } catch {
    return json({ error: "تعذر إنشاء المتجر. تأكد من تجهيز قاعدة البيانات." }, 503);
  }
}

async function authenticateStore(request, env) {
  const match = (request.headers.get("Authorization") || "").match(/^Bearer ([a-f0-9]{64})$/i);
  if (!match) return null;
  return env.DB.prepare(
    "SELECT m.id AS member_id, m.store_id AS id, s.slug, s.created_at, s.trial_ends_at AS billing_due_at, s.subscription_expires_at, m.role, m.can_manage_products, m.can_edit_prices, " +
    "CASE WHEN s.manually_suspended = 0 AND (datetime(s.trial_ends_at) > CURRENT_TIMESTAMP OR datetime(s.subscription_expires_at) > CURRENT_TIMESTAMP) THEN 1 ELSE 0 END AS subscription_active " +
    "FROM store_members m JOIN stores s ON s.id = m.store_id " +
    "WHERE m.token_hash = ? AND m.active = 1"
  ).bind(await hashToken(match[1])).first();
}

function requireMember(member, permission = null) {
  if (!member) return json({ error: "رابط الدخول غير صالح أو تم إلغاء صلاحيته." }, 401);
  if (!member.subscription_active) return json({ error: "انتهت السنة الأولى أو الاشتراك السنوي. بيانات المتجر محفوظة ومجمّدة مؤقتاً حتى التجديد." }, 402);
  if (member.role === "owner") return null;
  if (permission && !member[permission]) return json({ error: "ليست لديك صلاحية تنفيذ هذه العملية." }, 403);
  return null;
}

async function getAdminProfile(request, env) {
  const member = await authenticateStore(request, env);
  const denied = requireMember(member);
  if (denied) return denied;
  return json({ ok: true, profile: {
    store_id: member.id, slug: member.slug, role: member.role,
    can_manage_products: !!member.can_manage_products, can_edit_prices: !!member.can_edit_prices,
    created_at: member.created_at, billing_due_at: member.billing_due_at,
    subscription_expires_at: member.subscription_expires_at,
    annual_price_sar: 120, first_year_days: 365
  }});
}

async function saveProduct(request, env) {
  const member = await authenticateStore(request, env);
  const denied = requireMember(member, "can_manage_products");
  if (denied) return denied;
  const body = await readJson(request);
  const barcode = String(body?.barcode || "").trim();
  const name = String(body?.name || "").trim();
  const price = Number(body?.price);
  if (!barcode || barcode.length > 80 || !name || name.length > 160 ||
      !Number.isFinite(price) || price < 0 || price > 10000000) {
    return json({ error: "أدخل باركود واسم منتج وسعراً صحيحاً." }, 400);
  }
  if (member.role === "manager" && !member.can_edit_prices) {
    const existing = await env.DB.prepare(
      "SELECT 1 FROM store_products WHERE store_id = ? AND barcode = ?"
    ).bind(member.id, barcode).first();
    if (existing) return json({ error: "صلاحيتك تسمح بإضافة منتجات جديدة فقط، ولا تسمح بتعديل أسعار المنتجات الحالية." }, 403);
  }
  try {
    await env.DB.prepare(
      "INSERT INTO products (barcode, name) VALUES (?, ?) ON CONFLICT(barcode) DO UPDATE SET name = excluded.name"
    ).bind(barcode, name).run();
    await env.DB.prepare(
      "INSERT INTO store_products (store_id, barcode, product_name, sale_price, active) VALUES (?, ?, ?, ?, 1) ON CONFLICT(store_id, barcode) DO UPDATE SET product_name = excluded.product_name, sale_price = excluded.sale_price, active = 1, updated_at = CURRENT_TIMESTAMP"
    ).bind(member.id, barcode, name, price).run();
    await writeAudit(env, member.id, member.member_id, "product_saved", { barcode, price });
    return json({ ok: true });
  } catch {
    return json({ error: "تعذر حفظ المنتج. تحقق من تجهيز قاعدة البيانات." }, 503);
  }
}

async function listAdminProducts(request, env) {
  const member = await authenticateStore(request, env);
  const denied = requireMember(member, "can_manage_products");
  if (denied) return denied;
  const result = await env.DB.prepare(
    "SELECT sp.barcode, p.name, sp.sale_price AS price, sp.active FROM store_products sp JOIN products p ON p.barcode = sp.barcode WHERE sp.store_id = ? ORDER BY sp.updated_at DESC"
  ).bind(member.id).all();
  return json({ ok: true, products: result.results || [] });
}

const defaultSettings = {
  scan_mode: "single", result_detail: "price_only",
  history_enabled: 0, remember_scans: 0
};

async function getAdminSettings(request, env) {
  const member = await authenticateStore(request, env);
  const denied = requireMember(member);
  if (denied) return denied;
  if (member.role !== "owner") return json({ error: "إعدادات المتجر متاحة للمالك فقط." }, 403);
  const settings = await env.DB.prepare(
    "SELECT scan_mode, result_detail, history_enabled, remember_scans FROM store_customer_settings WHERE store_id = ?"
  ).bind(member.id).first();
  return json({ ok: true, settings: settings || defaultSettings });
}

async function updateCustomerSettings(request, env) {
  const member = await authenticateStore(request, env);
  const denied = requireMember(member);
  if (denied) return denied;
  if (member.role !== "owner") return json({ error: "إعدادات المتجر متاحة للمالك فقط." }, 403);
  const body = await readJson(request);
  const scanMode = body?.scan_mode;
  const resultDetail = body?.result_detail;
  if (!["single", "continuous"].includes(scanMode) ||
      !["price_only", "product_name_and_price"].includes(resultDetail)) {
    return json({ error: "إعدادات غير صحيحة." }, 400);
  }
  await env.DB.prepare(
    "INSERT INTO store_customer_settings (store_id, scan_mode, result_detail, history_enabled, remember_scans, updated_at) VALUES (?, ?, ?, ?, ?, CURRENT_TIMESTAMP) ON CONFLICT(store_id) DO UPDATE SET scan_mode = excluded.scan_mode, result_detail = excluded.result_detail, history_enabled = excluded.history_enabled, remember_scans = excluded.remember_scans, updated_at = CURRENT_TIMESTAMP"
  ).bind(member.id, scanMode, resultDetail, body.history_enabled === true ? 1 : 0,
    body.remember_scans === true ? 1 : 0).run();
  await writeAudit(env, member.id, member.member_id, "customer_settings_updated");
  return json({ ok: true });
}

async function listManagers(request, env) {
  const member = await authenticateStore(request, env);
  const denied = requireMember(member);
  if (denied) return denied;
  if (member.role !== "owner") return json({ error: "هذه الصفحة للمالك فقط." }, 403);
  const result = await env.DB.prepare(
    "SELECT id, can_manage_products, can_edit_prices, created_at FROM store_members WHERE store_id = ? AND role = 'manager' AND active = 1 ORDER BY id DESC"
  ).bind(member.id).all();
  return json({ ok: true, managers: result.results || [] });
}

async function createManager(request, env) {
  const owner = await authenticateStore(request, env);
  const denied = requireMember(owner);
  if (denied) return denied;
  if (owner.role !== "owner") return json({ error: "المالك وحده يستطيع إنشاء مديرين." }, 403);
  const body = await readJson(request);
  const canManageProducts = body?.can_manage_products === true;
  const canEditPrices = body?.can_edit_prices === true;
  if (!canManageProducts && canEditPrices) return json({ error: "صلاحيات غير متناسقة." }, 400);
  if (!canManageProducts) return json({ error: "اختر صلاحية واحدة على الأقل للمدير." }, 400);
  const token = randomHex(32);
  try {
    const result = await env.DB.prepare(
      "INSERT INTO store_members (store_id, role, token_hash, can_manage_products, can_edit_prices) VALUES (?, 'manager', ?, ?, ?)"
    ).bind(owner.id, await hashToken(token), 1, canEditPrices ? 1 : 0).run();
    await writeAudit(env, owner.id, owner.member_id, "manager_created", { manager_id: result.meta.last_row_id });
    return json({
      ok: true,
      manager: { id: result.meta.last_row_id, can_manage_products: true, can_edit_prices: canEditPrices },
      management_url: new URL("/manage.html#" + token, request.url).toString()
    }, 201);
  } catch {
    return json({ error: "تعذر إنشاء المدير." }, 503);
  }
}

async function revokeManager(request, env, managerId) {
  const owner = await authenticateStore(request, env);
  const denied = requireMember(owner);
  if (denied) return denied;
  if (owner.role !== "owner") return json({ error: "المالك وحده يستطيع إلغاء المديرين." }, 403);
  const result = await env.DB.prepare(
    "UPDATE store_members SET active = 0, revoked_at = CURRENT_TIMESTAMP WHERE id = ? AND store_id = ? AND role = 'manager' AND active = 1"
  ).bind(managerId, owner.id).run();
  if (!result.meta.changes) return json({ error: "المدير غير موجود أو سبق إلغاء صلاحيته." }, 404);
  await writeAudit(env, owner.id, owner.member_id, "manager_revoked", { manager_id: Number(managerId) });
  return json({ ok: true });
}

async function getCustomerSettings(slug, env) {
  const store = await env.DB.prepare(
    "SELECT id, trial_ends_at, subscription_expires_at, manually_suspended FROM stores WHERE slug = ?"
  ).bind(slug).first();
  if (!store) return json({ error: "المتجر غير موجود." }, 404);
  if (store.manually_suspended || !(await storeHasAccess(env, store.id))) {
    return json({ error: "انتهت السنة الأولى أو الاشتراك السنوي. المتجر موقوف مؤقتاً حتى التجديد." }, 402);
  }
  const settings = await env.DB.prepare(
    "SELECT scan_mode, result_detail, history_enabled, remember_scans FROM store_customer_settings WHERE store_id = ?"
  ).bind(store.id).first();
  return json({ ok: true, settings: settings || defaultSettings });
}

async function storeHasAccess(env, storeId) {
  const row = await env.DB.prepare(
    "SELECT 1 AS allowed FROM stores WHERE id = ? AND manually_suspended = 0 " +
    "AND (datetime(trial_ends_at) > CURRENT_TIMESTAMP OR datetime(subscription_expires_at) > CURRENT_TIMESTAMP)"
  ).bind(storeId).first();
  return !!row;
}

async function lookupCatalog(barcode, env) {
  if (!barcode || barcode.length > 80) return json({ error: "رقم الباركود غير صحيح." }, 400);
  const row = await env.DB.prepare("SELECT barcode, name FROM products WHERE barcode = ?").bind(barcode).first();
  return json(row ? { found: true, ...row } : { found: false });
}

async function lookupPrice(slug, barcode, env) {
  if (!slug || slug.length > 80 || !barcode || barcode.length > 80) {
    return json({ error: "بيانات البحث غير صحيحة." }, 400);
  }
  const row = await env.DB.prepare(
    "SELECT sp.sale_price, p.name FROM stores s JOIN store_products sp ON sp.store_id = s.id JOIN products p ON p.barcode = sp.barcode " +
    "WHERE s.slug = ? AND sp.barcode = ? AND sp.active = 1 AND s.manually_suspended = 0 " +
    "AND (datetime(s.trial_ends_at) > CURRENT_TIMESTAMP OR datetime(s.subscription_expires_at) > CURRENT_TIMESTAMP)"
  ).bind(slug, barcode).first();
  if (row) return json({ found: true, price: row.sale_price, name: row.name });
  const exists = await env.DB.prepare("SELECT id FROM stores WHERE slug = ?").bind(slug).first();
  if (exists && !(await storeHasAccess(env, exists.id))) {
    return json({ error: "المتجر موقوف مؤقتاً لانتهاء السنة أو الاشتراك." }, 402);
  }
  return json({ found: false });
}

async function getSupportContact(env) {
  const row = await env.DB.prepare("SELECT setting_value FROM platform_settings WHERE setting_key = 'support_whatsapp'").first();
  return json({ ok: true, whatsapp: row?.setting_value || "" });
}

async function updateSupportContact(request, env) {
  if (!(await authenticateSuperAdmin(request, env))) return json({ error: "انتهت جلسة الإدارة. سجل الدخول مجدداً." }, 401);
  const body = await readJson(request);
  const raw = String(body?.whatsapp || "").trim();
  const number = raw.replace(/[^0-9]/g, "");
  if (number && (number.length < 8 || number.length > 15)) return json({ error: "أدخل رقم واتساب صحيحاً مع مفتاح الدولة." }, 400);
  await env.DB.prepare(
    "INSERT INTO platform_settings (setting_key, setting_value, updated_at) VALUES ('support_whatsapp', ?, CURRENT_TIMESTAMP) " +
    "ON CONFLICT(setting_key) DO UPDATE SET setting_value = excluded.setting_value, updated_at = CURRENT_TIMESTAMP"
  ).bind(number).run();
  return json({ ok: true, whatsapp: number });
}

async function authenticateSuperAdmin(request, env) {
  const match = (request.headers.get("Authorization") || "").match(/^Bearer ([a-f0-9]{64})$/i);
  if (!match) return false;
  const row = await env.DB.prepare(
    "SELECT id FROM super_admin_sessions WHERE token_hash = ? AND datetime(expires_at) > CURRENT_TIMESTAMP"
  ).bind(await hashToken(match[1])).first();
  return !!row;
}

async function superAdminLogin(request, env) {
  if (!env.SUPER_ADMIN_CODE) return json({ error: "لم يتم إعداد الرمز السري SUPER_ADMIN_CODE في إعدادات Cloudflare بعد." }, 503);
  const body = await readJson(request);
  const supplied = String(body?.code || "");
  if (!supplied || supplied.length > 256) return json({ error: "أدخل الرمز السري." }, 400);
  const [expectedHash, suppliedHash] = await Promise.all([hashToken(env.SUPER_ADMIN_CODE), hashToken(supplied)]);
  if (expectedHash !== suppliedHash) return json({ error: "الرمز السري غير صحيح." }, 401);
  const token = randomHex(32);
  const expires = new Date(Date.now() + 12 * 60 * 60 * 1000).toISOString().replace("T", " ").slice(0, 19);
  await env.DB.prepare("INSERT INTO super_admin_sessions (token_hash, expires_at) VALUES (?, ?)")
    .bind(await hashToken(token), expires).run();
  return json({ ok: true, token, expires_at: expires });
}

async function listSuperAdminStores(request, env) {
  if (!(await authenticateSuperAdmin(request, env))) return json({ error: "انتهت جلسة الإدارة. سجل الدخول مجدداً." }, 401);
  const result = await env.DB.prepare(
    "SELECT s.id, s.slug, s.created_at, s.trial_ends_at, s.subscription_expires_at, s.manually_suspended, " +
    "(SELECT COUNT(*) FROM store_products p WHERE p.store_id = s.id AND p.active = 1) AS products_count, " +
    "CASE WHEN s.manually_suspended = 1 THEN 'suspended' " +
    "WHEN datetime(s.subscription_expires_at) > CURRENT_TIMESTAMP THEN 'paid' " +
    "WHEN datetime(s.trial_ends_at) > CURRENT_TIMESTAMP THEN 'first_year' ELSE 'expired' END AS subscription_status " +
    "FROM stores s ORDER BY s.id DESC"
  ).all();
  return json({ ok: true, stores: result.results || [], annual_price_sar: 120, first_year_days: 365 });
}

async function renewSuperAdminStore(request, env, storeId) {
  if (!(await authenticateSuperAdmin(request, env))) return json({ error: "انتهت جلسة الإدارة. سجل الدخول مجدداً." }, 401);
  const result = await env.DB.prepare(
    "UPDATE stores SET subscription_expires_at = datetime(" +
    "CASE WHEN datetime(subscription_expires_at) > datetime(trial_ends_at) AND datetime(subscription_expires_at) > CURRENT_TIMESTAMP THEN subscription_expires_at " +
    "WHEN datetime(trial_ends_at) > CURRENT_TIMESTAMP THEN trial_ends_at ELSE CURRENT_TIMESTAMP END, '+365 days'), manually_suspended = 0 WHERE id = ?"
  ).bind(storeId).run();
  if (!result.meta.changes) return json({ error: "المتجر غير موجود." }, 404);
  await writeAudit(env, Number(storeId), null, "annual_subscription_activated", { amount_sar: 120, duration_days: 365 });
  return json({ ok: true });
}

async function suspendSuperAdminStore(request, env, storeId, suspended) {
  if (!(await authenticateSuperAdmin(request, env))) return json({ error: "انتهت جلسة الإدارة. سجل الدخول مجدداً." }, 401);
  const result = await env.DB.prepare("UPDATE stores SET manually_suspended = ? WHERE id = ?")
    .bind(suspended ? 1 : 0, storeId).run();
  if (!result.meta.changes) return json({ error: "المتجر غير موجود." }, 404);
  await writeAudit(env, Number(storeId), null, suspended ? "store_manually_suspended" : "store_manual_suspension_removed");
  return json({ ok: true });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;
    if (path === "/api/health") return json({ ok: true, app: "bikam" });
    if (path === "/api/support-contact" && request.method === "GET") return getSupportContact(env);
    if (path === "/api/super/support-contact" && request.method === "PUT") return updateSupportContact(request, env);
    if (path === "/api/stores" && request.method === "POST") return createStore(env, request);
    if (path === "/api/super/login" && request.method === "POST") return superAdminLogin(request, env);
    if (path === "/api/super/stores" && request.method === "GET") return listSuperAdminStores(request, env);
    const superRenewMatch = path.match(/^\/api\/super\/stores\/(\d+)\/renew$/);
    if (superRenewMatch && request.method === "POST") return renewSuperAdminStore(request, env, superRenewMatch[1]);
    const superSuspendMatch = path.match(/^\/api\/super\/stores\/(\d+)\/suspend$/);
    if (superSuspendMatch && request.method === "POST") return suspendSuperAdminStore(request, env, superSuspendMatch[1], true);
    const superResumeMatch = path.match(/^\/api\/super\/stores\/(\d+)\/resume$/);
    if (superResumeMatch && request.method === "POST") return suspendSuperAdminStore(request, env, superResumeMatch[1], false);
    if (path === "/api/admin/profile" && request.method === "GET") return getAdminProfile(request, env);
    if (path === "/api/admin/products" && request.method === "POST") return saveProduct(request, env);
    if (path === "/api/admin/products" && request.method === "GET") return listAdminProducts(request, env);
    if (path === "/api/admin/customer-settings" && request.method === "GET") return getAdminSettings(request, env);
    if (path === "/api/admin/customer-settings" && request.method === "PUT") return updateCustomerSettings(request, env);
    if (path === "/api/admin/managers" && request.method === "GET") return listManagers(request, env);
    if (path === "/api/admin/managers" && request.method === "POST") return createManager(request, env);
    const revokeMatch = path.match(/^\/api\/admin\/managers\/(\d+)$/);
    if (revokeMatch && request.method === "DELETE") return revokeManager(request, env, revokeMatch[1]);
    const catalogMatch = path.match(/^\/api\/catalog\/([^/]+)$/);
    if (catalogMatch && request.method === "GET") return lookupCatalog(decodeURIComponent(catalogMatch[1]), env);
    const settingsMatch = path.match(/^\/api\/stores\/([a-z0-9-]+)\/customer-settings$/);
    if (settingsMatch && request.method === "GET") return getCustomerSettings(settingsMatch[1], env);
    const priceMatch = path.match(/^\/api\/stores\/([a-z0-9-]+)\/products\/([^/]+)$/);
    if (priceMatch && request.method === "GET") return lookupPrice(priceMatch[1], decodeURIComponent(priceMatch[2]), env);
    if (path.startsWith("/api/")) return json({ error: "المسار غير موجود." }, 404);
    return env.ASSETS.fetch(request);
  }
};
