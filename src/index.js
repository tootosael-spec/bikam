const json = (data, status = 200) =>
  Response.json(data, {
    status,
    headers: { "Cache-Control": "no-store" }
  });

const hex = (bytes) =>
  Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");

const randomHex = (length = 32) => {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  return hex(bytes);
};

const hashToken = async (token) => {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(token)
  );
  return hex(new Uint8Array(digest));
};

const readJson = async (request) => {
  try {
    return await request.json();
  } catch {
    return null;
  }
};

async function createStore(env, request) {
  const body = await readJson(request);
  if (!body || body.confirm !== true) {
    return json({ error: "أكّد إنشاء المتجر." }, 400);
  }

  const token = randomHex(32);
  const tokenHash = await hashToken(token);
  const slug = "s-" + randomHex(6);

  try {
    const result = await env.DB.prepare(
      "INSERT INTO stores (slug, password_hash) VALUES (?, ?)"
    ).bind(slug, tokenHash).run();

    const storeId = result.meta.last_row_id;
    await env.DB.prepare(
      "INSERT INTO store_customer_settings (store_id) VALUES (?)"
    ).bind(storeId).run();

    return json({
      ok: true,
      store: { slug },
      customer_url: new URL("/?store=" + slug, request.url).toString(),
      management_token: token,
      warning: "احتفظ برابط الإدارة السري. لن يظهر المفتاح مرة أخرى."
    }, 201);
  } catch {
    return json({ error: "تعذر إنشاء المتجر. تأكد من تجهيز قاعدة البيانات." }, 503);
  }
}

async function authenticateStore(request, env) {
  const authorization = request.headers.get("Authorization") || "";
  const match = authorization.match(/^Bearer ([a-f0-9]{64})$/i);
  if (!match) return null;

  const tokenHash = await hashToken(match[1]);
  return env.DB.prepare(
    "SELECT id, slug FROM stores WHERE password_hash = ?"
  ).bind(tokenHash).first();
}

async function saveProduct(request, env) {
  const store = await authenticateStore(request, env);
  if (!store) return json({ error: "رابط الإدارة غير صالح." }, 401);

  const body = await readJson(request);
  const barcode = String(body?.barcode || "").trim();
  const name = String(body?.name || "").trim();
  const price = Number(body?.price);

  if (!barcode || barcode.length > 80 || !name || name.length > 160 ||
      !Number.isFinite(price) || price < 0 || price > 10000000) {
    return json({ error: "أدخل باركود واسم منتج وسعراً صحيحاً." }, 400);
  }

  try {
    await env.DB.prepare(
      "INSERT INTO products (barcode, name) VALUES (?, ?) ON CONFLICT(barcode) DO NOTHING"
    ).bind(barcode, name).run();

    await env.DB.prepare(
      "INSERT INTO store_products (store_id, barcode, product_name, sale_price, active) VALUES (?, ?, ?, ?, 1) ON CONFLICT(store_id, barcode) DO UPDATE SET product_name = excluded.product_name, sale_price = excluded.sale_price, active = 1, updated_at = CURRENT_TIMESTAMP"
    ).bind(store.id, barcode, name, price).run();

    return json({ ok: true });
  } catch {
    return json({ error: "تعذر حفظ المنتج. تحقق من إعداد قاعدة البيانات." }, 503);
  }
}

async function getCustomerSettings(slug, env) {
  const store = await env.DB.prepare(
    "SELECT id FROM stores WHERE slug = ?"
  ).bind(slug).first();
  if (!store) return json({ error: "المتجر غير موجود." }, 404);

  const settings = await env.DB.prepare(
    "SELECT scan_mode, result_detail, history_enabled, remember_scans FROM store_customer_settings WHERE store_id = ?"
  ).bind(store.id).first();

  return json({ ok: true, settings: settings || {
    scan_mode: "single",
    result_detail: "price_only",
    history_enabled: 0,
    remember_scans: 0
  }});
}

async function updateCustomerSettings(request, env) {
  const store = await authenticateStore(request, env);
  if (!store) return json({ error: "رابط الإدارة غير صالح." }, 401);

  const body = await readJson(request);
  const allowedScan = ["single", "continuous"];
  const allowedDetail = ["price_only", "product_name_and_price"];
  const scanMode = body?.scan_mode;
  const resultDetail = body?.result_detail;
  const historyEnabled = body?.history_enabled === true ? 1 : 0;
  const rememberScans = body?.remember_scans === true ? 1 : 0;

  if (!allowedScan.includes(scanMode) || !allowedDetail.includes(resultDetail)) {
    return json({ error: "إعدادات غير صحيحة." }, 400);
  }

  await env.DB.prepare(
    "INSERT INTO store_customer_settings (store_id, scan_mode, result_detail, history_enabled, remember_scans, updated_at) VALUES (?, ?, ?, ?, ?, CURRENT_TIMESTAMP) ON CONFLICT(store_id) DO UPDATE SET scan_mode = excluded.scan_mode, result_detail = excluded.result_detail, history_enabled = excluded.history_enabled, remember_scans = excluded.remember_scans, updated_at = CURRENT_TIMESTAMP"
  ).bind(store.id, scanMode, resultDetail, historyEnabled, rememberScans).run();

  return json({ ok: true });
}


async function listAdminProducts(request, env) {
  const store = await authenticateStore(request, env);
  if (!store) return json({ error: "رابط الإدارة غير صالح." }, 401);
  const result = await env.DB.prepare(
    "SELECT barcode, product_name AS name, sale_price AS price, active FROM store_products WHERE store_id = ? ORDER BY updated_at DESC"
  ).bind(store.id).all();
  return json({ ok: true, products: result.results || [] });
}

async function getAdminSettings(request, env) {
  const store = await authenticateStore(request, env);
  if (!store) return json({ error: "رابط الإدارة غير صالح." }, 401);
  const settings = await env.DB.prepare(
    "SELECT scan_mode, result_detail, history_enabled, remember_scans FROM store_customer_settings WHERE store_id = ?"
  ).bind(store.id).first();
  return json({ ok: true, settings: settings || {
    scan_mode: "single", result_detail: "price_only",
    history_enabled: 0, remember_scans: 0
  }});
}

async function lookupPrice(slug, barcode, env) {
  if (!slug || slug.length > 80 || !barcode || barcode.length > 80) {
    return json({ error: "بيانات البحث غير صحيحة." }, 400);
  }

  const row = await env.DB.prepare(
    "SELECT sp.sale_price, sp.product_name AS name FROM stores s JOIN store_products sp ON sp.store_id = s.id WHERE s.slug = ? AND sp.barcode = ? AND sp.active = 1"
  ).bind(slug, barcode).first();

  if (!row) return json({ found: false });
  return json({ found: true, price: row.sale_price, name: row.name });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (path === "/api/health") {
      return json({ ok: true, app: "bikam" });
    }

    if (path === "/api/stores" && request.method === "POST") {
      return createStore(env, request);
    }

    if (path === "/api/admin/products" && request.method === "POST") {
      return saveProduct(request, env);
    }

    if (path === "/api/admin/customer-settings" && request.method === "PUT") {
      return updateCustomerSettings(request, env);
    }

    const settingsMatch = path.match(/^\/api\/stores\/([a-z0-9-]+)\/customer-settings$/);
    if (settingsMatch && request.method === "GET") {
      return getCustomerSettings(settingsMatch[1], env);
    }

    const priceMatch = path.match(/^\/api\/stores\/([a-z0-9-]+)\/products\/([^/]+)$/);
    if (priceMatch && request.method === "GET") {
      return lookupPrice(priceMatch[1], decodeURIComponent(priceMatch[2]), env);
    }

    if (path.startsWith("/api/")) {
      return json({ error: "المسار غير موجود." }, 404);
    }

    return env.ASSETS.fetch(request);
  }
};
