-- Tomato Live schema. Correctness invariants are enforced by the database itself,
-- so that no application bug or race can violate them.

CREATE TABLE IF NOT EXISTS users (
  id            uuid PRIMARY KEY,
  role          text NOT NULL CHECK (role IN ('customer', 'restaurant', 'rider', 'admin')),
  name          text NOT NULL,
  email         text UNIQUE,
  password_hash text,
  lat           double precision,           -- home / storefront location (customers, restaurants)
  lng           double precision,
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS riders (
  id             uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  capacity       int NOT NULL DEFAULT 2 CHECK (capacity BETWEEN 1 AND 10),
  active_orders  int NOT NULL DEFAULT 0,  -- orders assigned and not yet delivered/cancelled
  pending_offers int NOT NULL DEFAULT 0,  -- capacity reserved by outstanding offers
  -- INVARIANT: a rider can never hold (or be offered) more than they can carry.
  CONSTRAINT rider_load_within_capacity CHECK (
    active_orders >= 0 AND pending_offers >= 0 AND active_orders + pending_offers <= capacity
  )
);

CREATE TABLE IF NOT EXISTS orders (
  id                  uuid PRIMARY KEY,
  customer_id         uuid NOT NULL REFERENCES users(id),
  restaurant_id       uuid NOT NULL REFERENCES users(id),
  rider_id            uuid REFERENCES riders(id),
  status              text NOT NULL CHECK (status IN ('PLACED','ACCEPTED','READY','PICKED_UP','DELIVERED','CANCELLED')),
  payment_status      text NOT NULL DEFAULT 'PENDING' CHECK (payment_status IN ('PENDING','PAID','FAILED','REFUNDED')),
  items               jsonb NOT NULL,
  subtotal            numeric(10,2) NOT NULL,
  delivery_fee        numeric(10,2) NOT NULL,
  surge_multiplier    numeric(4,2) NOT NULL DEFAULT 1.00,
  total               numeric(10,2) NOT NULL,
  currency            text NOT NULL DEFAULT 'INR',
  pickup_lat          double precision NOT NULL,
  pickup_lng          double precision NOT NULL,
  dropoff_lat         double precision NOT NULL,
  dropoff_lng         double precision NOT NULL,
  notes               text,
  idempotency_key     text NOT NULL,
  request_hash        text NOT NULL,
  dispatch_attempts   int NOT NULL DEFAULT 0,
  promised_at         timestamptz NOT NULL,
  cancel_reason       text,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  paid_at             timestamptz,
  accepted_at         timestamptz,
  ready_at            timestamptz,
  assigned_at         timestamptz,
  picked_up_at        timestamptz,
  delivered_at        timestamptz,
  cancelled_at        timestamptz,
  -- INVARIANT: idempotent creation, one order per (customer, Idempotency-Key)
  CONSTRAINT orders_idempotency UNIQUE (customer_id, idempotency_key),
  -- INVARIANT: an order past READY always has a rider
  CONSTRAINT rider_required_after_ready CHECK (status NOT IN ('PICKED_UP','DELIVERED') OR rider_id IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS orders_status_idx ON orders (status) WHERE status NOT IN ('DELIVERED','CANCELLED');
CREATE INDEX IF NOT EXISTS orders_rider_idx ON orders (rider_id) WHERE rider_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS orders_customer_idx ON orders (customer_id, created_at DESC);

CREATE TABLE IF NOT EXISTS offers (
  id           uuid PRIMARY KEY,
  order_id     uuid NOT NULL REFERENCES orders(id),
  rider_id     uuid NOT NULL REFERENCES riders(id),
  status       text NOT NULL CHECK (status IN ('PENDING','ACCEPTED','REJECTED','EXPIRED','CANCELLED')),
  distance_m   int,
  batched      boolean NOT NULL DEFAULT false,
  created_at   timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz NOT NULL,
  responded_at timestamptz
);
-- INVARIANT: at most one live offer per order (parallel dispatchers cannot both offer it)
CREATE UNIQUE INDEX IF NOT EXISTS offers_one_pending_per_order ON offers (order_id) WHERE status = 'PENDING';
-- INVARIANT: at most one accepted offer per order => never two riders for one order
CREATE UNIQUE INDEX IF NOT EXISTS offers_one_accepted_per_order ON offers (order_id) WHERE status = 'ACCEPTED';
CREATE INDEX IF NOT EXISTS offers_rider_idx ON offers (rider_id, status);
CREATE INDEX IF NOT EXISTS offers_pending_expiry_idx ON offers (expires_at) WHERE status = 'PENDING';

CREATE TABLE IF NOT EXISTS order_events (
  id         bigserial PRIMARY KEY,
  order_id   uuid NOT NULL REFERENCES orders(id),
  type       text NOT NULL,
  actor_role text,
  actor_id   uuid,
  data       jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS order_events_order_idx ON order_events (order_id, id);

-- Payment webhook events, keyed by provider event id (idempotency) and signature (replay detection)
CREATE TABLE IF NOT EXISTS payment_events (
  id          text PRIMARY KEY,
  type        text NOT NULL,
  order_id    uuid,
  amount      numeric(12,2),
  signature   text NOT NULL,
  outcome     text NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS payment_events_signature ON payment_events (signature);

-- Durable job queue (transactional outbox). Workers claim with FOR UPDATE SKIP LOCKED.
CREATE TABLE IF NOT EXISTS jobs (
  id           bigserial PRIMARY KEY,
  kind         text NOT NULL,
  payload      jsonb NOT NULL DEFAULT '{}'::jsonb,
  dedupe_key   text,
  run_at       timestamptz NOT NULL DEFAULT now(),
  attempts     int NOT NULL DEFAULT 0,
  max_attempts int NOT NULL DEFAULT 20,
  locked_by    text,
  locked_until timestamptz,
  last_error   text,
  dead         boolean NOT NULL DEFAULT false,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS jobs_dedupe ON jobs (dedupe_key) WHERE dedupe_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS jobs_ready_idx ON jobs (run_at) WHERE NOT dead;
