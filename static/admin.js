// QuickSnack admin dashboard: stats, live orders, product management.
(() => {
  const $ = (s) => document.querySelector(s);
  const money = (c) => "$" + (c / 100).toFixed(2);
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));
  const STATUSES = { placed: "Placed", preparing: "Preparing", out_for_delivery: "Out for delivery", delivered: "Delivered", cancelled: "Cancelled" };

  let token = sessionStorage.getItem("qs_admin_token");
  let products = [];
  let editingId = null;
  let refreshTimer = null;

  function toast(msg) {
    const t = $("#toast");
    t.textContent = msg;
    t.classList.add("show");
    setTimeout(() => t.classList.remove("show"), 1800);
  }

  async function api(path, opts = {}) {
    const res = await fetch(path, {
      ...opts,
      headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: opts.body ? JSON.stringify(opts.body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    if (res.status === 401 && path !== "/api/admin/login") { logout(); throw new Error("Session expired"); }
    if (!res.ok) throw new Error(data.error || "Request failed");
    return data;
  }

  // ---------------------------------------------------------------- auth
  function showLogin() {
    $("#loginView").classList.remove("hidden");
    $("#dashView").classList.add("hidden");
    $("#logoutBtn").classList.add("hidden");
    $("#pw").focus();
  }
  function logout() {
    token = null;
    sessionStorage.removeItem("qs_admin_token");
    clearInterval(refreshTimer);
    showLogin();
  }
  $("#loginForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const msg = $("#loginMsg");
    msg.classList.add("hidden");
    try {
      ({ token } = await api("/api/admin/login", { method: "POST", body: { password: $("#pw").value } }));
      sessionStorage.setItem("qs_admin_token", token);
      $("#pw").value = "";
      startDashboard();
    } catch (err) {
      msg.textContent = err.message;
      msg.classList.remove("hidden");
    }
  });
  $("#logoutBtn").addEventListener("click", logout);

  // ---------------------------------------------------------------- dashboard
  async function startDashboard() {
    $("#loginView").classList.add("hidden");
    $("#dashView").classList.remove("hidden");
    $("#logoutBtn").classList.remove("hidden");
    await Promise.all([loadStats(), loadOrders(), loadProducts()]).catch(() => {});
    clearInterval(refreshTimer);
    refreshTimer = setInterval(() => { if (token) { loadStats().catch(() => {}); loadOrders().catch(() => {}); } }, 5000);
  }

  async function loadStats() {
    const s = await api("/api/admin/stats");
    $("#stats").innerHTML = `
      <div class="stat"><small>Orders (24h)</small><b>${s.orders_24h}</b></div>
      <div class="stat"><small>Revenue (24h)</small><b>${money(s.revenue_24h_cents)}</b></div>
      <div class="stat"><small>Active deliveries</small><b>${s.active}</b></div>
      <div class="stat"><small>Avg. order</small><b>${money(s.avg_order_cents)}</b></div>
      <div class="stat"><small>Top sellers (24h)</small><div style="margin-top:6px;font-size:.88rem">${
        s.top_items.length ? s.top_items.map((t) => `${esc(t.emoji)} ${esc(t.name)} <b style="display:inline;font-size:inherit">×${t.qty}</b>`).join("<br>") : "—"}</div></div>`;
  }

  async function loadOrders() {
    // Don't clobber a dropdown the admin is interacting with.
    if (document.activeElement?.matches("#ordersBody select")) return;
    const status = $("#statusFilter").value;
    const orders = await api(`/api/admin/orders${status ? `?status=${status}` : ""}`);
    $("#ordersBody").innerHTML = orders.length ? orders.map((o) => `
      <tr>
        <td><b>${esc(o.id)}</b><br><small style="color:var(--muted)">${new Date(o.created_at * 1000).toLocaleTimeString()}</small>
          ${o.auto && !["delivered", "cancelled"].includes(o.status) ? `<br><small style="color:var(--muted)">⏱ auto</small>` : ""}</td>
        <td>${esc(o.customer_name)}<br><small>${esc(o.phone)}</small><br><small style="color:var(--muted)">${esc(o.address)}</small>
          ${o.notes ? `<br><small>📝 ${esc(o.notes)}</small>` : ""}</td>
        <td class="items-cell">${o.items.map((i) => `${esc(i.emoji)} ${i.qty}× ${esc(i.name)}`).join("<br>")}</td>
        <td><b>${money(o.total_cents)}</b><br><small>${o.payment === "card" ? "💳 card" : "💵 cash"}${o.promo ? ` · ${esc(o.promo)}` : ""}</small></td>
        <td><select data-order="${esc(o.id)}" aria-label="Status for ${esc(o.id)}">
          ${Object.entries(STATUSES).map(([k, v]) => `<option value="${k}" ${k === o.status ? "selected" : ""}>${v}</option>`).join("")}
        </select></td>
      </tr>`).join("") : `<tr><td colspan="5" class="empty">No orders yet.</td></tr>`;
  }

  $("#statusFilter").addEventListener("change", loadOrders);
  $("#ordersBody").addEventListener("change", async (e) => {
    const sel = e.target.closest("select[data-order]");
    if (!sel) return;
    try {
      await api(`/api/admin/orders/${sel.dataset.order}`, { method: "PATCH", body: { status: sel.value } });
      toast(`${sel.dataset.order} → ${STATUSES[sel.value]}`);
      sel.blur();
      loadOrders();
      loadStats();
    } catch (err) { toast(err.message); }
  });

  // ---------------------------------------------------------------- products
  async function loadProducts() {
    products = await api("/api/products");
    $("#categoryList").innerHTML = [...new Set(products.map((p) => p.category))].map((c) => `<option value="${esc(c)}">`).join("");
    $("#productsBody").innerHTML = products.map((p) => `
      <tr>
        <td style="font-size:1.6rem">${esc(p.emoji)}</td>
        <td><b>${esc(p.name)}</b><br><small style="color:var(--muted)">${esc(p.description)}</small></td>
        <td>${esc(p.category)}</td>
        <td>${money(p.price_cents)}</td>
        <td><label class="toggle"><input type="checkbox" data-flag="in_stock" data-id="${p.id}" ${p.in_stock ? "checked" : ""}> ${p.in_stock ? "Yes" : "No"}</label></td>
        <td><label class="toggle"><input type="checkbox" data-flag="popular" data-id="${p.id}" ${p.popular ? "checked" : ""}> ${p.popular ? "Yes" : "No"}</label></td>
        <td style="white-space:nowrap"><button class="small-btn" data-edit="${p.id}">Edit</button>
          <button class="small-btn danger" data-del="${p.id}">Delete</button></td>
      </tr>`).join("");
  }

  $("#productsBody").addEventListener("change", async (e) => {
    const cb = e.target.closest("input[data-flag]");
    if (!cb) return;
    try {
      await api(`/api/admin/products/${cb.dataset.id}`, { method: "PATCH", body: { [cb.dataset.flag]: cb.checked } });
      toast("Saved");
    } catch (err) { toast(err.message); }
    loadProducts();
  });

  $("#productsBody").addEventListener("click", async (e) => {
    const edit = e.target.closest("[data-edit]");
    const del = e.target.closest("[data-del]");
    if (edit) openProductDialog(products.find((p) => p.id === Number(edit.dataset.edit)));
    if (del) {
      const p = products.find((x) => x.id === Number(del.dataset.del));
      if (!confirm(`Delete "${p.name}"? Past orders keep their copy of it.`)) return;
      try { await api(`/api/admin/products/${p.id}`, { method: "DELETE" }); toast("Deleted"); loadProducts(); }
      catch (err) { toast(err.message); }
    }
  });

  function openProductDialog(p) {
    editingId = p?.id ?? null;
    const f = $("#productForm");
    $("#productDialogTitle").textContent = p ? "Edit product" : "New product";
    f.elements.name.value = p?.name || "";
    f.elements.emoji.value = p?.emoji || "🍽️";
    f.elements.description.value = p?.description || "";
    f.elements.category.value = p?.category || "";
    f.elements.price.value = p ? (p.price_cents / 100).toFixed(2) : "";
    $("#productMsg").classList.add("hidden");
    $("#productDialog").showModal();
  }
  $("#newProduct").addEventListener("click", () => openProductDialog(null));
  $("#cancelDialog").addEventListener("click", () => $("#productDialog").close());

  $("#productForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const f = e.target;
    const body = {
      name: f.elements.name.value, emoji: f.elements.emoji.value, description: f.elements.description.value,
      category: f.elements.category.value, price_cents: Math.round(parseFloat(f.elements.price.value) * 100),
    };
    try {
      if (editingId) await api(`/api/admin/products/${editingId}`, { method: "PATCH", body });
      else await api("/api/admin/products", { method: "POST", body });
      $("#productDialog").close();
      toast("Product saved");
      loadProducts();
    } catch (err) {
      $("#productMsg").textContent = err.message;
      $("#productMsg").classList.remove("hidden");
    }
  });

  // ---------------------------------------------------------------- tabs
  document.querySelector(".tabs").addEventListener("click", (e) => {
    const tab = e.target.closest("[data-tab]");
    if (!tab) return;
    document.querySelectorAll(".tabs .chip").forEach((c) => c.classList.toggle("active", c === tab));
    $("#ordersTab").classList.toggle("hidden", tab.dataset.tab !== "orders");
    $("#productsTab").classList.toggle("hidden", tab.dataset.tab !== "products");
  });

  if (token) startDashboard(); else showLogin();
})();
