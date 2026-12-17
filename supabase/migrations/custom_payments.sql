-- Custom payments (pay any amount, minimum Rs 50) with invoice details.
-- Run once in the Supabase SQL Editor for the NeuroSaathi project.

create table if not exists public.custom_payments (
  id uuid primary key default gen_random_uuid(),
  user_id uuid references auth.users(id) on delete set null,
  invoice_no text not null unique,
  customer_name text not null,
  customer_address text not null,
  customer_mobile text not null,
  customer_email text,
  amount_paise integer not null check (amount_paise >= 5000),
  currency text not null default 'INR',
  razorpay_order_id text not null unique,
  razorpay_payment_id text not null unique,
  payment_method text,
  payment_detail jsonb,
  paid_at timestamptz not null,
  created_at timestamptz not null default now()
);

alter table public.custom_payments enable row level security;

-- Logged-in users can read only their own payments (used for the invoice list).
create policy "custom_payments_own_read"
  on public.custom_payments for select
  to authenticated
  using (auth.uid() = user_id);

-- No insert/update/delete policy: rows are written only by the edge function (service role).
