-- PGShape Week-1 Gate-1 Deterministic 5.5M-Row SaaS Benchmark Seed
-- Usage:
--   psql -U postgres -d pgshape_bench -v ON_ERROR_STOP=1 -f bench/seed.sql
--   psql -U postgres -d pgshape_bench -v ON_ERROR_STOP=1 -v scale=0.1 -f bench/seed.sql

\if :{?scale}
\else
  \set scale 1.0
\endif

SET synchronous_commit = off;
SET maintenance_work_mem = '256MB';
SET work_mem = '64MB';

SELECT setseed(0.42);

-- 1. organizations (500 rows at scale=1.0)
INSERT INTO organizations (id, slug, name, plan, country_code, is_active, created_at)
SELECT
    g AS id,
    CASE WHEN g = 1 THEN 'org-secret-whale' ELSE 'org-' || g::text END AS slug,
    CASE WHEN g = 1 THEN 'Acme Whale Corp' ELSE 'Tenant Organization ' || g::text END AS name,
    (ARRAY['free', 'pro', 'team', 'enterprise'])[
        CASE
            WHEN g = 1 THEN 4
            WHEN g % 20 = 0 THEN 4
            WHEN g % 5 = 0 THEN 3
            WHEN g % 2 = 0 THEN 2
            ELSE 1
        END
    ]::plan_tier AS plan,
    (ARRAY['US', 'GB', 'DE', 'BD', 'SG', 'CA', 'AU', 'FR'])[(1 + (g % 8))::integer]::varchar(8) AS country_code,
    (g % 25 <> 0) AS is_active,
    TIMESTAMPTZ '2025-01-01 00:00:00Z' + ((g % 365) * INTERVAL '1 day') AS created_at
FROM generate_series(1, GREATEST(50, floor(500 * :scale)::bigint)) AS g;

-- 2. users (200,000 rows at scale=1.0; 35% belong to whale org #1)
WITH params AS (
    SELECT
        (SELECT count(*) FROM organizations) AS org_cnt,
        GREATEST(1000, floor(200000 * :scale)::bigint) AS user_cnt
)
INSERT INTO users (id, org_id, external_id, email, role, is_verified, user_pin, last_login_at, created_at)
SELECT
    g AS id,
    CASE
        WHEN g = 1 THEN 1
        WHEN random() < 0.35 THEN 1
        ELSE 2 + floor(random() * GREATEST(1, p.org_cnt - 1))::bigint
    END AS org_id,
    CASE
        WHEN g = 1 THEN '550e8400-e29b-41d4-a716-446655440000'::uuid
        ELSE md5('user-ext-' || g::text)::uuid
    END AS external_id,
    CASE
        WHEN g = 1 THEN 'alice.secret@acmecorp.invalid'
        ELSE 'user' || g::text || '@tenant' || (1 + (g % 500))::text || '.example'
    END AS email,
    (ARRAY['owner', 'admin', 'member', 'viewer'])[
        CASE
            WHEN g % 50 = 0 THEN 1
            WHEN g % 10 = 0 THEN 2
            WHEN g % 4 = 0 THEN 4
            ELSE 3
        END
    ]::user_role AS role,
    (g % 20 <> 0) AS is_verified,
    1000 + (g % 10)::integer AS user_pin,
    CASE
        WHEN g % 15 = 0 THEN NULL
        ELSE TIMESTAMPTZ '2026-06-01 00:00:00Z' + ((g % 4600) * INTERVAL '1 hour')
    END AS last_login_at,
    TIMESTAMPTZ '2025-06-01 00:00:00Z' + ((g % 13000) * INTERVAL '1 hour') AS created_at
FROM params p,
     LATERAL generate_series(1, p.user_cnt) AS g;

-- 3. orders (1,500,000 rows at scale=1.0; 35% whale org #1; 95% delivered / 0.5% pending)
WITH params AS (
    SELECT
        (SELECT count(*) FROM organizations) AS org_cnt,
        (SELECT count(*) FROM users) AS user_cnt,
        GREATEST(5000, floor(1500000 * :scale)::bigint) AS order_cnt
)
INSERT INTO orders (id, org_id, user_id, order_number, status, total_cents, currency, metadata, created_at, updated_at)
SELECT
    g AS id,
    CASE
        WHEN g = 1 THEN 1
        WHEN random() < 0.35 THEN 1
        ELSE 2 + floor(random() * GREATEST(1, p.org_cnt - 1))::bigint
    END AS org_id,
    1 + ((g - 1) % p.user_cnt) AS user_id,
    CASE
        WHEN g = 1 THEN 'ORD-SECRET-0001'
        ELSE 'ORD-' || lpad(g::text, 10, '0')
    END::varchar(32) AS order_number,
    CASE
        WHEN g % 200 = 0 THEN 'pending'::order_status
        WHEN g % 100 = 1 THEN 'paid'::order_status
        WHEN g % 100 = 2 THEN 'shipped'::order_status
        WHEN g % 100 = 3 THEN 'cancelled'::order_status
        WHEN g % 100 = 4 THEN 'refunded'::order_status
        ELSE 'delivered'::order_status
    END AS status,
    CASE
        WHEN g % 1000 = 0 THEN 99600 + (g % 500)::integer
        ELSE 500 + (g % 50000)::integer
    END AS total_cents,
    (ARRAY['USD', 'EUR', 'GBP', 'BDT', 'SGD'])[(1 + (g % 5))::integer]::varchar(8) AS currency,
    CASE
        WHEN g = 1 THEN '{"secret_key": "do_not_leak_999", "vip": true}'::jsonb
        WHEN g % 50 = 0 THEN '{"vip": true, "channel": "enterprise"}'::jsonb
        ELSE '{"channel": "web"}'::jsonb
    END AS metadata,
    TIMESTAMPTZ '2026-01-01 00:00:00Z' + ((g % 8200) * INTERVAL '1 hour') AS created_at,
    TIMESTAMPTZ '2026-01-01 00:00:00Z' + (((g % 8200) + 2) * INTERVAL '1 hour') AS updated_at
FROM params p,
     LATERAL generate_series(1, p.order_cnt) AS g;

-- 4. order_items (1,800,000 rows at scale=1.0; 35% whale org #1)
WITH params AS (
    SELECT
        (SELECT count(*) FROM organizations) AS org_cnt,
        (SELECT count(*) FROM orders) AS order_cnt,
        GREATEST(6000, floor(1800000 * :scale)::bigint) AS item_cnt
)
INSERT INTO order_items (id, order_id, org_id, sku, quantity, unit_price_cents, created_at)
SELECT
    g AS id,
    1 + ((g - 1) % p.order_cnt) AS order_id,
    CASE
        WHEN g = 1 THEN 1
        WHEN random() < 0.35 THEN 1
        ELSE 2 + floor(random() * GREATEST(1, p.org_cnt - 1))::bigint
    END AS org_id,
    CASE
        WHEN g = 1 THEN 'SKU-TOPSECRET-999'
        ELSE 'SKU-' || lpad(((g % 25000) + 1)::text, 6, '0')
    END::varchar(24) AS sku,
    (1 + (g % 12))::smallint AS quantity,
    (250 + (g % 15000))::integer AS unit_price_cents,
    TIMESTAMPTZ '2026-01-01 00:00:00Z' + ((g % 8200) * INTERVAL '1 hour') AS created_at
FROM params p,
     LATERAL generate_series(1, p.item_cnt) AS g;

-- 5. events (1,500,000 rows at scale=1.0; 35% whale org #1)
WITH params AS (
    SELECT
        (SELECT count(*) FROM organizations) AS org_cnt,
        (SELECT count(*) FROM users) AS user_cnt,
        GREATEST(5000, floor(1500000 * :scale)::bigint) AS event_cnt
)
INSERT INTO events (id, org_id, user_id, event_type, session_id, ip_address, payload, occurred_at)
SELECT
    g AS id,
    CASE
        WHEN g = 1 THEN 1
        WHEN random() < 0.35 THEN 1
        ELSE 2 + floor(random() * GREATEST(1, p.org_cnt - 1))::bigint
    END AS org_id,
    CASE WHEN g % 10 = 0 THEN NULL ELSE 1 + ((g - 1) % p.user_cnt) END AS user_id,
    (ARRAY['page_view', 'click', 'checkout_start', 'purchase', 'api_call', 'error'])[
        CASE
            WHEN g % 100 = 0 THEN 6
            WHEN g % 25 = 0 THEN 4
            WHEN g % 10 = 0 THEN 3
            WHEN g % 5 = 0 THEN 5
            WHEN g % 2 = 0 THEN 2
            ELSE 1
        END
    ]::event_type AS event_type,
    CASE
        WHEN g = 1 THEN '660e8400-e29b-41d4-a716-446655440000'::uuid
        ELSE md5('sess-' || (1 + (g / 3))::text)::uuid
    END AS session_id,
    CASE
        WHEN g = 1 THEN '10.77.88.99'::inet
        ELSE ('10.' || ((g / 65536) % 250 + 1)::text || '.' || ((g / 256) % 250 + 1)::text || '.' || (g % 250 + 1)::text)::inet
    END AS ip_address,
    CASE
        WHEN g = 1 THEN '{"secret_key": "do_not_leak_999"}'::jsonb
        ELSE '{"path": "/app"}'::jsonb
    END AS payload,
    TIMESTAMPTZ '2026-01-01 00:00:00Z' + ((g % 8200) * INTERVAL '1 hour') AS occurred_at
FROM params p,
     LATERAL generate_series(1, p.event_cnt) AS g;

-- 6. audit_logs (500,000 rows at scale=1.0; 35% whale org #1)
WITH params AS (
    SELECT
        (SELECT count(*) FROM organizations) AS org_cnt,
        (SELECT count(*) FROM users) AS user_cnt,
        GREATEST(2000, floor(500000 * :scale)::bigint) AS audit_cnt
)
INSERT INTO audit_logs (id, org_id, actor_id, action, target_type, target_id, ip_address, created_at)
SELECT
    g AS id,
    CASE
        WHEN g = 1 THEN 1
        WHEN random() < 0.35 THEN 1
        ELSE 2 + floor(random() * GREATEST(1, p.org_cnt - 1))::bigint
    END AS org_id,
    1 + ((g - 1) % p.user_cnt) AS actor_id,
    (ARRAY[
        'user.login',
        'order.create',
        'order.refund',
        'api_key.rotate',
        'billing.card.update',
        'role.grant'
    ])[(1 + (g % 6))::integer]::varchar(64) AS action,
    (ARRAY['user', 'order', 'org', 'api_key'])[(1 + (g % 4))::integer]::varchar(32) AS target_type,
    'tgt-' || g::text AS target_id,
    ('172.16.' || ((g / 250) % 250 + 1)::text || '.' || (g % 250 + 1)::text)::inet AS ip_address,
    TIMESTAMPTZ '2026-01-01 00:00:00Z' + ((g % 8200) * INTERVAL '1 hour') AS created_at
FROM params p,
     LATERAL generate_series(1, p.audit_cnt) AS g;

-- 7. rls_secrets (5,000 rows at scale=1.0)
WITH params AS (
    SELECT
        (SELECT count(*) FROM organizations) AS org_cnt,
        GREATEST(100, floor(5000 * :scale)::bigint) AS sec_cnt
)
INSERT INTO rls_secrets (id, org_id, secret_name, secret_hash, created_at)
SELECT
    g AS id,
    1 + ((g - 1) % p.org_cnt) AS org_id,
    'secret_token_' || g::text AS secret_name,
    md5('top-secret-' || g::text) AS secret_hash,
    TIMESTAMPTZ '2026-01-01 00:00:00Z' + ((g % 8200) * INTERVAL '1 hour') AS created_at
FROM params p,
     LATERAL generate_series(1, p.sec_cnt) AS g;

-- Populate visibility maps (relallvisible for Index Only Scans) and pg_stats
VACUUM ANALYZE;
