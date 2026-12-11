// QuickSnack storefront: menu, cart, checkout, order tracking, order history.
(() => {
  const $ = (sel, root = document) => root.querySelector(sel);
  const app = $("#app");

  const state = {
    products: [],
    config: { delivery_fee_cents: 299, free_delivery_over_cents: 2500, delivery_minutes: 3 },
    cart: JSON.parse(localStorage.getItem("qs_cart") || "{}"), // { productId: qty }
    category: "All",
    search: "",
    promo: null, // { code, label, ... }
    pollTimer: null,
  };

  // ---------------------------------------------------------------- utils
  const money = (c) => "$" + (c / 100).toFixed(2);
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));
  const STATUS_LABEL = { placed: "Order placed", preparing: "Preparing", out_for_delivery: "On the way", delivered: "Delivered", cancelled: "Cancelled" };
  const STATUS_ICON = { placed: "🧾", preparing: "👩‍🍳", out_for_delivery: "🛵", delivered: "🎉" };

  async function api(path, opts = {}) {
    const res = await fetch(path, {
      ...opts,
      headers: { "Content-Type": "application/json", ...(opts.headers || {}) },
      body: opts.body ? JSON.stringify(opts.body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || "Something went wrong");
    return data;
  }

  let toastTimer;
  function toast(msg) {
    const t = $("#toast");
    t.textContent = msg;
    t.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.remove("show"), 1800);
  }

  // ---------------------------------------------------------------- cart
  const saveCart = () => localStorage.setItem("qs_cart", JSON.stringify(state.cart));
  const productById = (id) => state.products.find((p) => p.id === Number(id));

  function cartLines() {
    return Object.entries(state.cart)
      .map(([id, qty]) => ({ product: productById(id), qty }))
      .filter((l) => l.product);
  }
  const cartCount = () => cartLines().reduce((n, l) => n + l.qty, 0);
  const subtotal = () => cartLines().reduce((s, l) => s + l.product.price_cents * l.qty, 0);

  function totals() {
    const sub = subtotal();
    let delivery = sub >= state.config.free_delivery_over_cents || sub === 0 ? 0 : state.config.delivery_fee_cents;
    let discount = 0;
    if (state.promo) {
      delivery = state.promo.delivery_cents;
      discount = state.promo.discount_cents;
    }
    return { sub, delivery, discount, total: sub + delivery - discount };
  }

  function setQty(id, qty) {
    id = String(id);
    qty = Math.max(0, Math.min(20, qty));
    if (qty === 0) delete state.cart[id];
    else state.cart[id] = qty;
    saveCart();
    revalidatePromo();
    refreshCartUI();
  }

  // Promo discounts depend on the subtotal, so re-check whenever the cart changes.
  async function revalidatePromo() {
    if (!state.promo) return;
    try {
      state.promo = await api("/api/promo", { method: "POST", body: { code: state.promo.code, subtotal_cents: subtotal() } });
    } catch (e) {
      toast(`Promo removed: ${e.message}`);
      state.promo = null;
    }
    refreshCartUI();
  }

  function stepperHTML(id, qty) {
    return `<div class="stepper">
      <button data-dec="${id}" aria-label="Remove one">−</button>
      <span>${qty}</span>
      <button data-inc="${id}" aria-label="Add one">+</button>
    </div>`;
  }

  function totalsHTML() {
    const t = totals();
    return `<div class="totals">
      <div><span>Subtotal</span><span>${money(t.sub)}</span></div>
      <div><span>Delivery</span><span>${t.delivery === 0 ? "Free" : money(t.delivery)}</span></div>
      ${t.discount ? `<div class="discount"><span>Discount (${esc(state.promo.code)})</span><span>−${money(t.discount)}</span></div>` : ""}
      <div class="grand"><span>Total</span><span>${money(t.total)}</span></div>
    </div>`;
  }

  function freeDeliveryHint() {
    const sub = subtotal();
    const goal = state.config.free_delivery_over_cents;
    if (sub === 0) return "";
    if (sub >= goal) return `<div class="hint">🎉 You've unlocked <b>free delivery</b>!</div>`;
    return `<div class="hint">Add <b>${money(goal - sub)}</b> more for free delivery
      <div class="progress"><div style="width:${Math.round((sub / goal) * 100)}%"></div></div></div>`;
  }

  function renderCartDrawer() {
    const lines = cartLines();
    const body = $("#cartBody");
    const foot = $("#cartFoot");
    if (!lines.length) {
      body.innerHTML = `<div class="empty"><div style="font-size:3rem">🛒</div><p>Your cart is empty.<br>Go grab some snacks!</p></div>`;
      foot.innerHTML = "";
      return;
    }
    body.innerHTML = freeDeliveryHint() + lines.map(({ product: p, qty }) => `
      <div class="line">
        <div class="emoji">${esc(p.emoji)}</div>
        <div class="info"><strong>${esc(p.name)}</strong><small>${money(p.price_cents)} each</small></div>
        ${stepperHTML(p.id, qty)}
      </div>`).join("");
    foot.innerHTML = totalsHTML() + `<a href="#/checkout" class="btn block" id="toCheckout">Checkout · ${money(totals().total)}</a>`;
  }

  function refreshCartUI() {
    $("#cartCount").textContent = cartCount();
    renderCartDrawer();
    // Update in-page bits without a full re-render (keeps search focus).
    const route = location.hash.slice(1) || "/";
    if (route === "/" || route === "") renderGrid();
    if (route === "/checkout") renderCheckoutSummary();
  }

  function openCart() {
    $("#drawer").classList.add("open");
    $("#overlay").classList.remove("hidden");
  }
  function closeCart() {
    $("#drawer").classList.remove("open");
    $("#overlay").classList.add("hidden");
  }

  // ---------------------------------------------------------------- menu page
  function renderMenu() {
    const cats = ["All", ...new Set(state.products.map((p) => p.category))];
    app.innerHTML = `
      <section class="hero">
        <div>
          <h1>Snack cravings?<br>Delivered in minutes.</h1>
          <p>Chips, sweets, cold drinks and hot bites, brought to your door before your show's next episode starts.</p>
          <div class="hero-pills">
            <span class="pill">⚡ ~${state.config.delivery_minutes} min delivery</span>
            <span class="pill">🚚 Free over ${money(state.config.free_delivery_over_cents)}</span>
            <span class="pill">🏷️ Try code SNACK10</span>
          </div>
        </div>
        <div class="hero-emoji">🛵</div>
      </section>
      <div class="toolbar">
        <input class="search" id="search" type="search" placeholder="Search snacks…" value="${esc(state.search)}" aria-label="Search snacks">
        <div class="chips" id="chips">
          ${cats.map((c) => `<button class="chip ${c === state.category ? "active" : ""}" data-cat="${esc(c)}">${esc(c)}</button>`).join("")}
        </div>
      </div>
      <div id="gridWrap"></div>`;
    $("#search").addEventListener("input", (e) => { state.search = e.target.value; renderGrid(); });
    $("#chips").addEventListener("click", (e) => {
      const btn = e.target.closest("[data-cat]");
      if (!btn) return;
      state.category = btn.dataset.cat;
      document.querySelectorAll(".chip").forEach((c) => c.classList.toggle("active", c === btn));
      renderGrid();
    });
    renderGrid();
  }

  function productCard(p) {
    const qty = state.cart[p.id] || 0;
    const action = !p.in_stock
      ? `<button class="add-btn" disabled>Sold out</button>`
      : qty ? stepperHTML(p.id, qty) : `<button class="add-btn" data-inc="${p.id}">Add</button>`;
    return `<article class="card ${p.in_stock ? "" : "out"}">
      ${p.popular && p.in_stock ? `<span class="tag">🔥 Popular</span>` : ""}
      <div class="emoji">${esc(p.emoji)}</div>
      <h3>${esc(p.name)}</h3>
      <p>${esc(p.description)}</p>
      <div class="card-foot"><span class="price">${money(p.price_cents)}</span>${action}</div>
    </article>`;
  }

  function renderGrid() {
    const wrap = $("#gridWrap");
    if (!wrap) return;
    const q = state.search.trim().toLowerCase();
    const list = state.products.filter((p) =>
      (state.category === "All" || p.category === state.category) &&
      (!q || p.name.toLowerCase().includes(q) || p.description.toLowerCase().includes(q)));
    if (!list.length) {
      wrap.innerHTML = `<div class="empty">No snacks match "${esc(state.search)}" 😢</div>`;
      return;
    }
    if (state.category === "All" && !q) {
      const popular = list.filter((p) => p.popular && p.in_stock);
      const groups = [...new Set(list.map((p) => p.category))];
      wrap.innerHTML =
        (popular.length ? `<h2 class="section-title">🔥 Popular right now</h2><div class="grid">${popular.map(productCard).join("")}</div>` : "") +
        groups.map((g) => `<h2 class="section-title">${esc(g)}</h2><div class="grid">${list.filter((p) => p.category === g).map(productCard).join("")}</div>`).join("");
    } else {
      wrap.innerHTML = `<div class="grid" style="margin-top:8px">${list.map(productCard).join("")}</div>`;
    }
  }

  // ---------------------------------------------------------------- checkout page
  function renderCheckout() {
    if (!cartLines().length) {
      app.innerHTML = `<div class="empty"><div style="font-size:3rem">🛒</div><h2>Your cart is empty</h2><a class="btn" href="#/">Browse snacks</a></div>`;
      return;
    }
    const saved = JSON.parse(localStorage.getItem("qs_customer") || "{}");
    app.innerHTML = `
      <h1>Checkout</h1>
      <div class="two-col">
        <form class="panel" id="checkoutForm" novalidate>
          <h2>📍 Delivery details</h2>
          <div class="row">
            <div class="field"><label for="name">Full name</label><input id="name" name="customer_name" required minlength="2" maxlength="80" autocomplete="name" value="${esc(saved.customer_name)}"></div>
            <div class="field"><label for="phone">Phone</label><input id="phone" name="phone" required type="tel" autocomplete="tel" placeholder="+1 555 123 4567" value="${esc(saved.phone)}"></div>
          </div>
          <div class="field"><label for="address">Address</label><input id="address" name="address" required minlength="5" maxlength="250" autocomplete="street-address" placeholder="Street, building, apartment" value="${esc(saved.address)}"></div>
          <div class="field"><label for="notes">Notes for the rider (optional)</label><textarea id="notes" name="notes" rows="2" maxlength="300" placeholder="Gate code, leave at the door…"></textarea></div>
          <h2>💳 Payment</h2>
          <div class="pay-options">
            <label class="pay-option"><input type="radio" name="payment" value="card" checked> 💳 Card on delivery</label>
            <label class="pay-option"><input type="radio" name="payment" value="cash"> 💵 Cash on delivery</label>
          </div>
          <div id="formError" class="error-box hidden" style="margin-top:16px"></div>
          <button class="btn block" id="placeBtn" style="margin-top:18px" type="submit">Place order</button>
        </form>
        <aside class="panel" id="summary"></aside>
      </div>`;
    renderCheckoutSummary();
    $("#checkoutForm").addEventListener("submit", placeOrder);
  }

  function renderCheckoutSummary() {
    const box = $("#summary");
    if (!box) return;
    if (!cartLines().length) return renderCheckout();
    box.innerHTML = `
      <h2>🧾 Order summary</h2>
      ${cartLines().map(({ product: p, qty }) => `
        <div class="line"><div class="emoji">${esc(p.emoji)}</div>
          <div class="info"><strong>${esc(p.name)}</strong><small>${money(p.price_cents * qty)}</small></div>
          ${stepperHTML(p.id, qty)}</div>`).join("")}
      <div style="margin-top:16px">
        ${state.promo
          ? `<p class="msg ok">✅ ${esc(state.promo.code)}: ${esc(state.promo.label)} <a href="#" id="removePromo">remove</a></p>`
          : `<div class="promo-row"><input id="promoInput" placeholder="Promo code" aria-label="Promo code"><button class="btn ghost" id="applyPromo" type="button">Apply</button></div><p class="msg err hidden" id="promoMsg"></p>`}
        ${freeDeliveryHint()}
        ${totalsHTML()}
      </div>`;
    $("#applyPromo")?.addEventListener("click", applyPromo);
    $("#promoInput")?.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); applyPromo(); } });
    $("#removePromo")?.addEventListener("click", (e) => { e.preventDefault(); state.promo = null; refreshCartUI(); });
    const btn = $("#placeBtn");
    if (btn) btn.textContent = `Place order · ${money(totals().total)}`;
  }

  async function applyPromo() {
    const code = $("#promoInput").value.trim();
    const msg = $("#promoMsg");
    if (!code) return;
    try {
      state.promo = await api("/api/promo", { method: "POST", body: { code, subtotal_cents: subtotal() } });
      toast(`Promo ${state.promo.code} applied`);
      refreshCartUI();
    } catch (e) {
      msg.textContent = e.message;
      msg.classList.remove("hidden");
    }
  }

  async function placeOrder(e) {
    e.preventDefault();
    const form = e.target;
    const errBox = $("#formError");
    errBox.classList.add("hidden");
    if (!form.reportValidity()) return;
    const fd = new FormData(form);
    const body = {
      customer_name: fd.get("customer_name"),
      phone: fd.get("phone"),
      address: fd.get("address"),
      notes: fd.get("notes"),
      payment: fd.get("payment"),
      promo: state.promo?.code || null,
      items: cartLines().map((l) => ({ product_id: l.product.id, qty: l.qty })),
    };
    const btn = $("#placeBtn");
    btn.disabled = true;
    btn.textContent = "Placing order…";
    try {
      const order = await api("/api/orders", { method: "POST", body });
      localStorage.setItem("qs_customer", JSON.stringify({ customer_name: body.customer_name, phone: body.phone, address: body.address }));
      const mine = JSON.parse(localStorage.getItem("qs_orders") || "[]");
      localStorage.setItem("qs_orders", JSON.stringify([order.id, ...mine.filter((id) => id !== order.id)].slice(0, 30)));
      state.cart = {};
      state.promo = null;
      saveCart();
      refreshCartUI();
      location.hash = `#/track/${order.id}`;
    } catch (err) {
      errBox.textContent = err.message;
      errBox.classList.remove("hidden");
      btn.disabled = false;
      renderCheckoutSummary();
      // Stock may have changed; refresh products.
      loadProducts().then(refreshCartUI);
    }
  }

  // ---------------------------------------------------------------- tracking page
  async function renderTrack(id) {
    app.innerHTML = `<div class="empty">Loading order…</div>`;
    const draw = (o) => {
      const idx = o.status === "cancelled" ? -1 : state.config.statuses.indexOf(o.status);
      const minsLeft = o.eta ? Math.max(0, Math.ceil((o.eta * 1000 - Date.now()) / 60000)) : 0;
      app.innerHTML = `
        <div class="track-head">
          <div><small style="color:var(--muted)">Order</small><h1>${esc(o.id)}</h1></div>
          ${o.eta ? `<div class="eta">⏱️ Arriving in ~${minsLeft || "<1"} min</div>` : ""}
        </div>
        ${o.status === "cancelled"
          ? `<div class="status-banner cancelled" style="margin:24px 0">This order was cancelled.</div>`
          : `<div class="steps">${state.config.statuses.map((s, i) => `
              <div class="step ${i < idx || o.status === "delivered" ? "done" : i === idx ? "current" : ""}">
                <div class="dot">${STATUS_ICON[s]}</div>${STATUS_LABEL[s]}</div>`).join("")}</div>
             <div class="status-banner ${o.status === "delivered" ? "delivered" : ""}">${{
               placed: "We've received your order and are sending it to the store.",
               preparing: "Your snacks are being packed right now.",
               out_for_delivery: "Your rider is on the way! 🛵",
               delivered: "Delivered. Enjoy your snacks! 🎉",
             }[o.status]}</div>`}
        <div class="two-col" style="margin-top:24px">
          <div class="panel">
            <h2>Items</h2>
            ${o.items.map((i) => `<div class="line"><div class="emoji">${esc(i.emoji)}</div>
              <div class="info"><strong>${esc(i.name)}</strong><small>${i.qty} × ${money(i.price_cents)}</small></div>
              <b>${money(i.qty * i.price_cents)}</b></div>`).join("")}
            <div class="totals" style="margin-top:14px">
              <div><span>Subtotal</span><span>${money(o.subtotal_cents)}</span></div>
              <div><span>Delivery</span><span>${o.delivery_cents ? money(o.delivery_cents) : "Free"}</span></div>
              ${o.discount_cents ? `<div class="discount"><span>Discount (${esc(o.promo)})</span><span>−${money(o.discount_cents)}</span></div>` : ""}
              <div class="grand"><span>Total</span><span>${money(o.total_cents)}</span></div>
            </div>
          </div>
          <div class="panel">
            <h2>Delivery</h2>
            <dl class="kv">
              <dt>Name</dt><dd>${esc(o.customer_name)}</dd>
              <dt>Phone</dt><dd>${esc(o.phone)}</dd>
              <dt>Address</dt><dd>${esc(o.address)}</dd>
              ${o.notes ? `<dt>Notes</dt><dd>${esc(o.notes)}</dd>` : ""}
              <dt>Payment</dt><dd>${o.payment === "card" ? "💳 Card on delivery" : "💵 Cash on delivery"}</dd>
              <dt>Placed</dt><dd>${new Date(o.created_at * 1000).toLocaleString()}</dd>
            </dl>
            <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:18px">
              ${o.status === "placed" ? `<button class="btn danger" id="cancelBtn">Cancel order</button>` : ""}
              ${o.status === "delivered" || o.status === "cancelled" ? `<button class="btn" id="reorderBtn">🔁 Order again</button>` : ""}
              <a class="btn ghost" href="#/">Back to menu</a>
            </div>
          </div>
        </div>`;
      $("#cancelBtn")?.addEventListener("click", async () => {
        if (!confirm("Cancel this order?")) return;
        try { draw(await api(`/api/orders/${o.id}/cancel`, { method: "POST" })); toast("Order cancelled"); }
        catch (e) { toast(e.message); }
      });
      $("#reorderBtn")?.addEventListener("click", () => {
        let skipped = 0;
        o.items.forEach((i) => {
          const p = productById(i.product_id);
          if (p && p.in_stock) state.cart[p.id] = Math.min(20, (state.cart[p.id] || 0) + i.qty);
          else skipped++;
        });
        saveCart();
        refreshCartUI();
        toast(skipped ? `Added to cart (${skipped} item(s) unavailable)` : "Added to cart");
        openCart();
      });
    };

    const isFinal = (o) => o.status === "delivered" || o.status === "cancelled";
    const tick = async () => {
      try {
        const o = await api(`/api/orders/${encodeURIComponent(id)}`);
        if (location.hash !== `#/track/${id}`) return null;
        draw(o);
        if (isFinal(o)) stopPolling();
        return o;
      } catch (e) {
        stopPolling();
        app.innerHTML = `<div class="empty"><h2>Order not found</h2><p>${esc(e.message)}</p><a class="btn" href="#/orders">Find my orders</a></div>`;
        return null;
      }
    };
    const first = await tick();
    if (first && !isFinal(first) && location.hash === `#/track/${id}`) {
      stopPolling();
      state.pollTimer = setInterval(tick, 4000);
    }
  }

  function stopPolling() {
    clearInterval(state.pollTimer);
    state.pollTimer = null;
  }

  // ---------------------------------------------------------------- orders page
  function orderRowHTML(o) {
    const count = o.items.reduce((n, i) => n + i.qty, 0);
    return `<a class="order-row" href="#/track/${esc(o.id)}">
      <div style="font-size:1.8rem">${esc(o.items[0]?.emoji || "🧾")}</div>
      <div class="meta"><strong>${esc(o.id)}</strong> · ${money(o.total_cents)}<br>
        <small>${count} item${count === 1 ? "" : "s"} · ${new Date(o.created_at * 1000).toLocaleString()}</small></div>
      <span class="status ${o.status}">${STATUS_LABEL[o.status]}</span></a>`;
  }

  async function renderOrders() {
    const saved = JSON.parse(localStorage.getItem("qs_customer") || "{}");
    app.innerHTML = `
      <h1>My orders</h1>
      <form class="panel" id="lookup" style="margin-bottom:20px">
        <div class="promo-row" style="margin:0">
          <input name="phone" type="tel" placeholder="Phone number you ordered with" value="${esc(saved.phone)}" aria-label="Phone number" style="text-transform:none">
          <button class="btn" type="submit">Find orders</button>
        </div>
        <p class="msg err hidden" id="lookupMsg" style="margin-top:10px"></p>
      </form>
      <div id="ordersList"><div class="empty">Loading…</div></div>`;

    const list = $("#ordersList");
    const show = (orders) => {
      list.innerHTML = orders.length ? orders.map(orderRowHTML).join("")
        : `<div class="empty"><div style="font-size:3rem">🧾</div><p>No orders yet.</p><a class="btn" href="#/">Order some snacks</a></div>`;
    };

    $("#lookup").addEventListener("submit", async (e) => {
      e.preventDefault();
      const msg = $("#lookupMsg");
      msg.classList.add("hidden");
      try {
        show(await api(`/api/orders?phone=${encodeURIComponent(new FormData(e.target).get("phone"))}`));
      } catch (err) {
        msg.textContent = err.message;
        msg.classList.remove("hidden");
      }
    });

    // Default: orders placed from this browser.
    const ids = JSON.parse(localStorage.getItem("qs_orders") || "[]");
    const results = await Promise.all(ids.map((id) => api(`/api/orders/${id}`).catch(() => null)));
    if (location.hash === "#/orders") show(results.filter(Boolean));
  }

  // ---------------------------------------------------------------- router
  function route() {
    stopPolling();
    closeCart();
    const hash = location.hash.slice(1) || "/";
    document.querySelectorAll(".nav a").forEach((a) =>
      a.classList.toggle("active", (a.dataset.route === "menu" && hash === "/") || (a.dataset.route === "orders" && hash.startsWith("/orders"))));
    const track = hash.match(/^\/track\/([A-Za-z0-9-]+)$/);
    if (hash === "/checkout") renderCheckout();
    else if (hash === "/orders") renderOrders();
    else if (track) renderTrack(track[1]);
    else renderMenu();
    window.scrollTo(0, 0);
  }

  async function loadProducts() {
    state.products = await api("/api/products");
    // Drop cart entries for products that disappeared.
    for (const id of Object.keys(state.cart)) if (!productById(id)) delete state.cart[id];
    saveCart();
  }

  // ---------------------------------------------------------------- wiring
  document.addEventListener("click", (e) => {
    const inc = e.target.closest("[data-inc]");
    const dec = e.target.closest("[data-dec]");
    if (inc) {
      const id = inc.dataset.inc;
      const before = state.cart[id] || 0;
      if (before >= 20) return toast("Max 20 of each item");
      setQty(id, before + 1);
      if (!before) toast(`${productById(id)?.name} added`);
    } else if (dec) {
      setQty(dec.dataset.dec, (state.cart[dec.dataset.dec] || 0) - 1);
    }
  });
  $("#cartBtn").addEventListener("click", openCart);
  $("#closeCart").addEventListener("click", closeCart);
  $("#overlay").addEventListener("click", closeCart);
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeCart(); });
  window.addEventListener("hashchange", route);

  (async () => {
    try {
      [state.config] = await Promise.all([api("/api/config"), loadProducts()]);
    } catch (e) {
      app.innerHTML = `<div class="empty"><h2>Can't reach QuickSnack</h2><p>${esc(e.message)}</p></div>`;
      return;
    }
    refreshCartUI();
    route();
  })();
})();
