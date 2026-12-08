-- Whop connected-account balance transfer support
-- Stores the worker's Whop subaccount id so we can transfer after a completed shift.

alter table public.profiles add column if not exists whop_account_id text;

alter table public.payouts drop constraint if exists payouts_provider_check;
alter table public.payouts add constraint payouts_provider_check
  check (provider in ('paypal_venmo', 'zelle_manual', 'cash_app_oct', 'whop_balance'));
