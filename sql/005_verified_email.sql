-- RocksCart: remember which emails are proven, version 1.
-- A customer may type any email into their profile, so an email alone must not open an account through Google sign-in.
BEGIN;
SET LOCAL search_path = rockscart, public;
ALTER TABLE accounts ADD COLUMN email_verified boolean NOT NULL DEFAULT false;
-- Accounts from before this change keep signing in the way they did.
UPDATE accounts SET email_verified = true WHERE email IS NOT NULL;
COMMIT;
