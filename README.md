# 🍿 QuickSnack

A fast snack delivery web app: browse the menu, fill a cart, check out, and watch the order move from "placed" to "delivered" live. Includes an admin dashboard for managing orders and products.

## Run it

Requires only **Python 3.10+**. There are no packages to install and no Node.js.

```bash
python server.py
```

- Store: http://localhost:8000
- Admin: http://localhost:8000/admin (default password `admin123`)

### Settings (environment variables)

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `8000` | HTTP port |
| `QS_ADMIN_PASSWORD` | `admin123` | Admin login password. **Change it** before exposing the app. |
| `QS_DB` | `quicksnack.db` | SQLite database file (created and seeded with 20 snacks on first run) |

PowerShell example: `$env:QS_ADMIN_PASSWORD="s3cret"; python server.py`

## Features

**Customers**
- Menu with categories, search, "Popular" picks, and sold-out handling
- Cart drawer, saved in the browser, with a free-delivery progress bar
- Checkout with address, phone, rider notes, cash or card on delivery
- Promo codes: `SNACK10` (10% off), `FREEDEL` (free delivery), `WELCOME5` ($5 off over $15)
- Live order tracking with ETA, cancel while still "placed", one-click reorder
- "My orders": orders from this browser, or look them up by phone number

**Admin**
- 24h stats: orders, revenue, active deliveries, average order, top sellers
- Live order table (refreshes every 5s), filter by status, change status
- Product management: add, edit, delete, toggle in-stock and popular

## How delivery is simulated

New orders advance automatically: *preparing* after 20s, *out for delivery* after 60s, *delivered* after 3 min (see `AUTO_TIMELINE` in `server.py`). When an admin changes an order's status by hand, that order leaves the automatic timeline.

## Notes

- Prices and totals are always recalculated on the server; the client's numbers are never trusted.
- Payments are "on delivery" only. No real payment gateway is wired in.
- Admin sessions are in memory, so restarting the server logs admins out.

## Project layout

```
server.py          backend: HTTP server, JSON API, SQLite
static/index.html  storefront shell
static/app.js      storefront: menu, cart, checkout, tracking, orders
static/admin.html  admin dashboard
static/admin.js
static/styles.css  shared styles
```
