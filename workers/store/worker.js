// VibrantRevolve store: starts a Paystack payment, then releases the file from a private R2 bucket.
// PayPal (USD) is optional: var PAYPAL_CLIENT_ID and PAYPAL_API, secret PAYPAL_SECRET.
// Secret: PAYSTACK_SECRET. Binding: FILES (R2). Var: SITE_URL. A product's file is "<product id>.zip".
const DAYS = 7;

const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
const sign = (env, text) => hmac(env.PAYSTACK_SECRET, text);
async function hmac(secret, text) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return hex(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(text)));
}
const paystack = (env, path, init = {}) => fetch('https://api.paystack.co' + path, {
  ...init, headers: { Authorization: 'Bearer ' + env.PAYSTACK_SECRET, 'Content-Type': 'application/json' }
}).then((r) => r.json());

// ---- Products: uploaded ones live in R2 (products/<id>.json) and override the site's products.json ----
async function siteProducts(env) {
  const r = await fetch(env.SITE_URL + '/assets/data/products.json', { cf: { cacheTtl: 60 } });
  return r.ok ? (await r.json()).products || [] : [];
}
async function savedProducts(env) {
  const list = await env.FILES.list({ prefix: 'products/', limit: 1000 });
  const all = await Promise.all(list.objects.map(async (o) => { const f = await env.FILES.get(o.key); return f ? JSON.parse(await f.text()) : null; }));
  return all.filter(Boolean);
}
async function findProduct(env, id) {
  const saved = await env.FILES.get(`products/${id}.json`);
  if (saved) { const p = JSON.parse(await saved.text()); return p.hidden ? null : p; }
  return (await siteProducts(env)).find((p) => p.id === id) || null;
}

// A paid order is one that Paystack confirms AND that this Worker created (signature check),
// so a payment started elsewhere with your public key and a tiny amount is refused.
async function paidOrder(env, reference) {
  if (!/^vr-[a-f0-9-]{36}$/.test(reference || '')) return { error: 'Unknown order.' };
  const res = await paystack(env, '/transaction/verify/' + reference);
  const d = res && res.data;
  if (!res.status || !d || d.status !== 'success' || d.currency !== 'NGN') return { error: 'Payment not confirmed yet.' };
  let m = d.metadata || {};
  if (typeof m === 'string') { try { m = JSON.parse(m); } catch (e) { m = {}; } }
  if (m.sig !== await sign(env, `${reference}|${m.product}|${d.amount}`)) return { error: 'This payment does not match a store order.' };
  if (Date.now() - new Date(d.paid_at).getTime() > DAYS * 864e5) return { error: 'This download link has expired. Message us with your reference.' };
  return { product: m.product, email: d.customer && d.customer.email, amount: d.amount / 100, currency: 'NGN' };
}

// ---- PayPal ----
async function paypal(env, path, method = 'GET', body) {
  const auth = await fetch(env.PAYPAL_API + '/v1/oauth2/token', { method: 'POST', body: 'grant_type=client_credentials',
    headers: { Authorization: 'Basic ' + btoa(env.PAYPAL_CLIENT_ID + ':' + env.PAYPAL_SECRET), 'Content-Type': 'application/x-www-form-urlencoded' } }).then((r) => r.json());
  if (!auth.access_token) throw new Error('PayPal auth failed');
  return fetch(env.PAYPAL_API + path, { method, body: body && JSON.stringify(body),
    headers: { Authorization: 'Bearer ' + auth.access_token, 'Content-Type': 'application/json' } }).then((r) => r.json());
}
// Signed product+price, so an order made elsewhere with your public client ID cannot unlock a file.
const ppTag = async (env, id, value) => `${id}|${(await sign({ PAYSTACK_SECRET: env.PAYPAL_SECRET }, id + '|' + value)).slice(0, 32)}`;

async function paypalOrder(env, token) {
  if (!env.PAYPAL_SECRET || !/^[A-Z0-9]{10,30}$/.test(token || '')) return { error: 'Unknown order.' };
  const path = '/v2/checkout/orders/' + token;
  let o = await paypal(env, path);
  const unit = o.purchase_units && o.purchase_units[0];
  if (!unit) return { error: 'Unknown order.' };
  const amount = unit.amount || {}, id = String(unit.custom_id || '').split('|')[0];
  if (amount.currency_code !== 'USD' || unit.custom_id !== await ppTag(env, id, amount.value)) return { error: 'This payment does not match a store order.' };
  if (o.status === 'APPROVED') { await paypal(env, path + '/capture', 'POST'); o = await paypal(env, path); } // takes the money
  const cap = o.purchase_units?.[0]?.payments?.captures?.[0];
  if (o.status !== 'COMPLETED' || !cap || cap.status !== 'COMPLETED') return { error: 'PayPal has not completed this payment yet.' };
  if (Date.now() - new Date(cap.create_time).getTime() > DAYS * 864e5) return { error: 'This download link has expired. Message us with your reference.' };
  return { product: id, email: o.payer && o.payer.email_address, amount: Number(amount.value), currency: 'USD' };
}

// ---- Webhooks: email the buyer their link, and tell you about the sale ----
async function notify(env, order, query, reference) {
  // Recorded first, so the sale shows on the dashboard even if an email fails.
  if (!(await env.FILES.head('sales/' + reference))) await env.FILES.put('sales/' + reference, '', { customMetadata: {
    time: new Date().toISOString(), product: order.product, amount: String(order.amount), currency: order.currency, email: order.email || '' } });
  const mark = 'sent/' + reference;
  if (await env.FILES.head(mark)) return; // providers repeat webhooks; email once
  const send = async (to, subject, text, key) => {
    const r = await fetch('https://api.resend.com/emails', { method: 'POST',
      headers: { Authorization: 'Bearer ' + env.RESEND_API_KEY, 'Content-Type': 'application/json', 'Idempotency-Key': key },
      body: JSON.stringify({ from: env.MAIL_FROM, to: [to], reply_to: env.OWNER_EMAIL, subject, text }) });
    if (!r.ok) throw new Error('Email failed');
  };
  const link = `${env.SITE_URL}/store/thanks/?${query}`;
  if (order.email) await send(order.email, 'Your VibrantRevolve download', `Thank you for your purchase.\n\nDownload your file here (works for ${DAYS} days):\n${link}\n\nReply to this email if you need help.`, 'buyer-' + reference);
  await send(env.OWNER_EMAIL, 'New sale: ' + order.product, `Product: ${order.product}\nBuyer: ${order.email || 'unknown'}\nReference: ${reference}\nLink: ${link}`, 'owner-' + reference);
  await env.FILES.put(mark, '1');
}

async function paystackHook(request, env) {
  const raw = await request.text();
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(env.PAYSTACK_SECRET), { name: 'HMAC', hash: 'SHA-512' }, false, ['sign']);
  const expected = hex(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(raw)));
  if (request.headers.get('x-paystack-signature') !== expected) return new Response('Bad signature', { status: 401 });
  const event = JSON.parse(raw), reference = event.data && event.data.reference;
  if (event.event === 'charge.success') {
    const order = await paidOrder(env, reference);
    if (order.product) await notify(env, order, 'reference=' + reference, reference);
  }
  return new Response('ok');
}

async function paypalHook(request, env) {
  const event = await request.json();
  const h = (n) => request.headers.get('paypal-' + n);
  const check = await paypal(env, '/v1/notifications/verify-webhook-signature', 'POST', {
    auth_algo: h('auth-algo'), cert_url: h('cert-url'), transmission_id: h('transmission-id'), transmission_sig: h('transmission-sig'),
    transmission_time: h('transmission-time'), webhook_id: env.PAYPAL_WEBHOOK_ID, webhook_event: event });
  if (check.verification_status !== 'SUCCESS') return new Response('Bad signature', { status: 401 });
  const token = event.event_type === 'CHECKOUT.ORDER.APPROVED' ? event.resource.id
    : event.event_type === 'PAYMENT.CAPTURE.COMPLETED' ? event.resource.supplementary_data?.related_ids?.order_id : null;
  if (token) {
    const order = await paypalOrder(env, token); // captures an approved order even if the buyer closed the page
    if (order.product) await notify(env, order, 'token=' + token, token);
  }
  return new Response('ok');
}

// ---- Private dashboard: /dashboard (user name = DASH_EMAIL, password = DASH_PASSWORD) ----
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const isoDay = (n) => new Date(Date.now() - n * 864e5).toISOString().slice(0, 10);

async function traffic(env, days) {
  if (!env.CF_API_TOKEN || !env.CF_ACCOUNT_ID) throw new Error('Add CF_API_TOKEN and CF_ACCOUNT_ID to see visitors.');
  const block = (name, dim, order, limit, from = '$from') => `${name}: rumPageloadEventsAdaptiveGroups(limit: ${limit}, orderBy: [${order}], filter: { date_geq: ${from}, date_leq: $to, requestHost: $host }) { count sum { visits } dimensions { ${dim} } }`;
  // "days" also covers the period before, for the up/down comparison.
  const query = `query ($account: String!, $host: String!, $prev: Date!, $from: Date!, $to: Date!) { viewer { accounts(filter: { accountTag: $account }) {
    ${block('days', 'date', 'date_ASC', 100, '$prev')} ${block('pages', 'requestPath', 'count_DESC', 100)} ${block('sources', 'refererHost', 'sum_visits_DESC', 6)}
    ${block('countries', 'countryName', 'sum_visits_DESC', 6)} ${block('devices', 'deviceType', 'sum_visits_DESC', 4)} } } }`;
  const r = await fetch('https://api.cloudflare.com/client/v4/graphql', { method: 'POST',
    headers: { Authorization: 'Bearer ' + env.CF_API_TOKEN, 'Content-Type': 'application/json' },
    body: JSON.stringify({ query, variables: { account: env.CF_ACCOUNT_ID, host: new URL(env.SITE_URL).host, prev: isoDay(2 * days - 1), from: isoDay(days - 1), to: isoDay(0) } }) }).then((x) => x.json());
  if (r.errors && r.errors.length) throw new Error('Cloudflare said: ' + r.errors[0].message);
  return r.data.viewer.accounts[0];
}

async function sales(env, days) {
  const list = await env.FILES.list({ prefix: 'sales/', include: ['customMetadata'], limit: 1000 });
  const since = isoDay(2 * days - 1);
  return list.objects.map((o) => o.customMetadata || {}).filter((s) => s.time >= since).sort((a, b) => b.time.localeCompare(a.time));
}

const num = (n) => Number(n).toLocaleString('en-US');
const money = (v, cur) => (cur === 'NGN' ? '₦' : '$') + num(v);
const shortDate = (d) => new Date(d + 'T12:00:00Z').toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });
const titleCase = (s) => String(s).replace(/(^|[-_ ])([a-z])/g, (m, a, b) => (a ? ' ' : '') + b.toUpperCase()).replace(/\b(Cv|Qr|Pdf)\b/g, (w) => w.toUpperCase());
const pageName = (p) => (p === '/' ? 'Home' : titleCase(p.replace(/^\/(tools\/)?|\/$|\.html$/g, '').replace(/\//g, ' · ')));
function countryName(c) { try { return new Intl.DisplayNames(['en'], { type: 'region' }).of(c); } catch (e) { return c; } }

function delta(now, before, days) {
  if (!before) return '<span class="delta">No earlier data</span>';
  const pc = Math.round((now - before) / before * 100);
  return `<span class="delta ${pc > 0 ? 'up' : pc < 0 ? 'down' : ''}">${pc > 0 ? '▲' : pc < 0 ? '▼' : '■'} ${Math.abs(pc)}% vs previous ${days} days</span>`;
}
const ICONS = { Visits: '<circle cx="9" cy="8" r="4"/><path d="M2 21a7 7 0 0 1 14 0M17 4a4 4 0 0 1 0 8M22 21a7 7 0 0 0-4-6"/>', 'Page views': '<path d="M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>', Sales: '<path d="M6 7h12l1 14H5zM9 7a3 3 0 0 1 6 0"/>', Revenue: '<rect x="2" y="6" width="20" height="12" rx="2"/><circle cx="12" cy="12" r="3"/>' };
const stat = (label, value, note) => `<div class="panel stat${label === 'Revenue' ? ' hero' : ''}"><svg viewBox="0 0 24 24" aria-hidden="true">${ICONS[label]}</svg><span class="label">${label}</span><strong>${esc(value)}</strong>${note || ''}</div>`;

function ranked(title, unit, rows) {
  const max = Math.max(1, ...rows.map((r) => r[1]));
  return `<section class="panel"><header><h2>${title}</h2><span class="label">${unit}</span></header>${rows.length
    ? `<ul>${rows.map(([name, v]) => `<li title="${esc(name)}: ${num(v)} ${unit}"><div><span>${esc(name)}</span><b>${num(v)}</b></div><i style="width:${Math.max(2, Math.round(v / max * 100))}%"></i></li>`).join('')}</ul>`
    : '<p class="empty">Nothing yet</p>'}</section>`;
}

function chart(series) {
  const max = Math.max(1, ...series.map((d) => d.visits));
  const step = Math.pow(10, Math.floor(Math.log10(max)));
  const top = Math.ceil(max / step) * step;
  const peak = series.findIndex((d) => d.visits === max);
  return `<section class="panel"><header><h2>Visits per day</h2><span class="label">Hover or hold a bar</span></header>
<div class="plot"><div class="axis"><span>${num(top)}</span><span>${num(top / 2)}</span><span>0</span></div>
<div class="bars">${series.map((d, i) => `<div class="col" title="${shortDate(d.date)}: ${num(d.visits)} visits, ${num(d.views)} page views"><i style="height:${d.visits / top * 100}%">${i === peak && d.visits ? `<em>${num(d.visits)}</em>` : ''}</i></div>`).join('')}</div></div>
<div class="dates"><span>${shortDate(series[0].date)}</span><span>${shortDate(series[Math.floor(series.length / 2)].date)}</span><span>${shortDate(series[series.length - 1].date)}</span></div>
<details><summary>View as table</summary><table><tr><th>Day</th><th>Visits</th><th>Page views</th></tr>${series.map((d) => `<tr><td>${shortDate(d.date)}</td><td>${num(d.visits)}</td><td>${num(d.views)}</td></tr>`).join('')}</table></details></section>`;
}

// ---- Products tab: add, edit, hide ----
const CATEGORIES = { script: 'Scripts & Code', template: 'Template', ecommerce: 'Ecommerce', tool: 'Tool', asset: 'Design asset', guide: 'Guide' };
const MAX_ZIP = 90 * 1024 * 1024, MAX_IMG = 2 * 1024 * 1024;
const PAY = { paystack: 'Paystack (naira)', paypal: 'PayPal (dollars)', whatsapp: 'WhatsApp order' };
// Products saved before the tick boxes existed accept every method.
const accepts = (p, method) => !Array.isArray(p && p.pay) || p.pay.includes(method);

async function catalogue(env) {
  const [site, saved, files] = await Promise.all([siteProducts(env), savedProducts(env), env.FILES.list({ limit: 1000 })]);
  const map = new Map(site.map((p) => [p.id, p]));
  saved.forEach((p) => map.set(p.id, { ...map.get(p.id), ...p }));
  const keys = new Set(files.objects.map((o) => o.key));
  return [...map.values()].map((p) => ({ ...p, hasFile: keys.has(p.id + '.zip') }));
}

async function saveProduct(env, origin, form) {
  const text = (k, max) => String(form.get(k) || '').trim().slice(0, max);
  const editing = text('original', 80);
  const name = text('name', 90);
  const id = editing || name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80);
  if (!/^[a-z0-9-]{1,80}$/.test(id) || !name) return 'Give the product a name.';
  const current = (await catalogue(env)).find((p) => p.id === id);
  if (!editing && current) return 'A product with that name already exists. Use Edit on it instead.';
  const price = Number(form.get('price')), priceNgn = Number(form.get('priceNgn'));
  if (!(price > 0) || !(priceNgn > 0)) return 'Enter both the dollar and naira prices.';

  const pay = Object.keys(PAY).filter((k) => form.getAll('pay').includes(k));
  if (!pay.length) return 'Tick at least one way for buyers to pay.';

  const zip = form.get('file'), image = form.get('image');
  const hasZip = zip && typeof zip !== 'string' && zip.size > 0;
  if (!hasZip && !(current && current.hasFile)) return 'Attach the ZIP file buyers will download.';
  let zipBytes, imageBytes;
  if (hasZip) {
    if (zip.size > MAX_ZIP) return 'The ZIP is over 90 MB.';
    zipBytes = new Uint8Array(await zip.arrayBuffer());
    if (zipBytes[0] !== 0x50 || zipBytes[1] !== 0x4b) return 'That file is not a ZIP.';
  }
  const hasImage = image && typeof image !== 'string' && image.size > 0;
  if (hasImage) {
    if (image.size > MAX_IMG || !/^image\/(png|jpeg|webp)$/.test(image.type)) return 'The picture must be a PNG, JPG or WebP under 2 MB.';
    imageBytes = await image.arrayBuffer();
  }

  const product = { ...current, id, name, price, priceNgn, pay, hidden: false,
    category: CATEGORIES[text('category', 20)] ? text('category', 20) : 'script',
    description: text('description', 600),
    features: text('features', 1000).split('\n').map((f) => f.trim()).filter(Boolean).slice(0, 8) };
  delete product.hasFile;
  if (product.originalPrice && product.originalPrice <= price) product.originalPrice = 0;
  if (hasZip) await env.FILES.put(id + '.zip', zipBytes);
  if (hasImage) { await env.FILES.put('images/' + id, imageBytes, { httpMetadata: { contentType: image.type } }); product.image = `${origin}/image/${id}?v=${Date.now()}`; }
  await env.FILES.put(`products/${id}.json`, JSON.stringify(product));
  return '';
}

async function productAction(request, env) {
  const url = new URL(request.url);
  // Browsers resend the saved password automatically, so only accept forms posted from this page.
  if (request.headers.get('Origin') !== url.origin) return new Response('Forbidden', { status: 403 });
  const form = await request.formData();
  const back = (q) => new Response(null, { status: 303, headers: { Location: '/dashboard?tab=products&' + q } });
  const toggle = String(form.get('toggle') || '');
  if (toggle) {
    const p = (await catalogue(env)).find((x) => x.id === toggle);
    if (!p) return back('error=' + encodeURIComponent('Product not found.'));
    delete p.hasFile;
    await env.FILES.put(`products/${p.id}.json`, JSON.stringify({ ...p, hidden: !p.hidden }));
    return back('saved=1');
  }
  const error = await saveProduct(env, url.origin, form);
  return back(error ? 'error=' + encodeURIComponent(error) : 'saved=1');
}

async function productsTab(env, url) {
  const items = await catalogue(env);
  const edit = items.find((p) => p.id === url.searchParams.get('edit'));
  const e = edit || {};
  const error = url.searchParams.get('error');
  const field = (label, input, wide) => `<label class="${wide ? 'wide' : ''}"><span>${label}</span>${input}</label>`;
  const form = `<section class="panel"><header><h2>${edit ? 'Edit ' + esc(e.name) : 'Add a product'}</h2>${edit ? '<a class="link" href="?tab=products">Cancel</a>' : '<span class="label">Goes live in your store when you save</span>'}</header>
<form class="form" method="post" action="/dashboard/products" enctype="multipart/form-data"><input type="hidden" name="original" value="${esc(e.id || '')}">
${field('Product name', `<input name="name" required maxlength="90" value="${esc(e.name || '')}">`)}
${field('Category', `<select name="category">${Object.entries(CATEGORIES).map(([k, v]) => `<option value="${k}"${(e.category || 'script') === k ? ' selected' : ''}>${esc(v)}</option>`).join('')}</select>`)}
${field('Price in naira (Paystack)', `<input name="priceNgn" type="number" min="100" step="1" required value="${esc(e.priceNgn || '')}">`)}
${field('Price in dollars (PayPal)', `<input name="price" type="number" min="1" step="0.01" required value="${esc(e.price || '')}">`)}
<fieldset class="wide pays"><legend>How buyers can pay</legend>${Object.entries(PAY).map(([k, v]) => `<label><input type="checkbox" name="pay" value="${k}"${accepts(e, k) ? ' checked' : ''}> ${v}</label>`).join('')}</fieldset>
${field('Description', `<textarea name="description" rows="3" maxlength="600" required>${esc(e.description || '')}</textarea>`, true)}
${field('Features, one per line', `<textarea name="features" rows="4">${esc((e.features || []).join('\n'))}</textarea>`, true)}
${field('ZIP file, up to 90 MB' + (e.hasFile ? ' (leave empty to keep the current one)' : ''), `<input name="file" type="file" accept=".zip"${e.hasFile ? '' : ' required'}>`)}
${field('Cover picture (optional, under 2 MB)', '<input name="image" type="file" accept="image/png,image/jpeg,image/webp">')}
<button class="wide" type="submit">${edit ? 'Save changes' : 'Publish product'}</button></form></section>`;

  const list = `<section class="panel"><header><h2>Your products</h2><span class="label">${items.length} total</span></header>${items.length ? `<div class="items">${items.map((p) => `
<article><div class="thumb">${p.image ? `<img src="${esc(p.image)}" alt="">` : esc((p.name || '?')[0])}</div>
<div class="info"><b>${esc(p.name)}</b><span class="label">${money(p.priceNgn || 0, 'NGN')} · ${money(p.price || 0, 'USD')}</span><span class="label">${Object.keys(PAY).filter((k) => accepts(p, k)).map((k) => PAY[k].split(' ')[0]).join(' · ')}</span>
<span class="tag ${p.hidden ? '' : p.hasFile ? 'ok' : 'warn'}">${p.hidden ? 'Hidden' : p.hasFile ? 'Live' : 'Listed, no file'}</span></div>
<div class="acts"><a class="link" href="?tab=products&edit=${esc(p.id)}">Edit</a><form method="post" action="/dashboard/products"><button class="ghost" name="toggle" value="${esc(p.id)}">${p.hidden ? 'Show' : 'Hide'}</button></form></div></article>`).join('')}</div>` : '<p class="empty">No products yet.</p>'}</section>`;

  return `${error ? `<p class="panel notice">${esc(error)}</p>` : url.searchParams.get('saved') ? '<p class="panel good">Saved. Your store is updated.</p>' : ''}<div class="split">${form}${list}</div>`;
}

const CSS = `:root{color-scheme:dark;--bg:#0b0a09;--panel:#15130f;--line:#2b2619;--ink:#f7f2e7;--soft:#a9a08d;--mark:#e6b422;--up:#6fd08c;--down:#ff8f7d}
@media (prefers-color-scheme:light){:root{color-scheme:light;--bg:#f6f3ea;--panel:#fff;--line:#e8e1cd;--ink:#17140f;--soft:#6a6354;--mark:#a87900;--up:#17763a;--down:#b3321f}}
*{box-sizing:border-box;margin:0;padding:0}body{background:var(--bg);color:var(--ink);font:14px/1.5 Inter,system-ui,sans-serif;padding:0 16px 40px}
.wrap{max-width:1080px;margin:auto;display:grid;gap:12px}
.top{display:flex;flex-wrap:wrap;gap:12px;align-items:center;justify-content:space-between;padding:20px 0 8px}
.brand{display:flex;gap:10px;align-items:center}.logo{width:38px;height:38px;border-radius:10px;background:#0b0a09;border:1px solid #e6b422;color:#e6b422;display:grid;place-items:center;font-weight:800}
h1{font-size:17px;line-height:1.2}h2{font-size:14px}.label{color:var(--soft);font-size:12px}
.seg{display:flex;background:var(--panel);border:1px solid var(--line);border-radius:999px;padding:3px}
.seg a{padding:7px 16px;border-radius:999px;color:var(--soft);text-decoration:none;font-weight:600}.seg a[aria-current]{background:#e6b422;color:#14110d}
.panel{background:var(--panel);border:1px solid var(--line);border-radius:16px;padding:16px;min-width:0}
.panel>header{display:flex;justify-content:space-between;align-items:baseline;gap:8px;margin-bottom:14px}
.stats{display:grid;gap:12px;grid-template-columns:repeat(4,1fr)}.stat{display:flex;flex-direction:column;gap:4px}
.stat strong{font-size:28px;line-height:1.2;letter-spacing:-.02em;overflow-wrap:anywhere}.delta{font-size:12px;color:var(--soft)}.delta.up{color:var(--up)}.delta.down{color:var(--down)}
.plot{display:flex;gap:8px;height:200px;margin-top:22px}.axis{display:flex;flex-direction:column;justify-content:space-between;text-align:right;color:var(--soft);font-size:11px;line-height:0}
.bars{flex:1;display:flex;gap:2px;border-bottom:1px solid var(--line);background:linear-gradient(var(--line),var(--line)) 0 0/100% 1px no-repeat,linear-gradient(var(--line),var(--line)) 0 50%/100% 1px no-repeat}
.col{flex:1;display:flex;align-items:flex-end;justify-content:center;height:100%}.col i{position:relative;width:100%;max-width:28px;background:var(--mark);border-radius:4px 4px 0 0}.col:hover{background:rgba(230,180,34,.12)}
.col em{position:absolute;bottom:100%;left:50%;transform:translateX(-50%);font-style:normal;font-size:11px;font-weight:700;padding-bottom:2px}
.dates{display:flex;justify-content:space-between;color:var(--soft);font-size:11px;margin-top:6px;padding-left:30px}
details{margin-top:12px}summary{cursor:pointer;color:var(--soft);font-size:12px}
.grid{display:grid;gap:12px;grid-template-columns:repeat(2,1fr)}.grid>:last-child:nth-child(odd){grid-column:1/-1}
ul{list-style:none;display:grid;gap:10px}li div{display:flex;justify-content:space-between;gap:12px}li span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}li i{display:block;height:4px;border-radius:4px;background:var(--mark);margin-top:4px}
table{width:100%;border-collapse:collapse;margin-top:8px}th{text-align:left;color:var(--soft);font-weight:500;font-size:12px}th,td{padding:8px 8px 8px 0;border-bottom:1px solid var(--line);overflow-wrap:anywhere}td:last-child,th:last-child{text-align:right;padding-right:0}
.tag{border:1px solid var(--line);border-radius:999px;padding:1px 8px;font-size:11px;color:var(--soft);white-space:nowrap}
.empty{color:var(--soft);padding:12px 0}.notice{border-color:var(--down)}.good{border-color:var(--up)}
.tabs{display:flex;gap:4px;border-bottom:1px solid var(--line)}.tabs a{padding:10px 16px;color:var(--soft);text-decoration:none;font-weight:600;border-bottom:3px solid transparent}.tabs a[aria-current]{color:var(--ink);border-color:#e6b422}
.stat.hero{background:linear-gradient(135deg,#e6b422,#f3d272);border-color:transparent;color:#14110d}.stat.hero .label,.stat.hero .delta{color:#3d3210}
.stat svg{width:20px;height:20px;fill:none;stroke:var(--mark);stroke-width:2;stroke-linecap:round;stroke-linejoin:round;margin-bottom:4px}.stat.hero svg{stroke:#14110d}
.split{display:grid;gap:12px;grid-template-columns:1.2fr 1fr;align-items:start}
.form{display:grid;grid-template-columns:1fr 1fr;gap:12px}.form label{display:grid;gap:4px;align-content:start;font-size:12px;color:var(--soft);min-width:0}.wide{grid-column:1/-1}
input,select,textarea{width:100%;font:inherit;font-size:16px;color:var(--ink);background:var(--bg);border:1px solid var(--line);border-radius:10px;padding:10px}input:focus,select:focus,textarea:focus{outline:2px solid #e6b422}
button{font:inherit;font-weight:700;background:#e6b422;color:#14110d;border:0;border-radius:999px;padding:12px 20px;cursor:pointer}.ghost{background:none;color:var(--ink);border:1px solid var(--line);padding:6px 14px;font-weight:600}
.items{display:grid}.items article{display:flex;gap:12px;align-items:center;padding:12px 0;border-bottom:1px solid var(--line)}
.thumb{width:52px;height:52px;flex:none;border-radius:12px;background:#2b2410;color:#f0cb5c;display:grid;place-items:center;font-size:20px;font-weight:800;overflow:hidden}.thumb img{width:100%;height:100%;object-fit:cover}
.info{flex:1;display:grid;justify-items:start;gap:2px;min-width:0;overflow-wrap:anywhere}.acts{display:flex;gap:8px;align-items:center}.link{color:var(--mark);font-weight:600;text-decoration:none}.tag.ok{color:var(--up)}.tag.warn{color:var(--down)}
.pays{border:1px solid var(--line);border-radius:10px;padding:8px 12px 12px;display:flex;flex-wrap:wrap;gap:6px 18px}.pays legend{font-size:12px;color:var(--soft);padding:0 4px}.form .pays label{display:flex;gap:8px;align-items:center;font-size:14px;color:var(--ink);min-height:32px}.pays input{width:18px;height:18px;accent-color:#e6b422}
.codebox button{justify-self:center;padding:10px 32px}.codebox{max-width:360px;margin:12vh auto;text-align:center}.codebox form{display:grid;gap:12px}.codebox input{text-align:center;font-size:28px;letter-spacing:8px}.out{margin-top:16px;text-align:right}
@media (max-width:760px){.stats{grid-template-columns:1fr 1fr}.grid,.split,.form{grid-template-columns:1fr}.stat strong{font-size:22px}}`;

function locked(request, env) {
  const [, encoded] = (request.headers.get('Authorization') || '').split(' ');
  let email = '', password = '';
  try {
    const [name, ...rest] = atob(encoded || '').split(':');
    email = name.trim().toLowerCase(); password = rest.join(':');
  } catch (e) {}
  if (!env.DASH_EMAIL || !env.DASH_PASSWORD || email !== env.DASH_EMAIL.trim().toLowerCase() || password !== env.DASH_PASSWORD) return new Response('Password required', { status: 401, headers: { 'WWW-Authenticate': 'Basic realm="VibrantRevolve"' } });
  return null;
}

// ---- Second step: a 6-digit code emailed to DASH_EMAIL, then a 12-hour session cookie ----
// On when RESEND_API_KEY and MAIL_FROM are set; without them the password alone is used, so you are never locked out.
const codeOn = (env) => Boolean(env.RESEND_API_KEY && env.MAIL_FROM);
const CODE_MS = 10 * 60 * 1000, TRIES = 5;
const sessionFor = async (env, expires) => expires + '.' + await hmac(env.DASH_PASSWORD, 'session:' + env.DASH_EMAIL + ':' + expires);
const setSession = (value, age) => `vr_session=${value}; Path=/dashboard; HttpOnly; Secure; SameSite=Lax; Max-Age=${age}`;
const go = (location, cookie) => new Response(null, { status: 303, headers: { Location: location, ...(cookie ? { 'Set-Cookie': cookie } : {}) } });
async function signedIn(request, env) {
  const value = (/(?:^|;\s*)vr_session=([^;]+)/.exec(request.headers.get('Cookie') || '') || [])[1] || '';
  const expires = Number(value.split('.')[0]);
  return expires > Date.now() && value === await sessionFor(env, expires);
}

async function codeRecord(env) {
  const o = await env.FILES.get('otp/owner');
  return o ? { ...JSON.parse(await o.text()), etag: o.etag } : null;
}
// Saves only if nobody else changed the record meanwhile, so parallel guesses cannot skip the counter.
const saveCode = (env, { etag, ...record }) => env.FILES.put('otp/owner', JSON.stringify(record), etag ? { onlyIf: { etagMatches: etag } } : {});

async function sendCode(env) {
  const old = await codeRecord(env), now = Date.now();
  const live = old && old.until > now; // the guess limit covers this whole window, resends included
  if (live && old.tries >= TRIES) return 'Too many wrong codes. Wait 10 minutes, then reload this page.';
  if (live && old.sent > now - 60000) return 'A code was sent to your email. Wait a minute before asking for another.';
  const code = String(crypto.getRandomValues(new Uint32Array(1))[0] % 1000000).padStart(6, '0');
  const record = { hash: await hmac(env.DASH_PASSWORD, 'code:' + code), expires: now + CODE_MS, sent: now,
    until: live ? old.until : now + CODE_MS, tries: live ? old.tries : 0, etag: old && old.etag };
  if (!(await saveCode(env, record))) return 'Reload this page to get your code.';
  const r = await fetch('https://api.resend.com/emails', { method: 'POST',
    headers: { Authorization: 'Bearer ' + env.RESEND_API_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: env.MAIL_FROM, to: [env.DASH_EMAIL.trim()], subject: 'Your dashboard code: ' + code,
      text: `Your VibrantRevolve dashboard code is ${code}. It works for 10 minutes.\n\nIf you did not try to sign in, change your dashboard password now.` }) }).catch(() => null);
  if (!r || !r.ok) {
    const saved = await codeRecord(env);
    if (saved) await saveCode(env, { ...saved, sent: 0 });
    return 'The code email could not be sent. Check RESEND_API_KEY and MAIL_FROM, then reload.';
  }
  return 'We emailed you a 6-digit code.';
}

const codePage = (message) => new Response(`<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Enter your code</title><style>${CSS}</style></head><body><main class="wrap"><section class="panel codebox"><h1>Check your email</h1><p>${esc(message)}</p>
<form method="post" action="/dashboard/verify"><input name="code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" maxlength="6" required aria-label="6-digit code" placeholder="000000"><button>Sign in</button></form><p><a class="link" href="/dashboard">Send a new code</a></p></section></main></body></html>`,
  { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'" } });

async function verifyCode(request, env) {
  if (request.headers.get('Origin') !== new URL(request.url).origin) return new Response('Forbidden', { status: 403 });
  const code = String((await request.formData()).get('code') || '').trim();
  const record = await codeRecord(env);
  if (!record || record.expires < Date.now()) return codePage('That code has expired. Press "Send a new code".');
  if (record.tries >= TRIES) return codePage('Too many wrong codes. Wait 10 minutes, then ask for a new one.');
  if (!(await saveCode(env, { ...record, tries: record.tries + 1 }))) return codePage('Please enter the code again.');
  if (record.hash !== await hmac(env.DASH_PASSWORD, 'code:' + code)) return codePage('Wrong code. Please try again.');
  await env.FILES.delete('otp/owner');
  return go('/dashboard', setSession(await sessionFor(env, Date.now() + 12 * 36e5), 12 * 3600));
}

async function dashboard(request, env) {
  const no = locked(request, env);
  if (no) return no;
  if (codeOn(env) && !(await signedIn(request, env))) return codePage(await sendCode(env));
  const url = new URL(request.url);
  const days = url.searchParams.get('days') === '30' ? 30 : 7;
  const tab = url.searchParams.get('tab') === 'products' ? 'products' : 'overview';
  const link = (k, label) => `<a href="?tab=${k}"${tab === k ? ' aria-current="page"' : ''}>${label}</a>`;
  const page = (body, controls, subtitle) => new Response(`<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>VibrantRevolve dashboard</title><style>${CSS}</style></head><body><main class="wrap">
<div class="top"><div class="brand"><span class="logo">VR</span><div><h1>VibrantRevolve</h1><span class="label">${subtitle}</span></div></div>${controls}</div><nav class="tabs" aria-label="Sections">${link('overview', 'Overview')}${link('products', 'Products')}</nav>
${body}${codeOn(env) ? '<form class="out" method="post" action="/dashboard/signout"><button class="ghost">Sign out</button></form>' : '<p class="panel notice">Email code is off. Add RESEND_API_KEY and MAIL_FROM to the Worker to turn it on.</p>'}</main></body></html>`,
    { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; form-action 'self'; frame-ancestors 'none'" } });
  if (tab === 'products') return page(await productsTab(env, url).catch((e) => `<p class="panel notice">${esc(e.message)}</p>`), '', 'Products');
  const safe = (p) => p.then((value) => ({ value }), (e) => ({ error: e.message }));
  const [t, s] = await Promise.all([safe(traffic(env, days)), safe(sales(env, days))]);

  const from = isoDay(days - 1), v = t.value;
  const byDate = new Map((v ? v.days : []).map((d) => [d.dimensions.date, d]));
  const series = Array.from({ length: days }, (_, i) => {
    const date = isoDay(days - 1 - i), d = byDate.get(date);
    return { date, visits: d ? d.sum.visits : 0, views: d ? d.count : 0 };
  });
  const before = (v ? v.days : []).filter((d) => d.dimensions.date < from);
  const add = (list, f) => list.reduce((a, x) => a + f(x), 0);
  const visits = add(series, (d) => d.visits), views = add(series, (d) => d.views);
  const now = (s.value || []).filter((x) => x.time >= from), past = (s.value || []).filter((x) => x.time < from);
  const revenue = (cur) => add(now.filter((x) => x.currency === cur), (x) => Number(x.amount));
  const top = (rows, key, label, val = (r) => r.sum.visits) => rows.map((r) => [label(r.dimensions[key]), val(r)]);

  const stats = `<div class="stats">
${stat('Visits', v ? num(visits) : '–', v ? delta(visits, add(before, (d) => d.sum.visits), days) : '')}
${stat('Page views', v ? num(views) : '–', v ? delta(views, add(before, (d) => d.count), days) : '')}
${stat('Sales', s.value ? num(now.length) : '–', s.value ? delta(now.length, past.length, days) : '')}
${stat('Revenue', s.value ? money(revenue('NGN'), 'NGN') : '–', s.value ? `<span class="delta">plus ${money(revenue('USD'), 'USD')} via PayPal</span>` : '')}</div>`;

  const panels = v ? `${chart(series)}<div class="grid">
${ranked('Top pages', 'views', top(v.pages.slice(0, 6), 'requestPath', pageName, (r) => r.count))}
${ranked('Free tools', 'views', top(v.pages.filter((r) => /^\/(tools\/[^/]+|brand-studio)\//.test(r.dimensions.requestPath)).slice(0, 6), 'requestPath', pageName, (r) => r.count))}
${ranked('Traffic sources', 'visits', top(v.sources, 'refererHost', (h) => h || 'Direct or unknown'))}
${ranked('Countries', 'visits', top(v.countries, 'countryName', countryName))}
${ranked('Devices', 'visits', top(v.devices, 'deviceType', titleCase))}</div>` : '';

  const orders = `<section class="panel"><header><h2>Recent sales</h2><span class="label">Last ${days} days</span></header>${now.length
    ? `<table><tr><th>Date</th><th>Product and buyer</th><th>Amount</th></tr>${now.slice(0, 20).map((x) => `<tr><td>${shortDate(x.time.slice(0, 10))}</td><td>${esc(titleCase(x.product))}<br><span class="label">${esc(x.email)}</span></td><td>${money(x.amount, x.currency)}<br><span class="tag">${x.currency === 'NGN' ? 'Paystack' : 'PayPal'}</span></td></tr>`).join('')}</table>`
    : '<p class="empty">No sales in this period yet.</p>'}</section>`;

  const problems = [t.error, s.error && 'Sales: ' + s.error].filter(Boolean).map((m) => `<p class="panel notice">${esc(m)}</p>`).join('');
  const range = (n) => `<a href="?days=${n}"${days === n ? ' aria-current="page"' : ''}>${n} days</a>`;

  const best = Object.entries(now.reduce((m, x) => ((m[x.product] = (m[x.product] || 0) + 1), m), {})).sort((x, y) => y[1] - x[1]).slice(0, 6).map(([k, n]) => [titleCase(k), n]);
  return page(`${problems}${stats}${panels}<div class="grid">${ranked('Best sellers', 'sales', best)}</div>${orders}`,
    `<nav class="seg" aria-label="Period">${range(7)}${range(30)}</nav>`, `${shortDate(from)} to ${shortDate(isoDay(0))} (UTC)`);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const cors = { 'Access-Control-Allow-Origin': env.SITE_URL, 'Access-Control-Allow-Methods': 'GET,POST', 'Access-Control-Allow-Headers': 'Content-Type', Vary: 'Origin' };
    const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { ...cors, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
    if (request.method === 'OPTIONS') return new Response(null, { headers: cors });

    try {
      if (request.method === 'GET' && url.pathname === '/dashboard') return await dashboard(request, env);
      if (request.method === 'POST' && url.pathname === '/dashboard/products') {
        const no = locked(request, env);
        if (no) return no;
        if (codeOn(env) && !(await signedIn(request, env))) return go('/dashboard');
        return await productAction(request, env);
      }
      if (request.method === 'POST' && url.pathname === '/dashboard/verify') return locked(request, env) || (codeOn(env) ? await verifyCode(request, env) : go('/dashboard'));
      if (request.method === 'POST' && url.pathname === '/dashboard/signout') return request.headers.get('Origin') === url.origin ? go('/dashboard', setSession('', 0)) : new Response('Forbidden', { status: 403 });
      if (request.method === 'GET' && url.pathname === '/products') {
        const saved = await savedProducts(env);
        return json({ products: saved.filter((p) => !p.hidden), hidden: saved.filter((p) => p.hidden).map((p) => p.id) });
      }
      const image = request.method === 'GET' && url.pathname.match(/^\/image\/([a-z0-9-]{1,80})$/);
      if (image) {
        const file = await env.FILES.get('images/' + image[1]);
        return file ? new Response(file.body, { headers: { 'Content-Type': file.httpMetadata.contentType, 'Cache-Control': 'public, max-age=86400', 'X-Content-Type-Options': 'nosniff' } }) : json({ error: 'Not found' }, 404);
      }
      if (request.method === 'POST' && url.pathname === '/webhook/paystack') return await paystackHook(request, env);
      if (request.method === 'POST' && url.pathname === '/webhook/paypal') return await paypalHook(request, env);

      if (request.method === 'POST' && url.pathname === '/checkout') {
        const { id, email } = await request.json().catch(() => ({}));
        if (!/^[a-z0-9-]{1,80}$/.test(id || '') || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email || '')) return json({ error: 'Check your email address.' }, 400);
        const p = await findProduct(env, id);
        const amount = Math.round(Number(p && p.priceNgn) * 100);
        if (!(amount > 0) || !accepts(p, 'paystack') || !(await env.FILES.head(id + '.zip'))) return json({ error: 'This product is not available for instant download.' }, 404);
        const reference = 'vr-' + crypto.randomUUID();
        const res = await paystack(env, '/transaction/initialize', { method: 'POST', body: JSON.stringify({
          email, amount, currency: 'NGN', reference, callback_url: env.SITE_URL + '/store/thanks/',
          metadata: { product: id, sig: await sign(env, `${reference}|${id}|${amount}`) }
        }) });
        return res.status ? json({ url: res.data.authorization_url }) : json({ error: 'Paystack could not start the payment.' }, 502);
      }

      if (request.method === 'POST' && url.pathname === '/paypal/checkout') {
        const { id } = await request.json().catch(() => ({}));
        if (!env.PAYPAL_SECRET || !/^[a-z0-9-]{1,80}$/.test(id || '')) return json({ error: 'PayPal is not available.' }, 404);
        const p = await findProduct(env, id);
        const price = Number(p && p.price);
        if (!(price > 0) || !accepts(p, 'paypal') || !(await env.FILES.head(id + '.zip'))) return json({ error: 'This product is not available for instant download.' }, 404);
        const value = price.toFixed(2);
        const o = await paypal(env, '/v2/checkout/orders', 'POST', { intent: 'CAPTURE',
          purchase_units: [{ description: String(p.name).slice(0, 120), custom_id: await ppTag(env, id, value), amount: { currency_code: 'USD', value } }],
          application_context: { brand_name: 'VibrantRevolve', user_action: 'PAY_NOW', shipping_preference: 'NO_SHIPPING',
            return_url: env.SITE_URL + '/store/thanks/', cancel_url: env.SITE_URL + '/store/' } });
        const link = (o.links || []).find((l) => l.rel === 'approve' || l.rel === 'payer-action');
        return link ? json({ url: link.href }) : json({ error: 'PayPal could not start the payment.' }, 502);
      }

      if (request.method === 'GET' && (url.pathname === '/order' || url.pathname === '/download')) {
        const reference = url.searchParams.get('reference');
        const token = url.searchParams.get('token');
        const order = token ? await paypalOrder(env, token) : await paidOrder(env, reference);
        if (order.error) return json({ error: order.error }, 403);
        if (url.pathname === '/order') return json({ product: order.product, download: `${url.origin}/download?${token ? 'token=' + token : 'reference=' + reference}` });
        const file = await env.FILES.get(order.product + '.zip');
        if (!file) return json({ error: 'File missing. Message us with your reference.' }, 404);
        return new Response(file.body, { headers: { 'Content-Type': 'application/zip', 'Content-Disposition': `attachment; filename="${order.product}.zip"`, 'Cache-Control': 'private, no-store' } });
      }
      return json({ error: 'Not found' }, 404);
    } catch (e) {
      return json({ error: 'Something went wrong. Please try again.' }, 500);
    }
  }
};
