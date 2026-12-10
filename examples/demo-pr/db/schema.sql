-- PGShape 10-Second Demo Schema (1.5M-row production orders table, 0 rows in CI)
CREATE TYPE order_status AS ENUM ('pending', 'paid', 'shipped', 'delivered', 'cancelled');

CREATE TABLE public.orders (
    id bigint PRIMARY KEY,
    org_id bigint NOT NULL,
    order_number varchar(32) NOT NULL,
    status order_status NOT NULL,
    total_cents integer NOT NULL,
    created_at timestamptz NOT NULL
);

CREATE INDEX idx_orders_org_created
    ON public.orders (org_id, created_at DESC);
-- Deliberate production trap: order_number has NO index
