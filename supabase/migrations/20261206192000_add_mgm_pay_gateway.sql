-- MGM Pay NGN gateway support. The gateway remains opt-in per payment direction.

ALTER TABLE public.deposits
  ADD COLUMN IF NOT EXISTS provider_payment_id text,
  ADD COLUMN IF NOT EXISTS provider_redirect_url text,
  ADD COLUMN IF NOT EXISTS provider_status text,
  ADD COLUMN IF NOT EXISTS provider_status_code integer,
  ADD COLUMN IF NOT EXISTS provider_payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS provider_checked_at timestamptz;

CREATE OR REPLACE FUNCTION public.process_mgm_deposit_event(
  p_reference text,
  p_payment_id text,
  p_amount numeric,
  p_currency text,
  p_status_code integer,
  p_payload jsonb DEFAULT '{}'::jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'auth', 'pg_temp'
AS $function$
declare
  v_deposit public.deposits%rowtype;
  v_result jsonb;
begin
  select * into v_deposit from public.deposits where reference = p_reference for update;
  if not found then return jsonb_build_object('ok', false, 'error', 'deposit_not_found'); end if;
  if v_deposit.provider <> 'mgm' then return jsonb_build_object('ok', false, 'error', 'not_mgm_deposit'); end if;
  if p_currency is distinct from 'NGN' or p_amount is null or p_amount <> v_deposit.amount then
    return jsonb_build_object('ok', false, 'error', 'deposit_amount_or_currency_mismatch');
  end if;

  update public.deposits
  set provider_payment_id = coalesce(p_payment_id, provider_payment_id),
      provider_status_code = p_status_code,
      provider_status = coalesce(p_payload ->> 'status', p_payload ->> 'status_detail', provider_status),
      provider_payload = coalesce(p_payload, '{}'::jsonb),
      provider_checked_at = now(),
      updated_at = now()
  where id = v_deposit.id;

  if p_status_code = 100 then
    if v_deposit.status = 'rejected' then
      update public.deposits set status = 'pending', updated_at = now() where id = v_deposit.id;
    end if;
    select public.process_deposit(p_reference, p_amount, coalesce(p_payload, '{}'::jsonb)) into v_result;
    return v_result;
  elsif p_status_code in (4,5,6) then
    if v_deposit.status = 'pending' then
      update public.deposits set status = 'rejected', updated_at = now() where id = v_deposit.id;
    end if;
    return jsonb_build_object('ok', true, 'terminal', true, 'status', 'rejected');
  end if;

  return jsonb_build_object('ok', true, 'terminal', false, 'status', v_deposit.status);
end;
$function$;

ALTER TABLE public.withdrawals
  ADD COLUMN IF NOT EXISTS bank_code text,
  ADD COLUMN IF NOT EXISTS provider text NOT NULL DEFAULT 'manual',
  ADD COLUMN IF NOT EXISTS provider_order_id text,
  ADD COLUMN IF NOT EXISTS provider_settlement_id text,
  ADD COLUMN IF NOT EXISTS provider_status text,
  ADD COLUMN IF NOT EXISTS provider_status_code integer,
  ADD COLUMN IF NOT EXISTS provider_payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS payout_submitted_at timestamptz;

CREATE UNIQUE INDEX IF NOT EXISTS withdrawals_provider_order_id_key
  ON public.withdrawals(provider_order_id)
  WHERE provider_order_id IS NOT NULL;

ALTER TABLE public.withdrawals
  DROP CONSTRAINT IF EXISTS withdrawals_status_check;
ALTER TABLE public.withdrawals
  ADD CONSTRAINT withdrawals_status_check
  CHECK (status = ANY (ARRAY['pending'::text, 'processing'::text, 'approved'::text, 'rejected'::text]));

ALTER TABLE public.withdrawals
  DROP CONSTRAINT IF EXISTS withdrawals_provider_check;
ALTER TABLE public.withdrawals
  ADD CONSTRAINT withdrawals_provider_check CHECK (provider = ANY (ARRAY['manual'::text, 'mgm'::text]));

ALTER TABLE public.withdrawals
  DROP CONSTRAINT IF EXISTS withdrawals_bank_code_check;
ALTER TABLE public.withdrawals
  ADD CONSTRAINT withdrawals_bank_code_check
  CHECK (bank_code IS NULL OR bank_code = ANY (ARRAY[
    '20009','20012','20013','20026','20036','20039','20040','20043','20045',
    '20047','20051','20053','20055','20063','20065','20066','20068','20069',
    '20073','20074','20075','20076','20079','20080','20081','20082','20083','20086','20087'
  ]));

CREATE OR REPLACE FUNCTION public.create_withdrawal_request(
  p_user_id uuid,
  p_amount numeric,
  p_bank_name text,
  p_account_number text,
  p_account_name text,
  p_provider text,
  p_bank_code text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'auth', 'pg_temp'
AS $function$
declare
  v_wallet public.wallets%rowtype;
  v_withdrawal public.withdrawals%rowtype;
begin
  if auth.uid() is not null and auth.uid() <> p_user_id then
    return jsonb_build_object('ok', false, 'error', 'unauthorized');
  end if;
  if p_amount is null or p_amount <= 0 or p_provider is null or p_provider not in ('manual','mgm')
     or coalesce(trim(p_bank_name),'') = '' or coalesce(trim(p_account_number),'') = ''
     or coalesce(trim(p_account_name),'') = '' then
    return jsonb_build_object('ok', false, 'error', 'invalid_withdrawal_details');
  end if;
  if p_provider <> coalesce((select value from public.site_settings where key = 'withdrawal_method'), 'manual') then
    return jsonb_build_object('ok', false, 'error', 'withdrawal_method_changed');
  end if;
  if p_provider = 'mgm' and (p_bank_code is null or p_bank_code not in (
    '20009','20012','20013','20026','20036','20039','20040','20043','20045',
    '20047','20051','20053','20055','20063','20065','20066','20068','20069',
    '20073','20074','20075','20076','20079','20080','20081','20082','20083','20086','20087'
  )) then
    return jsonb_build_object('ok', false, 'error', 'valid_mgm_bank_code_required');
  end if;

  select * into v_wallet from public.wallets where user_id = p_user_id for update;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'wallet_not_found');
  end if;
  if v_wallet.balance < p_amount then
    return jsonb_build_object('ok', false, 'error', 'insufficient_balance');
  end if;

  update public.wallets
  set balance = balance - p_amount,
      total_withdrawn = coalesce(total_withdrawn,0) + p_amount,
      updated_at = now()
  where user_id = p_user_id;

  insert into public.withdrawals(user_id, amount, bank_name, account_number, account_name, bank_code, provider, status)
  values (p_user_id, p_amount, trim(p_bank_name), trim(p_account_number), trim(p_account_name), p_bank_code, p_provider, 'pending')
  returning * into v_withdrawal;

  insert into public.wallet_transactions(user_id, type, amount, description, reference, metadata)
  values (p_user_id, 'withdrawal', -p_amount, 'Withdrawal request', v_withdrawal.id::text,
          jsonb_build_object('provider', p_provider, 'bank_code', p_bank_code));

  return jsonb_build_object('ok', true, 'withdrawal_id', v_withdrawal.id, 'provider', p_provider);
end;
$function$;

CREATE OR REPLACE FUNCTION public.process_manual_withdrawal(
  p_withdrawal_id uuid,
  p_action text,
  p_admin_id uuid,
  p_note text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'auth', 'pg_temp'
AS $function$
declare
  v_withdrawal public.withdrawals%rowtype;
begin
  select * into v_withdrawal from public.withdrawals where id = p_withdrawal_id for update;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'withdrawal_not_found');
  end if;
  if p_action is null or p_action not in ('approve','reject') then
    return jsonb_build_object('ok', false, 'error', 'invalid_action');
  end if;
  if v_withdrawal.status <> 'pending' then
    return jsonb_build_object('ok', true, 'already_processed', true, 'status', v_withdrawal.status);
  end if;
  if p_action = 'approve' and v_withdrawal.provider <> 'manual' then
    return jsonb_build_object('ok', false, 'error', 'gateway_approval_must_use_admin_dashboard');
  end if;

  update public.withdrawals
  set status = case when p_action = 'approve' then 'approved' else 'rejected' end,
      note = coalesce(p_note, note),
      processed_by = p_admin_id,
      processed_at = now(),
      updated_at = now()
  where id = p_withdrawal_id;

  if p_action = 'reject' then
    update public.wallets
    set balance = balance + v_withdrawal.amount,
        total_withdrawn = greatest(0, coalesce(total_withdrawn,0) - v_withdrawal.amount),
        updated_at = now()
    where user_id = v_withdrawal.user_id;
    insert into public.wallet_transactions(user_id, type, amount, description, reference, metadata)
    values (v_withdrawal.user_id, 'withdrawal_refund', v_withdrawal.amount,
            'Withdrawal refunded', v_withdrawal.id::text,
            jsonb_build_object('source', 'admin_rejection', 'note', p_note));
  end if;

  return jsonb_build_object('ok', true, 'action', p_action, 'status', case when p_action='approve' then 'approved' else 'rejected' end);
end;
$function$;

CREATE OR REPLACE FUNCTION public.process_mgm_withdrawal_event(
  p_order_id text,
  p_settlement_id text,
  p_amount numeric,
  p_currency text,
  p_status_code integer,
  p_payload jsonb DEFAULT '{}'::jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'auth', 'pg_temp'
AS $function$
declare
  v_withdrawal public.withdrawals%rowtype;
  v_new_status text;
begin
  select * into v_withdrawal
  from public.withdrawals
  where provider_order_id = p_order_id and provider = 'mgm'
  for update;

  if not found then
    return jsonb_build_object('ok', false, 'error', 'withdrawal_not_found');
  end if;
  if p_currency is distinct from 'NGN' or p_amount is null or p_amount <> v_withdrawal.amount then
    return jsonb_build_object('ok', false, 'error', 'withdrawal_amount_or_currency_mismatch');
  end if;
  if v_withdrawal.status in ('approved','rejected') then
    return jsonb_build_object('ok', true, 'already_final', true, 'status', v_withdrawal.status);
  end if;
  if v_withdrawal.status <> 'processing' then
    return jsonb_build_object('ok', false, 'error', 'withdrawal_not_submitted');
  end if;

  if p_status_code = 100 then
    v_new_status := 'approved';
  elsif p_status_code in (4,5) then
    v_new_status := 'rejected';
  else
    update public.withdrawals
    set provider_settlement_id = coalesce(p_settlement_id, provider_settlement_id),
        provider_status_code = p_status_code,
        provider_status = coalesce(p_payload ->> 'status', provider_status),
        provider_payload = coalesce(p_payload, '{}'::jsonb),
        updated_at = now()
    where id = v_withdrawal.id;
    return jsonb_build_object('ok', true, 'terminal', false, 'status', 'processing');
  end if;

  update public.withdrawals
  set status = v_new_status,
      provider_settlement_id = coalesce(p_settlement_id, provider_settlement_id),
      provider_status_code = p_status_code,
      provider_status = coalesce(p_payload ->> 'status', provider_status),
      provider_payload = coalesce(p_payload, '{}'::jsonb),
      note = case when v_new_status = 'rejected' then 'MGM Pay payout failed or returned' else note end,
      processed_at = case when v_new_status = 'rejected' then now() else coalesce(processed_at, now()) end,
      updated_at = now()
  where id = v_withdrawal.id;

  if v_new_status = 'rejected' then
    update public.wallets
    set balance = balance + v_withdrawal.amount,
        total_withdrawn = greatest(0, coalesce(total_withdrawn,0) - v_withdrawal.amount),
        updated_at = now()
    where user_id = v_withdrawal.user_id;

    insert into public.wallet_transactions(user_id, type, amount, description, reference, metadata)
    values (
      v_withdrawal.user_id,
      'withdrawal_refund',
      v_withdrawal.amount,
      'MGM Pay withdrawal refund',
      p_order_id,
      jsonb_build_object('settlement_id', p_settlement_id, 'status_code', p_status_code, 'payload', coalesce(p_payload, '{}'::jsonb))
    );
  end if;

  return jsonb_build_object('ok', true, 'terminal', true, 'status', v_new_status, 'refunded', v_new_status = 'rejected');
end;
$function$;

REVOKE ALL ON FUNCTION public.create_withdrawal_request(uuid,numeric,text,text,text,text,text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.create_withdrawal_request(uuid,numeric,text,text,text,text,text) TO service_role;
REVOKE ALL ON FUNCTION public.process_mgm_deposit_event(text,text,numeric,text,integer,jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.process_mgm_deposit_event(text,text,numeric,text,integer,jsonb) TO service_role;
REVOKE ALL ON FUNCTION public.process_manual_withdrawal(uuid,text,uuid,text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.process_manual_withdrawal(uuid,text,uuid,text) TO service_role;
REVOKE ALL ON FUNCTION public.process_mgm_withdrawal_event(text,text,numeric,text,integer,jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.process_mgm_withdrawal_event(text,text,numeric,text,integer,jsonb) TO service_role;

NOTIFY pgrst, 'reload schema';
