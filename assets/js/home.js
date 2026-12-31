// Home page: theme button, mobile menu, and testimonials (shown only when real ones exist).
(function () {
  var menu = document.getElementById('menuBtn'), nav = document.getElementById('mobileNav');
  menu.addEventListener('click', function () {
    var open = nav.classList.toggle('open');
    menu.setAttribute('aria-expanded', open);
    menu.textContent = open ? '\u2715' : '\u2630';
  });
  // Only one menu dropdown open at a time.
  var dds = document.querySelectorAll('.h-dd');
  document.addEventListener('click', function (e) { dds.forEach(function (d) { if (!d.contains(e.target)) d.open = false; }); });
  document.addEventListener('keydown', function (e) { if (e.key === 'Escape') dds.forEach(function (d) { d.open = false; }); });
  var track = document.getElementById('projects');
  document.querySelectorAll('.h-arrow').forEach(function (b) {
    b.addEventListener('click', function () { track.scrollBy({ left: Number(b.dataset.slide) * track.clientWidth * 0.8, behavior: 'smooth' }); });
  });
  fetch('/assets/data/testimonials.json').then(function (r) { return r.json(); }).then(function (d) {
    var items = (d && d.items) || [];
    if (!items.length) return;
    var grid = document.getElementById('testimonialsGrid');
    items.forEach(function (t) {
      var q = document.createElement('blockquote'), p = document.createElement('p'), who = document.createElement('b');
      q.className = 'h-quote'; p.textContent = '\u201C' + t.quote + '\u201D';
      who.textContent = t.name + (t.role ? ', ' + t.role : '');
      q.append(p, who); grid.appendChild(q);
    });
    document.getElementById('testimonials').hidden = false;
    document.getElementById('howWeWork').hidden = true;
  }).catch(function () {});
})();
