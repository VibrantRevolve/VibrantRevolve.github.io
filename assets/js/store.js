// VibrantRevolve store: renders products.json, filters, and the checkout modal
// (hosted checkout link, PayPal, WhatsApp). Delivery of files is handled by your
// checkout platform or manually after you confirm payment.
(function () {
  const CFG = window.VR_CONFIG || {};
  const CUR = CFG.currency || 'USD';
  const grid = document.getElementById('products-grid');
  const modal = document.getElementById('paymentModal');
  if (!grid || !modal) return;

  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const safeUrl = (u) => (/^https?:\/\//i.test(u || '') ? u : '');
  let products = [];
  let current = null;
  let paypalLoaded = null;

  const accepts = (p, method) => !Array.isArray(p.pay) || p.pay.includes(method);
  const inNaira = (p) => p.priceNgn > 0 && accepts(p, 'paystack');
  const priceText = (p) => (inNaira(p) ? `₦${Number(p.priceNgn).toLocaleString('en-NG')}` : `$${p.price}`);
  const CATS = { script: 'Script', template: 'Template', ecommerce: 'Ecommerce', tool: 'Tool', asset: 'Design', guide: 'Guide' };
  function card(p, i) {
    const orig = p.originalPrice > p.price && !inNaira(p) ? `<s>$${esc(p.originalPrice)}</s>` : '';
    const price = inNaira(p) ? `${esc(priceText(p))}${accepts(p, 'paypal') ? `<small>or $${esc(p.price)}</small>` : ''}` : `$${esc(p.price)} ${orig}`;
    const tag = p.tag ? `<span class="pcard-tag">${esc(p.tag)}</span>` : '';
    const feats = (p.features || []).map((f) => `<li>${esc(f)}</li>`).join('');
    const preview = safeUrl(p.previewUrl) ? `<a href="${esc(safeUrl(p.previewUrl))}" target="_blank" rel="noopener">Live preview</a>` : '';
    const cover = safeUrl(p.image) ? `<img src="${esc(p.image)}" alt="" loading="lazy">` : window.VRIcons ? VRIcons.svg(p.icon || 'globe', '2.6rem') : '';
    return `<article class="pcard" data-category="${esc(p.category)}" data-price="${esc(p.price)}" data-name="${esc(p.name)}" data-i="${i}">
      <div class="pcard-cover">${cover}${tag}</div>
      <div class="pcard-body">
        <span class="pcard-cat">${esc(CATS[p.category] || p.category)}</span><h3>${esc(p.name)}</h3><p>${esc(p.description)}</p>
        ${feats || preview ? `<details><summary>Details</summary><ul>${feats}</ul>${preview}</details>` : ''}
        <div class="pcard-foot"><div class="pcard-price">${price}</div><button type="button" class="btn btn-primary buy-now-btn" data-id="${esc(p.id)}">Buy now</button></div>
      </div></article>`;
  }

  let chosen = 'all';
  const search = document.getElementById('store-search'), none = document.getElementById('store-none');
  function applyFilter(filter) {
    chosen = filter || chosen;
    const q = search ? search.value.trim().toLowerCase() : '';
    let shown = 0;
    grid.querySelectorAll('.pcard').forEach((c) => {
      const ok = (chosen === 'all' || c.dataset.category === chosen) && c.textContent.toLowerCase().includes(q);
      c.hidden = !ok;
      if (ok) shown++;
    });
    if (none) none.hidden = shown > 0;
    if (count) count.textContent = `${shown} product${shown === 1 ? '' : 's'}`;
    // Only offer categories that have something to sell.
    const have = new Set([...grid.querySelectorAll('.pcard')].map((c) => c.dataset.category));
    document.querySelectorAll('.store-filters button').forEach((b) => { b.hidden = b.dataset.filter !== 'all' && !have.has(b.dataset.filter); });
  }
  const count = document.getElementById('store-count'), sort = document.getElementById('store-sort');
  function applySort() {
    const by = sort ? sort.value : '';
    const d = (c) => c.dataset;
    const order = { low: (a, b) => d(a).price - d(b).price, high: (a, b) => d(b).price - d(a).price, name: (a, b) => d(a).name.localeCompare(d(b).name) }[by] || ((a, b) => d(a).i - d(b).i);
    [...grid.querySelectorAll('.pcard')].sort(order).forEach((c) => grid.appendChild(c));
  }
  if (sort) sort.addEventListener('change', applySort);

  // Grid or list, remembered on this device.
  function setView(view) {
    grid.classList.toggle('is-list', view === 'list');
    document.querySelectorAll('.view-toggle button').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.view === view)));
    try { localStorage.setItem('vr_store_view', view); } catch (e) {}
  }
  document.querySelectorAll('.view-toggle button').forEach((b) => b.addEventListener('click', () => setView(b.dataset.view)));
  let saved = 'grid';
  try { saved = localStorage.getItem('vr_store_view') === 'list' ? 'list' : 'grid'; } catch (e) {}
  setView(saved);
  if (search) search.addEventListener('input', () => applyFilter());

  function loadPayPal() {
    if (!CFG.paypalClientId) return Promise.reject(new Error('no client id'));
    if (window.paypal) return Promise.resolve();
    if (!paypalLoaded) {
      paypalLoaded = new Promise((res, rej) => {
        const s = document.createElement('script');
        s.src = `https://www.paypal.com/sdk/js?client-id=${encodeURIComponent(CFG.paypalClientId)}&currency=${encodeURIComponent(CUR)}&intent=capture`;
        s.onload = res;
        s.onerror = () => { paypalLoaded = null; rej(new Error('PayPal failed to load')); };
        document.head.appendChild(s);
      });
    }
    return paypalLoaded;
  }

  function waLink(text) {
    return `https://wa.me/${CFG.whatsapp}?text=${encodeURIComponent(text)}`;
  }

  function openModal(p) {
    current = p;
    document.getElementById('payment-product').textContent = p.name;
    document.getElementById('payment-price').textContent = priceText(p);
    const status = document.getElementById('pay-status');
    status.innerHTML = '';
    const opts = document.getElementById('pay-options');
    opts.innerHTML = '';
    const pp = document.getElementById('paypal-buttons');
    pp.innerHTML = '';

    // Card / transfer payment with automatic download, through workers/store.
    if (CFG.storeApiUrl && inNaira(p)) {
      opts.insertAdjacentHTML('beforeend', `<form id="ps-form" style="display:flex;flex-direction:column;gap:.5rem"><label for="ps-email">Your email (for the receipt)</label><input id="ps-email" type="email" required autocomplete="email" style="padding:.75rem;border-radius:8px;border:1px solid var(--border-color)"><button class="btn btn-primary" type="submit">Pay ₦${Number(p.priceNgn).toLocaleString('en-NG')} and download</button></form>`);
      document.getElementById('ps-form').addEventListener('submit', (e) => {
        e.preventDefault();
        const btn = e.target.querySelector('button'); btn.disabled = true; status.textContent = 'Opening Paystack…';
        fetch(CFG.storeApiUrl.replace(/\/$/, '') + '/checkout', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: p.id, email: document.getElementById('ps-email').value }) })
          .then((r) => r.json())
          .then((d) => { if (!d.url) throw new Error(d.error || 'Could not start payment.'); location.href = d.url; })
          .catch((err) => { btn.disabled = false; status.textContent = err.message + ' You can also order on WhatsApp.'; });
      });
    }

    const checkout = accepts(p, 'paystack') ? safeUrl(p.checkoutUrl) : '';
    if (checkout) {
      opts.insertAdjacentHTML('beforeend', `<a class="btn btn-primary" href="${esc(checkout)}" target="_blank" rel="noopener"><i class="fas fa-credit-card" aria-hidden="true"></i> Pay with Card / Bank Transfer</a>`);
    }

    // PayPal: Smart Buttons if a client ID is set; otherwise a PayPal link.
    const ppLink = !accepts(p, 'paypal') ? '' : safeUrl(p.paypalUrl) || (CFG.paypalMeUser ? `https://www.paypal.me/${encodeURIComponent(CFG.paypalMeUser)}/${p.price}${CUR}` : '');
    const autoPP = accepts(p, 'paypal') && CFG.storeApiUrl && CFG.paypalAutoDownload && p.price > 0;
    if (autoPP) {
      pp.innerHTML = `<button type="button" class="btn btn-secondary" id="pp-auto" style="width:100%">Pay $${esc(p.price)} with PayPal and download</button>`;
      document.getElementById('pp-auto').addEventListener('click', (e) => {
        const btn = e.currentTarget; btn.disabled = true; status.textContent = 'Opening PayPal…';
        fetch(CFG.storeApiUrl.replace(/\/$/, '') + '/paypal/checkout', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: p.id }) })
          .then((r) => r.json())
          .then((d) => { if (!d.url) throw new Error(d.error || 'Could not start payment.'); location.href = d.url; })
          .catch((err) => { btn.disabled = false; status.textContent = err.message + ' You can also order on WhatsApp.'; });
      });
    } else if (CFG.paypalClientId && accepts(p, 'paypal')) {
      pp.textContent = 'Loading PayPal…';
      loadPayPal().then(() => {
        if (current !== p) return;
        pp.textContent = '';
        window.paypal.Buttons({
          style: { layout: 'vertical', shape: 'rect', label: 'pay' },
          createOrder: (d, actions) => actions.order.create({
            purchase_units: [{ description: p.name.slice(0, 120), custom_id: p.id, amount: { currency_code: CUR, value: Number(p.price).toFixed(2) } }]
          }),
          onApprove: (d, actions) => actions.order.capture().then((det) => {
            pp.textContent = '';
            status.innerHTML = `<strong>Payment received. Thank you!</strong><br>Order ID: <code>${esc(det.id)}</code><br>
              <a class="btn btn-primary btn-sm" style="margin-top:.75rem" target="_blank" rel="noopener" href="${esc(waLink(`Hi, I paid for "${p.name}" via PayPal. Order ID: ${det.id}. Please send my files.`))}">Send order ID on WhatsApp to get your files</a><br>
              <small>Or email it to ${esc(CFG.supportEmail)}.</small>`;
          }),
          onError: () => { status.textContent = 'PayPal payment failed. Please try again or use another option.'; }
        }).render(pp);
      }).catch(() => {
        pp.textContent = '';
        if (ppLink) pp.innerHTML = `<a class="btn btn-secondary" href="${esc(ppLink)}" target="_blank" rel="noopener"><i class="fab fa-paypal" aria-hidden="true"></i> Pay with PayPal</a>`;
      });
    } else if (ppLink) {
      pp.innerHTML = `<a class="btn btn-secondary" href="${esc(ppLink)}" target="_blank" rel="noopener"><i class="fab fa-paypal" aria-hidden="true"></i> Pay with PayPal</a>`;
    }

    // WhatsApp stays as the fallback when no ticked method is set up yet, so a buyer is never stuck.
    const other = opts.children.length || autoPP || ppLink || (CFG.paypalClientId && accepts(p, 'paypal'));
    if (accepts(p, 'whatsapp') || !other) opts.insertAdjacentHTML('beforeend', `<a class="btn btn-secondary" style="background:#25d366;color:#fff;border-color:#25d366" target="_blank" rel="noopener" href="${esc(waLink(`Hi, I want to buy "${p.name}" (${priceText(p)}). Please send payment details.`))}"><i class="fab fa-whatsapp" aria-hidden="true"></i> Pay via WhatsApp</a>`);
    modal.classList.add('active');
  }

  const close = () => { modal.classList.remove('active'); current = null; };
  document.getElementById('pay-cancel').addEventListener('click', close);
  modal.addEventListener('click', (e) => { if (e.target === modal) close(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') close(); });

  document.querySelectorAll('.store-filters button').forEach((b) => b.addEventListener('click', () => {
    document.querySelectorAll('.store-filters button').forEach((x) => x.classList.remove('active'));
    b.classList.add('active');
    applyFilter(b.dataset.filter);
  }));
  grid.addEventListener('click', (e) => {
    const btn = e.target.closest('.buy-now-btn');
    if (!btn) return;
    const p = products.find((x) => x.id === btn.dataset.id);
    if (p) { e.preventDefault(); openModal(p); }
  });

  // Products added from the dashboard come from the store Worker and override the file.
  const uploaded = CFG.storeApiUrl ? fetch(CFG.storeApiUrl.replace(/\/$/, '') + '/products').then((r) => (r.ok ? r.json() : {})).catch(() => ({})) : Promise.resolve({});
  fetch('/assets/data/products.json', { cache: 'no-cache' })
    .then((r) => { if (!r.ok) throw new Error('products.json returned HTTP ' + r.status); return r.json(); })
    .then((d) => uploaded.then((u) => {
      const map = new Map((d.products || []).map((p) => [p.id, p]));
      (u.products || []).forEach((p) => map.set(p.id, Object.assign({}, map.get(p.id), p)));
      (u.hidden || []).forEach((id) => map.delete(id));
      return { products: [...map.values()] };
    }))
    .then((d) => { products = d.products || []; if (products.length) grid.innerHTML = products.map(card).join(''); applySort(); applyFilter(); })
    .catch((e) => {
      console.error('Store: could not load products.json.', e);
      if (!grid.querySelector('.pcard')) grid.innerHTML = '<p>Products could not be loaded right now. Please refresh, or message us on WhatsApp.</p>';
    });
})();
