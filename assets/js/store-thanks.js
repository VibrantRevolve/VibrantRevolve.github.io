// Shows the download button once the store Worker confirms the Paystack payment.
(function () {
  var CFG = window.VR_CONFIG || {}, msg = document.getElementById('msg');
  var q = new URLSearchParams(location.search), token = q.get('token') || '';
  var ref = token || q.get('reference') || '';
  if (ref) document.getElementById('ref').textContent = 'Reference: ' + ref + ' (keep this; the link works for 7 days)';
  if (!ref || !CFG.storeApiUrl) { msg.textContent = 'No order found on this link.'; return; }
  fetch(CFG.storeApiUrl.replace(/\/$/, '') + '/order?' + (token ? 'token=' : 'reference=') + encodeURIComponent(ref))
    .then(function (r) { return r.json(); })
    .then(function (d) {
      if (!d.download) throw new Error(d.error);
      msg.textContent = 'Payment confirmed. Thank you!';
      var a = document.getElementById('dl'); a.href = d.download; a.hidden = false;
    })
    .catch(function (e) { msg.textContent = (e.message || 'Could not confirm the payment.') + ' Refresh in a moment, or message us with your reference.'; });
})();
