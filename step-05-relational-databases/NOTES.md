Live URL: https://learn-mcp-step-05.learningmcp.workers.dev/mcp

Done when: `learn-mcp-step-05` is deployed to Cloudflare Workers at `https://learn-mcp-step-05.learningmcp.workers.dev/mcp` with its own D1 auth database (`learn-mcp-step-05-auth`) and Neon Postgres branch (`step-05`), runs numbered 1NF→3NF SQL migrations (`db/migrations/`), exposes only the three fixed-SQL read-only tools (`describe_schema`, `answer_business_question`, `compare_designs`) scoped by the verified token's `org_id`, passes `npm run typecheck` and `npm test` (13/13), and works in both Claude and ChatGPT (`claude_mcp_5.png`, `claude_chat_5...png`, `chatgpt_mcp_5.png`, `chatgpt_Chat_5...png`).

# Step 05: Relational Databases and Normal Forms with Neon — Notes

## What was built

- Copied Step 04 into `step-05-relational-databases/` as Worker `learn-mcp-step-05` (`compatibility_date = "2026-12-16"`).
- Kept Better Auth + OAuth 2.1 + CIMD in Cloudflare D1 (`learn-mcp-step-05-auth`), while replacing the KV notes tools (`NOTES` binding removed) with Stockroom's sales analytics backed by **Neon Postgres** via `pg` (`Client` with an attached `"error"` listener on every connection).
- Added a transactional migration runner ([db/migrate.mjs](db/migrate.mjs)) tracking applied files in `ran_migrations`, plus a per-company seed script ([db/seed.mjs](db/seed.mjs)) that copies the demo dataset into any signed-in company (`org_id`).
- Built three fixed-SQL, read-only MCP tools in [index.ts](index.ts) (never accepting raw SQL from the model, every query scoped strictly to `ctx.orgId` from the verified JWT):
  - `describe_schema` — reads normalized tables, column types, `NOT NULL` constraints, primary keys, and composite foreign keys from `information_schema` without sample rows.
  - `answer_business_question` — enum of 10 named analytical queries (`monthly_revenue`, `top_products`, `best_customers`, `products_by_category`, `orders_last_month`, `sales_by_region`, `repeated_customers`, `average_order_value`, `price_history_vs_catalog`, `quarterly_revenue`).
  - `compare_designs` — runs a question side by side against `staging.flat_sales` and the normalized 3NF tables and highlights flat-table anomalies.

## Normalization walkthrough: 1NF → 2NF → 3NF

Starting from Stockroom's flat sales spreadsheet loaded into `staging.flat_sales` ([001_create_staging_flat_sales.sql](db/migrations/001_create_staging_flat_sales.sql)):

- **Anomalies in `staging.flat_sales`:**
  - **Update anomaly:** Changing `Karachi Foods`'s city requires updating every historical row; missing two rows (`2025-06-15`, `2025-09-12`) left `Karachi Foods` listed under both `Karachi` and `Lahore`.
  - **Insert anomaly:** You cannot add a new catalog product or a new customer without inventing a fake sales order row (`order_date`, `quantity`, `unit_price` are required per line).
  - **Delete anomaly:** Deleting the only order row for `Green Cardamom 200g` (`2025-11-14`) erases both the product and the entire `Spices` category from the database.

1. **First Normal Form (1NF) — Atomic values, no repeating groups** ([002_create_customers_1nf.sql](db/migrations/002_create_customers_1nf.sql), [007_load_data_and_constraints.sql](db/migrations/007_load_data_and_constraints.sql)):
   - *Rule:* Every cell holds a single atomic value, and there are no repeating groups.
   - *Broken by:* `staging.flat_sales.product_name` packing multiple items into one cell (e.g., `"Basmati Rice 5kg, Sunflower Oil 2L"` on `2025-08-11` and `"Tea Bags 100ct, Chickpeas 1kg"` on `2026-01-16`), and customer/order line attributes bundled into one flat record.
   - *Fix:* Split customer facts (`name`, `email`, `city`) into `customers` (`PRIMARY KEY (org_id, id)`) and explode comma-separated product cells into individual atomic rows in `order_items`.

2. **Second Normal Form (2NF) — Every non-key column depends on the whole primary key** ([003_create_categories.sql](db/migrations/003_create_categories.sql), [004_create_products.sql](db/migrations/004_create_products.sql), [005_create_orders.sql](db/migrations/005_create_orders.sql), [006_create_order_items.sql](db/migrations/006_create_order_items.sql)):
   - *Rule:* In a table whose logical key identifies an order line (`order_id`, `product_id`), every non-key attribute must depend on the entire key, not part of it.
   - *Broken by:* `customer_name`, `customer_email`, `customer_city` (depend on `customer`, not the line item), `order_date` (depends on the order header), and `product_name`, `category` (depend on the product, not the order).
   - *Fix:* Separate `orders` (`customer_id`, `order_date`, `status`, `total_amount`) from `products` (`name`, `category_id`, `current_price`) and `order_items` (`order_id`, `product_id`, `quantity`, `unit_price`).

3. **Third Normal Form (3NF) — No transitive dependencies between non-key columns**:
   - *Rule:* Non-key columns must depend only on the key, never on another non-key column.
   - *Broken by:* In `products`, `category_description` (or repeating `category` text on every product/order line) depends on the category rather than directly on the product/order; on `staging.flat_sales`, `month` and `year` are also derivable from `order_date`.
   - *Fix:* Move categories into `categories` (`PRIMARY KEY (org_id, id)`), link `products` via composite `FOREIGN KEY (org_id, category_id)`, and derive month/quarter at query time from `orders.order_date`.

4. **Deliberate exception ("a copy on purpose") — `order_items.unit_price`:**
   - Storing `unit_price` on `order_items` intentionally duplicates price data because `products.current_price` tracks today's catalog price, whereas an order line must preserve the **price at the time of sale** (for instance, `Basmati Rice 5kg` rose from `2200` to `2350` across the year). Without `order_items.unit_price`, updating catalog prices would corrupt historical revenue.

5. **Company-scoped composite keys (`org_id` in every key):**
   - Every table uses `(org_id, id)` as its primary key and composite foreign keys such as `FOREIGN KEY (org_id, customer_id) REFERENCES customers (org_id, id)` and `FOREIGN KEY (org_id, product_id) REFERENCES products (org_id, id)`. Postgres itself prevents any row from linking across company boundaries.

## Entity-Relationship Diagram (3NF)

```mermaid
erDiagram
    customers ||--o{ orders : places
    categories ||--o{ products : classifies
    orders ||--|{ order_items : contains
    products ||--o{ order_items : included_in

    customers {
        text org_id PK
        text id PK
        text name
        text email
        text city
    }
    categories {
        text org_id PK
        text id PK
        text name
        text description
    }
    products {
        text org_id PK
        text id PK
        text category_id FK
        text name
        numeric current_price
        boolean active
    }
    orders {
        text org_id PK
        text id PK
        text user_id
        text customer_id FK
        date order_date
        text status
        numeric total_amount
    }
    order_items {
        text org_id PK
        text id PK
        text order_id FK
        text product_id FK
        int quantity
        numeric unit_price
        numeric total_price
    }
```

## How to migrate, seed, test, and deploy

```powershell
cd step-05-relational-databases
npm install
npx wrangler d1 migrations apply learn-mcp-step-05-auth --local
npx wrangler d1 migrations apply learn-mcp-step-05-auth --remote
npm run migrate                 # applies db/migrations/*.sql to Neon DATABASE_URL
npm run seed -- <your-org-id>   # copies demo sales rows into your signed-in company
npm run typecheck
npm test
npx wrangler secret put BETTER_AUTH_SECRET
npx wrangler secret put DATABASE_URL
npm run deploy
```

## Client verification & screenshots

- **Live endpoint:** `https://learn-mcp-step-05.learningmcp.workers.dev/mcp`
- **Claude (`claude_mcp_5.png`, `claude_chat_5...png`):** Connected custom connector `Learningmcp_5` (`Authorization: Sign-in required`) showing the 3 read-only tools (`answer_business_question`, `compare_designs`, `describe_schema`). Verified `describe_schema` (5 normalized tables with composite PK `(org_id, id)` and FKs), `answer_business_question` (`monthly_revenue`: Apr 2025–Mar 2026, peak Dec 2025 at `115,000`; `top_products`: Basmati Rice 5kg `217,300` / 95 units, Sunflower Oil 2L `64,650`, Chickpeas 1kg `38,600`, Tea Bags `31,420`, Green Cardamom `11,400`; `price_history_vs_catalog`), and `compare_designs` for `sales_by_region` (Lahore `201,870` flat vs `171,950` 3NF; Karachi `94,300` flat vs `124,220` 3NF — catching the `Karachi Foods` update anomaly, two 1NF multi-product cells, and deliberate `unit_price` copy on purpose).
- **ChatGPT (`chatgpt_mcp_5.png`, `chatgpt_Chat_5...png`):** Connected custom plugin `learning_mcp_5` (`1.0.0`, account `mahameherrr@gmail.com`). Verified the same `describe_schema` 5-table summary, `answer_business_question` results (`monthly_revenue` peak Dec 2025 at `115,000`, `top_products` matching Claude exactly, `price_history_vs_catalog`), and `compare_designs` explaining why the flat spreadsheet put `Karachi Foods` in both Karachi and Lahore while 3NF keeps one canonical `customers.city`.

## Practice questions

Practice: 1 C, 2 A, 3 D, 4 B, 5 A, 6 C, 7 B, 8 D, 9 A, 10 C

## Reflection

- Learned: I learned how relational databases work and how to connect a Cloudflare Worker to Neon Postgres. I learned about tables, rows, primary keys and foreign keys. I also learned the three normal forms (1NF, 2NF and 3NF) and database normalization concepts. I understood how to use MCP tools to explore the database and answer business questions.

- Hard: Understanding the differences between 1NF, 2NF and 3NF and deciding where each piece of information should be stored was challenging. Table relationships and migrations also required careful attention. 

- Next: I want to learn more about SQL queries, database relationships, migrations and how to build secure database tools. I also want to understand how MCP tools can work with real data and answer questions accordingly.