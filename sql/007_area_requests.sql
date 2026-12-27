-- Customers who live outside the sectors and societies we deliver to, so the shop knows where to start next.
BEGIN;
SET LOCAL search_path = rockscart, public;

CREATE TABLE delivery_area_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL UNIQUE REFERENCES accounts,   -- one place per customer; asking again replaces it
  sector text NOT NULL, society text NOT NULL, city text NOT NULL,
  requested_at timestamptz NOT NULL DEFAULT now(),
  done_at timestamptz
);
CREATE INDEX delivery_area_requests_open ON delivery_area_requests(requested_at DESC) WHERE done_at IS NULL;
COMMIT;
