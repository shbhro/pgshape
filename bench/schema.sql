-- PGShape Week-1 Gate-1 Benchmark Schema (PostgreSQL 16-18 compatible)
-- 4 custom enums, 6 multi-tenant SaaS tables + 1 RLS test table, deliberate index traps,
-- and idempotent read-only pgshape_reader role (NOBYPASSRLS).

CREATE TYPE plan_tier AS ENUM ('free', 'pro', 'team', 'enterprise');
CREATE TYPE user_role AS ENUM ('owner', 'admin', 'member', 'viewer');
CREATE TYPE order_status AS ENUM ('pending', 'paid', 'shipped', 'delivered', 'cancelled', 'refunded');
CREATE TYPE event_type AS ENUM ('page_view', 'click', 'checkout_start', 'purchase', 'api_call', 'error');

-- 1. organizations
CREATE TABLE organizations (
    id bigint PRIMARY KEY,
    slug varchar(64) UNIQUE NOT NULL,
    name text NOT NULL,
    plan plan_tier NOT NULL,
    country_code varchar(8) NOT NULL,
    is_active boolean NOT NULL DEFAULT true,
    created_at timestamptz NOT NULL
);

-- 2. users
CREATE TABLE users (
    id bigint PRIMARY KEY,
    org_id bigint NOT NULL REFERENCES organizations(id),
    external_id uuid NOT NULL,
    email text NOT NULL,
    role user_role NOT NULL,
    is_verified boolean NOT NULL DEFAULT true,
    user_pin integer NOT NULL,
    last_login_at timestamptz,
    created_at timestamptz NOT NULL
);

CREATE INDEX idx_users_org_id ON users (org_id);
CREATE INDEX idx_users_external_id ON users (external_id);
CREATE INDEX idx_users_email_lower ON users (lower(email));
-- Deliberate traps (DO NOT index): raw email, last_login_at, (org_id, role)

-- 3. orders
CREATE TABLE orders (
    id bigint PRIMARY KEY,
    org_id bigint NOT NULL REFERENCES organizations(id),
    user_id bigint NOT NULL REFERENCES users(id),
    order_number varchar(32) NOT NULL,
    status order_status NOT NULL,
    total_cents integer NOT NULL,
    currency varchar(8) NOT NULL,
    metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
    created_at timestamptz NOT NULL,
    updated_at timestamptz NOT NULL
);

CREATE INDEX idx_orders_org_created ON orders (org_id, created_at DESC);
CREATE INDEX idx_orders_user_id ON orders (user_id);
CREATE INDEX idx_orders_pending_partial ON orders (org_id, created_at DESC) WHERE status = 'pending';
CREATE INDEX idx_orders_org_status_covering ON orders (org_id, status) INCLUDE (total_cents, created_at);
-- Deliberate traps (DO NOT index): order_number, total_cents, metadata (no GIN), (status, updated_at)

-- 4. order_items
CREATE TABLE order_items (
    id bigint PRIMARY KEY,
    order_id bigint NOT NULL REFERENCES orders(id),
    org_id bigint NOT NULL REFERENCES organizations(id),
    sku varchar(24) NOT NULL,
    quantity smallint NOT NULL,
    unit_price_cents integer NOT NULL,
    created_at timestamptz NOT NULL
);

CREATE INDEX idx_order_items_order_id ON order_items (order_id);
CREATE INDEX idx_order_items_org_sku ON order_items (org_id, sku);
-- Deliberate trap (DO NOT index): standalone sku

-- 5. events
CREATE TABLE events (
    id bigint PRIMARY KEY,
    org_id bigint NOT NULL REFERENCES organizations(id),
    user_id bigint,
    event_type event_type NOT NULL,
    session_id uuid NOT NULL,
    ip_address inet NOT NULL,
    payload jsonb NOT NULL DEFAULT '{}'::jsonb,
    occurred_at timestamptz NOT NULL
);

CREATE INDEX idx_events_org_occurred ON events (org_id, occurred_at DESC);
CREATE INDEX idx_events_session_id ON events (session_id);
-- Deliberate traps (DO NOT index): standalone occurred_at, (org_id, event_type, occurred_at DESC)

-- 6. audit_logs
CREATE TABLE audit_logs (
    id bigint PRIMARY KEY,
    org_id bigint NOT NULL REFERENCES organizations(id),
    actor_id bigint,
    action varchar(64) NOT NULL,
    target_type varchar(32) NOT NULL,
    target_id text NOT NULL,
    ip_address inet,
    created_at timestamptz NOT NULL
);

CREATE INDEX idx_audit_logs_org_created ON audit_logs (org_id, created_at DESC);
-- Deliberate traps (DO NOT index): actor_id, action

-- 7. rls_secrets (RLS test table)
CREATE TABLE rls_secrets (
    id bigint PRIMARY KEY,
    org_id bigint NOT NULL REFERENCES organizations(id),
    secret_name varchar(64) NOT NULL,
    secret_hash text NOT NULL,
    created_at timestamptz NOT NULL
);

ALTER TABLE rls_secrets ENABLE ROW LEVEL SECURITY;

CREATE POLICY rls_secrets_tenant_iso ON rls_secrets
    USING (org_id = COALESCE(NULLIF(current_setting('app.current_org_id', true), '')::bigint, -1));

-- Read-only non-BYPASSRLS collector test role
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'pgshape_reader') THEN
        CREATE ROLE pgshape_reader LOGIN PASSWORD 'pgshape_reader' NOBYPASSRLS;
    END IF;
END
$$;

GRANT USAGE ON SCHEMA public TO pgshape_reader;
GRANT SELECT ON ALL TABLES IN SCHEMA public TO pgshape_reader;
