"""QuickSnack - fast snack delivery web app.

Zero-dependency backend: Python standard library only (http.server + sqlite3).
Run:  python server.py   then open http://localhost:8000
Admin dashboard: http://localhost:8000/admin  (password from QS_ADMIN_PASSWORD, default "admin123")
"""

import json
import mimetypes
import os
import re
import secrets
import sqlite3
import threading
import time
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

BASE_DIR = Path(__file__).resolve().parent
STATIC_DIR = BASE_DIR / "static"
DB_PATH = Path(os.environ.get("QS_DB", BASE_DIR / "quicksnack.db"))
PORT = int(os.environ.get("PORT", "8000"))
ADMIN_PASSWORD = os.environ.get("QS_ADMIN_PASSWORD", "admin123")

DELIVERY_FEE = 299            # cents
FREE_DELIVERY_OVER = 2500     # cents
MAX_QTY_PER_ITEM = 20
PROMOS = {
    "SNACK10": {"type": "percent", "value": 10, "label": "10% off your snacks"},
    "FREEDEL": {"type": "free_delivery", "value": 0, "label": "Free delivery"},
    "WELCOME5": {"type": "fixed", "value": 500, "label": "$5 off orders over $15", "min": 1500},
}

# Status flow; with auto mode on, orders advance on their own after these many seconds.
STATUSES = ["placed", "preparing", "out_for_delivery", "delivered"]
AUTO_TIMELINE = {"preparing": 20, "out_for_delivery": 60, "delivered": 180}
ALL_STATUSES = STATUSES + ["cancelled"]

SEED_PRODUCTS = [
    # name, description, price_cents, category, emoji, popular
    ("Classic Salted Chips", "Crispy kettle-cooked potato chips with sea salt.", 249, "Chips", "🥔", 1),
    ("Spicy Nacho Tortillas", "Bold cheese and chili tortilla chips.", 299, "Chips", "🌶️", 1),
    ("Sour Cream & Onion", "Tangy, creamy and impossible to stop eating.", 249, "Chips", "🧅", 0),
    ("Butter Popcorn", "Movie-night style popcorn, freshly popped.", 199, "Chips", "🍿", 0),
    ("Milk Chocolate Bar", "Smooth milk chocolate, 100g.", 189, "Sweets", "🍫", 1),
    ("Gummy Bears", "Fruity gummy bears, 200g bag.", 229, "Sweets", "🐻", 0),
    ("Glazed Donut", "Soft ring donut with a sweet glaze.", 179, "Sweets", "🍩", 1),
    ("Chocolate Chip Cookies", "Pack of 4 chewy cookies.", 349, "Sweets", "🍪", 0),
    ("Cola Can", "Ice-cold classic cola, 330ml.", 149, "Drinks", "🥤", 1),
    ("Orange Juice", "Fresh-squeezed orange juice, 500ml.", 329, "Drinks", "🧃", 0),
    ("Iced Coffee", "Cold brew with a splash of milk.", 399, "Drinks", "🧋", 1),
    ("Sparkling Water", "Lightly carbonated mineral water, 500ml.", 129, "Drinks", "💧", 0),
    ("Mixed Nuts", "Roasted almonds, cashews and peanuts, 150g.", 449, "Healthy", "🥜", 0),
    ("Fruit Cup", "Seasonal cut fruit, ready to eat.", 399, "Healthy", "🍓", 1),
    ("Granola Bar", "Oats, honey and almonds.", 159, "Healthy", "🌾", 0),
    ("Veggie Sticks & Hummus", "Carrot, cucumber and creamy hummus.", 429, "Healthy", "🥕", 0),
    ("Cheese Pizza Slice", "Hot slice with melted mozzarella.", 349, "Hot Bites", "🍕", 1),
    ("Mini Hot Dog", "Grilled sausage in a soft bun.", 299, "Hot Bites", "🌭", 0),
    ("Loaded Fries", "Fries with cheese sauce and bacon bits.", 499, "Hot Bites", "🍟", 1),
    ("Chicken Nuggets (6)", "Golden nuggets with dip of your choice.", 549, "Hot Bites", "🍗", 0),
]

db_lock = threading.Lock()
admin_tokens: dict[str, float] = {}
TOKEN_TTL = 12 * 3600


# ---------------------------------------------------------------- database

def get_db() -> sqlite3.Connection:
    conn = sqlite3.connect(DB_PATH, check_same_thread=False)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON")
    return conn


DB = None


def init_db() -> None:
    global DB
    DB = get_db()
    with db_lock:
        DB.executescript(
            """
            CREATE TABLE IF NOT EXISTS products (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL,
                description TEXT NOT NULL DEFAULT '',
                price_cents INTEGER NOT NULL,
                category TEXT NOT NULL,
                emoji TEXT NOT NULL DEFAULT '🍽️',
                in_stock INTEGER NOT NULL DEFAULT 1,
                popular INTEGER NOT NULL DEFAULT 0
            );
            CREATE TABLE IF NOT EXISTS orders (
                id TEXT PRIMARY KEY,
                customer_name TEXT NOT NULL,
                phone TEXT NOT NULL,
                address TEXT NOT NULL,
                notes TEXT NOT NULL DEFAULT '',
                payment TEXT NOT NULL,
                subtotal_cents INTEGER NOT NULL,
                delivery_cents INTEGER NOT NULL,
                discount_cents INTEGER NOT NULL,
                total_cents INTEGER NOT NULL,
                promo TEXT,
                status TEXT NOT NULL,
                auto INTEGER NOT NULL DEFAULT 1,
                created_at REAL NOT NULL,
                updated_at REAL NOT NULL
            );
            CREATE TABLE IF NOT EXISTS order_items (
                order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
                product_id INTEGER NOT NULL,
                name TEXT NOT NULL,
                emoji TEXT NOT NULL,
                price_cents INTEGER NOT NULL,
                qty INTEGER NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_orders_phone ON orders(phone);
            """
        )
        if DB.execute("SELECT COUNT(*) FROM products").fetchone()[0] == 0:
            DB.executemany(
                "INSERT INTO products (name, description, price_cents, category, emoji, popular) VALUES (?,?,?,?,?,?)",
                SEED_PRODUCTS,
            )
        DB.commit()


def product_dict(row) -> dict:
    return {
        "id": row["id"],
        "name": row["name"],
        "description": row["description"],
        "price_cents": row["price_cents"],
        "category": row["category"],
        "emoji": row["emoji"],
        "in_stock": bool(row["in_stock"]),
        "popular": bool(row["popular"]),
    }


def auto_status(order_row) -> str:
    """Status an auto-mode order should have right now, based on elapsed time."""
    status = order_row["status"]
    if not order_row["auto"] or status in ("cancelled", "delivered"):
        return status
    elapsed = time.time() - order_row["created_at"]
    target = "placed"
    for s in STATUSES[1:]:
        if elapsed >= AUTO_TIMELINE[s]:
            target = s
    # Never move backwards.
    return target if STATUSES.index(target) > STATUSES.index(status) else status


def order_dict(row, items) -> dict:
    status = row["status"]
    eta = None
    if status not in ("delivered", "cancelled"):
        eta = row["created_at"] + AUTO_TIMELINE["delivered"]
    return {
        "id": row["id"],
        "customer_name": row["customer_name"],
        "phone": row["phone"],
        "address": row["address"],
        "notes": row["notes"],
        "payment": row["payment"],
        "subtotal_cents": row["subtotal_cents"],
        "delivery_cents": row["delivery_cents"],
        "discount_cents": row["discount_cents"],
        "total_cents": row["total_cents"],
        "promo": row["promo"],
        "status": status,
        "auto": bool(row["auto"]),
        "created_at": row["created_at"],
        "updated_at": row["updated_at"],
        "eta": eta,
        "items": [
            {"product_id": i["product_id"], "name": i["name"], "emoji": i["emoji"],
             "price_cents": i["price_cents"], "qty": i["qty"]}
            for i in items
        ],
    }


def load_order(order_id: str):
    """Fetch an order, applying any automatic status progression first."""
    row = DB.execute("SELECT * FROM orders WHERE id = ?", (order_id,)).fetchone()
    if not row:
        return None
    new_status = auto_status(row)
    if new_status != row["status"]:
        DB.execute("UPDATE orders SET status = ?, updated_at = ? WHERE id = ?",
                   (new_status, time.time(), order_id))
        DB.commit()
        row = DB.execute("SELECT * FROM orders WHERE id = ?", (order_id,)).fetchone()
    items = DB.execute("SELECT * FROM order_items WHERE order_id = ?", (order_id,)).fetchall()
    return order_dict(row, items)


def compute_totals(subtotal: int, promo_code: str | None):
    """Returns (delivery, discount, promo_or_None, error_or_None)."""
    delivery = 0 if subtotal >= FREE_DELIVERY_OVER else DELIVERY_FEE
    discount = 0
    promo = None
    if promo_code:
        code = promo_code.strip().upper()
        p = PROMOS.get(code)
        if not p:
            return delivery, 0, None, "Unknown promo code"
        if subtotal < p.get("min", 0):
            return delivery, 0, None, f"{code} needs a subtotal of at least ${p['min'] / 100:.2f}"
        promo = code
        if p["type"] == "percent":
            discount = round(subtotal * p["value"] / 100)
        elif p["type"] == "fixed":
            discount = min(p["value"], subtotal)
        elif p["type"] == "free_delivery":
            delivery = 0
    return delivery, discount, promo, None


# ---------------------------------------------------------------- validation

class ApiError(Exception):
    def __init__(self, status: int, message: str):
        super().__init__(message)
        self.status = status
        self.message = message


def clean_str(value, field: str, min_len=1, max_len=200) -> str:
    if not isinstance(value, str):
        raise ApiError(400, f"{field} is required")
    value = value.strip()
    if len(value) < min_len:
        raise ApiError(400, f"{field} is required" if min_len == 1 else f"{field} is too short")
    if len(value) > max_len:
        raise ApiError(400, f"{field} is too long")
    return value


PHONE_RE = re.compile(r"^\+?[0-9 ()\-]{7,20}$")


def normalize_phone(phone: str) -> str:
    """Digits only, so '+1 (555) 123-4567' and '15551234567' match the same orders."""
    return re.sub(r"[^0-9]", "", phone)


# ---------------------------------------------------------------- HTTP

class Handler(BaseHTTPRequestHandler):
    server_version = "QuickSnack/1.0"

    def log_message(self, fmt, *args):
        print(f"[{self.log_date_time_string()}] {self.address_string()} {fmt % args}")

    # --- helpers
    def send_json(self, data, status=200):
        body = json.dumps(data).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def read_json(self) -> dict:
        length = int(self.headers.get("Content-Length") or 0)
        if length > 100_000:
            raise ApiError(413, "Request too large")
        raw = self.rfile.read(length) if length else b"{}"
        try:
            data = json.loads(raw or b"{}")
        except json.JSONDecodeError:
            raise ApiError(400, "Invalid JSON")
        if not isinstance(data, dict):
            raise ApiError(400, "Expected a JSON object")
        return data

    def require_admin(self):
        auth = self.headers.get("Authorization", "")
        token = auth[7:] if auth.startswith("Bearer ") else ""
        expires = admin_tokens.get(token)
        if not token or not expires or expires < time.time():
            admin_tokens.pop(token, None)
            raise ApiError(401, "Admin login required")

    def serve_static(self, path: str):
        if path in ("/", ""):
            path = "/index.html"
        elif path in ("/admin", "/admin/"):
            path = "/admin.html"
        target = (STATIC_DIR / path.lstrip("/")).resolve()
        if STATIC_DIR.resolve() not in target.parents or not target.is_file():
            # SPA fallback for client-side routes like /track/ABC
            target = STATIC_DIR / "index.html"
        ctype = mimetypes.guess_type(str(target))[0] or "application/octet-stream"
        if ctype.startswith("text/") or ctype in ("application/javascript",):
            ctype += "; charset=utf-8"
        body = target.read_bytes()
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    # --- dispatch
    def do_GET(self):
        self.dispatch("GET")

    def do_POST(self):
        self.dispatch("POST")

    def do_PATCH(self):
        self.dispatch("PATCH")

    def do_DELETE(self):
        self.dispatch("DELETE")

    def dispatch(self, method: str):
        url = urlparse(self.path)
        path = url.path
        query = parse_qs(url.query)
        try:
            if not path.startswith("/api/"):
                if method != "GET":
                    raise ApiError(405, "Method not allowed")
                return self.serve_static(path)
            for m, pattern, fn in ROUTES:
                if m != method:
                    continue
                match = re.fullmatch(pattern, path)
                if match:
                    with db_lock:
                        result = fn(self, query, *match.groups())
                    status, data = result if isinstance(result, tuple) else (200, result)
                    return self.send_json(data, status)
            raise ApiError(404, "Not found")
        except ApiError as e:
            self.send_json({"error": e.message}, e.status)
        except Exception as e:  # pragma: no cover - last-resort guard
            print("Server error:", repr(e))
            self.send_json({"error": "Internal server error"}, 500)


# ---------------------------------------------------------------- public API

def api_config(h, q):
    return {
        "delivery_fee_cents": DELIVERY_FEE,
        "free_delivery_over_cents": FREE_DELIVERY_OVER,
        "delivery_minutes": round(AUTO_TIMELINE["delivered"] / 60),
        "statuses": STATUSES,
    }


def api_products(h, q):
    rows = DB.execute("SELECT * FROM products ORDER BY category, name").fetchall()
    return [product_dict(r) for r in rows]


def api_promo(h, q):
    data = h.read_json()
    subtotal = data.get("subtotal_cents")
    if not isinstance(subtotal, int) or subtotal < 0:
        raise ApiError(400, "subtotal_cents required")
    delivery, discount, promo, err = compute_totals(subtotal, data.get("code", ""))
    if err:
        raise ApiError(400, err)
    return {"code": promo, "label": PROMOS[promo]["label"], "delivery_cents": delivery,
            "discount_cents": discount}


def api_create_order(h, q):
    data = h.read_json()
    name = clean_str(data.get("customer_name"), "Name", 2, 80)
    phone = clean_str(data.get("phone"), "Phone", 7, 20)
    if not PHONE_RE.match(phone):
        raise ApiError(400, "Phone number looks invalid")
    phone = normalize_phone(phone)
    address = clean_str(data.get("address"), "Address", 5, 250)
    notes = data.get("notes") or ""
    if not isinstance(notes, str) or len(notes) > 300:
        raise ApiError(400, "Notes are too long")
    payment = data.get("payment")
    if payment not in ("cash", "card"):
        raise ApiError(400, "Choose a payment method")

    items = data.get("items")
    if not isinstance(items, list) or not items:
        raise ApiError(400, "Your cart is empty")
    if len(items) > 50:
        raise ApiError(400, "Too many items")
    merged: dict[int, int] = {}
    for it in items:
        if not isinstance(it, dict):
            raise ApiError(400, "Invalid item")
        pid, qty = it.get("product_id"), it.get("qty")
        if not isinstance(pid, int) or not isinstance(qty, int) or qty < 1:
            raise ApiError(400, "Invalid item")
        merged[pid] = merged.get(pid, 0) + qty
        if merged[pid] > MAX_QTY_PER_ITEM:
            raise ApiError(400, f"Max {MAX_QTY_PER_ITEM} of each item per order")

    lines = []
    subtotal = 0
    for pid, qty in merged.items():
        row = DB.execute("SELECT * FROM products WHERE id = ?", (pid,)).fetchone()
        if not row:
            raise ApiError(400, "An item in your cart no longer exists")
        if not row["in_stock"]:
            raise ApiError(409, f"{row['name']} is out of stock")
        lines.append((pid, row["name"], row["emoji"], row["price_cents"], qty))
        subtotal += row["price_cents"] * qty

    delivery, discount, promo, err = compute_totals(subtotal, data.get("promo") or None)
    if err:
        raise ApiError(400, err)
    total = subtotal + delivery - discount

    order_id = "QS-" + secrets.token_hex(3).upper()
    now = time.time()
    DB.execute(
        """INSERT INTO orders (id, customer_name, phone, address, notes, payment, subtotal_cents,
           delivery_cents, discount_cents, total_cents, promo, status, auto, created_at, updated_at)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,1,?,?)""",
        (order_id, name, phone, address, notes.strip(), payment, subtotal, delivery, discount,
         total, promo, "placed", now, now),
    )
    DB.executemany(
        "INSERT INTO order_items (order_id, product_id, name, emoji, price_cents, qty) VALUES (?,?,?,?,?,?)",
        [(order_id, *line) for line in lines],
    )
    DB.commit()
    return 201, load_order(order_id)


def api_get_order(h, q, order_id):
    order = load_order(order_id.upper())
    if not order:
        raise ApiError(404, "Order not found")
    return order


def api_cancel_order(h, q, order_id):
    order = load_order(order_id.upper())
    if not order:
        raise ApiError(404, "Order not found")
    if order["status"] != "placed":
        raise ApiError(409, "This order is already being prepared and can't be cancelled")
    DB.execute("UPDATE orders SET status='cancelled', auto=0, updated_at=? WHERE id=?",
               (time.time(), order["id"]))
    DB.commit()
    return load_order(order["id"])


def api_orders_by_phone(h, q):
    phone = normalize_phone((q.get("phone") or [""])[0])
    if len(phone) < 7:
        raise ApiError(400, "Enter the phone number you ordered with")
    ids = [r["id"] for r in DB.execute(
        "SELECT id FROM orders WHERE phone = ? ORDER BY created_at DESC LIMIT 20", (phone,))]
    return [load_order(i) for i in ids]


# ---------------------------------------------------------------- admin API

def api_admin_login(h, q):
    data = h.read_json()
    if not secrets.compare_digest(str(data.get("password", "")), ADMIN_PASSWORD):
        time.sleep(0.5)
        raise ApiError(401, "Wrong password")
    token = secrets.token_urlsafe(32)
    admin_tokens[token] = time.time() + TOKEN_TTL
    return {"token": token}


def api_admin_orders(h, q):
    h.require_admin()
    status = (q.get("status") or [""])[0]
    ids = [r["id"] for r in DB.execute("SELECT id FROM orders ORDER BY created_at DESC LIMIT 200")]
    orders = [load_order(i) for i in ids]
    if status:
        orders = [o for o in orders if o["status"] == status]
    return orders


def api_admin_stats(h, q):
    h.require_admin()
    since = time.time() - 24 * 3600
    ids = [r["id"] for r in DB.execute("SELECT id FROM orders WHERE created_at >= ?", (since,))]
    orders = [load_order(i) for i in ids]
    live = [o for o in orders if o["status"] != "cancelled"]
    top = DB.execute(
        """SELECT oi.name, oi.emoji, SUM(oi.qty) AS qty FROM order_items oi
           JOIN orders o ON o.id = oi.order_id
           WHERE o.status != 'cancelled' AND o.created_at >= ?
           GROUP BY oi.product_id ORDER BY qty DESC LIMIT 5""", (since,)).fetchall()
    return {
        "orders_24h": len(live),
        "revenue_24h_cents": sum(o["total_cents"] for o in live),
        "active": sum(1 for o in live if o["status"] != "delivered"),
        "avg_order_cents": round(sum(o["total_cents"] for o in live) / len(live)) if live else 0,
        "top_items": [{"name": t["name"], "emoji": t["emoji"], "qty": t["qty"]} for t in top],
    }


def api_admin_update_order(h, q, order_id):
    h.require_admin()
    data = h.read_json()
    status = data.get("status")
    if status not in ALL_STATUSES:
        raise ApiError(400, "Invalid status")
    if not DB.execute("SELECT 1 FROM orders WHERE id = ?", (order_id,)).fetchone():
        raise ApiError(404, "Order not found")
    # A manual change takes the order off the automatic timeline.
    DB.execute("UPDATE orders SET status=?, auto=0, updated_at=? WHERE id=?",
               (status, time.time(), order_id))
    DB.commit()
    return load_order(order_id)


def validate_product(data: dict, partial=False) -> dict:
    out = {}
    if not partial or "name" in data:
        out["name"] = clean_str(data.get("name"), "Name", 2, 80)
    if not partial or "description" in data:
        out["description"] = clean_str(data.get("description") or "-", "Description", 1, 300)
    if not partial or "price_cents" in data:
        p = data.get("price_cents")
        if not isinstance(p, int) or p < 1 or p > 100_000:
            raise ApiError(400, "Price must be between $0.01 and $1000")
        out["price_cents"] = p
    if not partial or "category" in data:
        out["category"] = clean_str(data.get("category"), "Category", 2, 40)
    if not partial or "emoji" in data:
        out["emoji"] = clean_str(data.get("emoji") or "🍽️", "Emoji", 1, 8)
    for flag in ("in_stock", "popular"):
        if flag in data:
            out[flag] = 1 if data[flag] else 0
    return out


def api_admin_create_product(h, q):
    h.require_admin()
    fields = validate_product(h.read_json())
    cols = ", ".join(fields)
    cur = DB.execute(f"INSERT INTO products ({cols}) VALUES ({', '.join('?' * len(fields))})",
                     tuple(fields.values()))
    DB.commit()
    return 201, product_dict(DB.execute("SELECT * FROM products WHERE id=?", (cur.lastrowid,)).fetchone())


def api_admin_update_product(h, q, pid):
    h.require_admin()
    fields = validate_product(h.read_json(), partial=True)
    if not fields:
        raise ApiError(400, "Nothing to update")
    if not DB.execute("SELECT 1 FROM products WHERE id=?", (int(pid),)).fetchone():
        raise ApiError(404, "Product not found")
    sets = ", ".join(f"{k}=?" for k in fields)
    DB.execute(f"UPDATE products SET {sets} WHERE id=?", (*fields.values(), int(pid)))
    DB.commit()
    return product_dict(DB.execute("SELECT * FROM products WHERE id=?", (int(pid),)).fetchone())


def api_admin_delete_product(h, q, pid):
    h.require_admin()
    cur = DB.execute("DELETE FROM products WHERE id=?", (int(pid),))
    DB.commit()
    if cur.rowcount == 0:
        raise ApiError(404, "Product not found")
    return {"ok": True}


ROUTES = [
    ("GET", r"/api/config", api_config),
    ("GET", r"/api/products", api_products),
    ("POST", r"/api/promo", api_promo),
    ("POST", r"/api/orders", api_create_order),
    ("GET", r"/api/orders", api_orders_by_phone),
    ("GET", r"/api/orders/([A-Za-z0-9\-]+)", api_get_order),
    ("POST", r"/api/orders/([A-Za-z0-9\-]+)/cancel", api_cancel_order),
    ("POST", r"/api/admin/login", api_admin_login),
    ("GET", r"/api/admin/orders", api_admin_orders),
    ("GET", r"/api/admin/stats", api_admin_stats),
    ("PATCH", r"/api/admin/orders/([A-Za-z0-9\-]+)", api_admin_update_order),
    ("POST", r"/api/admin/products", api_admin_create_product),
    ("PATCH", r"/api/admin/products/(\d+)", api_admin_update_product),
    ("DELETE", r"/api/admin/products/(\d+)", api_admin_delete_product),
]


def main():
    init_db()
    server = ThreadingHTTPServer(("0.0.0.0", PORT), Handler)
    print(f"QuickSnack running at http://localhost:{PORT}  (admin: http://localhost:{PORT}/admin)")
    if ADMIN_PASSWORD == "admin123":
        print("Warning: using default admin password. Set QS_ADMIN_PASSWORD to change it.")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nShutting down.")
        server.server_close()


if __name__ == "__main__":
    main()
