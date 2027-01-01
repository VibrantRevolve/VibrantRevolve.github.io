// Pre-renders the product cards into store/index.html so the store is visible even if
// the browser script or JSON fails to load (and so search engines can read it).
// Also validates assets/data/products.json and fails with a clear message if it is broken.
import { readFile, writeFile } from 'node:fs/promises';

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
let data;
try { data = JSON.parse(await readFile('assets/data/products.json', 'utf8')); }
catch (e) { console.error(`products.json is not valid JSON: ${e.message}\nCheck for a missing comma, a missing quote, or a stray character near your last edit.`); process.exit(1); }
const products = data.products;
if (!Array.isArray(products) || !products.length) { console.error('products.json must contain a non-empty "products" list.'); process.exit(1); }
const seen = new Set();
for (const p of products) {
  for (const k of ['id', 'name', 'category', 'price']) if (p[k] === undefined || p[k] === '') { console.error(`A product is missing "${k}": ${JSON.stringify(p).slice(0, 80)}`); process.exit(1); }
  if (seen.has(p.id)) { console.error(`Duplicate product id: ${p.id}`); process.exit(1); }
  seen.add(p.id);
}

const w = {}; new Function('window', await readFile('assets/js/icons.js', 'utf8'))(w);
let wa = '2349012739299';
try { wa = (await readFile('assets/js/site-config.js', 'utf8')).match(/whatsapp:\s*"(\d+)"/)?.[1] || wa; } catch {}

const CATS = { script: 'Script', template: 'Template', ecommerce: 'Ecommerce', tool: 'Tool', asset: 'Design', guide: 'Guide' };
const card = (p, i) => {
  const orig = p.originalPrice > p.price ? `<s>$${esc(p.originalPrice)}</s>` : '';
  const tag = p.tag ? `<span class="pcard-tag">${esc(p.tag)}</span>` : '';
  const feats = (p.features || []).map((f) => `<li>${esc(f)}</li>`).join('');
  const msg = encodeURIComponent(`Hi, I want to buy "${p.name}" ($${p.price}). Please send payment details.`);
  return `        <article class="pcard" data-category="${esc(p.category)}" data-price="${esc(p.price)}" data-name="${esc(p.name)}" data-i="${i}">
          <div class="pcard-cover">${w.VRIcons.svg(p.icon || 'globe', '2.6rem')}${tag}</div>
          <div class="pcard-body">
            <span class="pcard-cat">${esc(CATS[p.category] || p.category)}</span><h3>${esc(p.name)}</h3><p>${esc(p.description)}</p>
            ${feats ? `<details><summary>Details</summary><ul>${feats}</ul></details>` : ''}
            <div class="pcard-foot"><div class="pcard-price">$${esc(p.price)} ${orig}</div><a class="btn btn-primary buy-now-btn" data-id="${esc(p.id)}" href="https://wa.me/${wa}?text=${msg}" target="_blank" rel="noopener">Buy now</a></div>
          </div></article>`;
};

const html = await readFile('store/index.html', 'utf8');
const block = `<!-- products:start -->\n${products.map(card).join('\n')}\n        <!-- products:end -->`;
let out;
if (html.includes('<!-- products:start -->')) out = html.replace(/<!-- products:start -->[\s\S]*?<!-- products:end -->/, () => block);
else out = html.replace(/(<div class="shop-grid" id="products-grid"[^>]*>)[\s\S]*?(<\/div>\s*\n\s*<!-- Guarantee Banner -->)/, (m, a, b) => `${a}\n        ${block}\n      ${b}`);
if (out === html && !html.includes('<!-- products:start -->')) { console.error('Could not find the product grid in store/index.html.'); process.exit(1); }
await writeFile('store/index.html', out);
console.log(`Store pre-rendered with ${products.length} product(s).`);
