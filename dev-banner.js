(function () {
  var KEY = "haviko_dev_banner_dismissed_v1";
  try { if (localStorage.getItem(KEY)) return; } catch (e) {}
  fetch("https://dlapwemckfhxklytbqkk.supabase.co/rest/v1/rpc/get_system_status", {
    method: "POST",
    headers: { apikey: "sb_publishable_VeeQLARNn-sULZ4snvp3HA_Hd78H5RN", "Content-Type": "application/json" },
    body: "{}"
  }).then(function (r) { return r.ok ? r.json() : null; }).then(function (status) {
    if (!status || !status.development_banner_enabled) return;
    var banner = document.getElementById("haviko-dev-banner");
    document.getElementById("haviko-dev-banner-text").textContent = status.development_banner_message || "haviko. ist aktuell noch in der Entwicklung.";
    banner.style.display = "flex";
    document.getElementById("haviko-dev-banner-dismiss").addEventListener("click", function () {
      banner.style.display = "none";
      try { localStorage.setItem(KEY, "1"); } catch (e) {}
    });
  }).catch(function () {});
})();

