(function () {
  var api = ((window.VR_CONFIG || {}).storeApiUrl || '').replace(/\/$/, '');
  var msg = document.getElementById('login-msg'), go = document.getElementById('login-go');
  if (!/^https:\/\//.test(api)) {
    msg.textContent = 'The dashboard is not switched on yet. Deploy the Cloudflare Worker (see workers/store/README.md), then put its address in storeApiUrl in assets/js/site-config.js.';
    return;
  }
  msg.textContent = 'Sign in with your email and password.';
  go.href = api + '/dashboard';
  go.hidden = false;
})();
