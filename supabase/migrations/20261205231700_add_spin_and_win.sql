-- Spin & Win: one spin is earned for each active direct referral.
-- Active follows the existing team-page rule: the referral has a user_products row.

ALTER TABLE public.wallet_transactions
  DROP CONSTRAINT wallet_transactions_type_check;

ALTER TABLE public.wallet_transactions
  ADD CONSTRAINT wallet_transactions_type_check
  CHECK (type = ANY (ARRAY[
    'registration_bonus'::text,
    'deposit'::text,
    'purchase'::text,
    'daily_income'::text,
    'withdrawal'::text,
    'withdrawal_refund'::text,
    'referral_bonus'::text,
    'gift_code'::text,
    'daily_checkin'::text,
    'monthly_salary'::text,
    'admin_credit'::text,
    'admin_debit'::text,
    'spin_win'::text
  ]));

CREATE TABLE public.spin_plays (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  referral_user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  reward_amount numeric(12,2) NOT NULL
    CHECK (reward_amount = ANY (ARRAY[100, 150, 250, 300, 500]::numeric[])),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT spin_plays_one_spin_per_referral UNIQUE (referral_user_id),
  CONSTRAINT spin_plays_owner_not_referral CHECK (user_id <> referral_user_id)
);

CREATE INDEX spin_plays_user_created_idx
  ON public.spin_plays (user_id, created_at DESC);

ALTER TABLE public.spin_plays ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.spin_plays FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.spin_plays TO authenticated;

CREATE POLICY spin_plays_select_own
  ON public.spin_plays
  FOR SELECT
  TO authenticated
  USING (auth.uid() = user_id);

CREATE OR REPLACE FUNCTION public.get_spin_status()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'auth', 'pg_temp'
AS $function$
declare
  v_user_id uuid := auth.uid();
  v_active integer := 0;
  v_used integer := 0;
  v_available integer := 0;
begin
  if v_user_id is null then
    return jsonb_build_object('ok', false, 'error', 'unauthorized');
  end if;

  select count(*)::integer into v_active
  from public.profiles p
  where p.referred_by = v_user_id
    and exists (
      select 1 from public.user_products up where up.user_id = p.id
    );

  select count(*)::integer into v_used
  from public.spin_plays sp
  where sp.user_id = v_user_id;

  select count(*)::integer into v_available
  from public.profiles p
  where p.referred_by = v_user_id
    and exists (
      select 1 from public.user_products up where up.user_id = p.id
    )
    and not exists (
      select 1 from public.spin_plays sp where sp.referral_user_id = p.id
    );

  return jsonb_build_object(
    'ok', true,
    'active_referrals', v_active,
    'used_spins', v_used,
    'available_spins', v_available,
    'prizes', jsonb_build_array(100, 150, 250, 300, 500),
    'prize_probability_percent', 20
  );
end;
$function$;

CREATE OR REPLACE FUNCTION public.spin_and_win()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'auth', 'pg_temp'
AS $function$
declare
  v_user_id uuid := auth.uid();
  v_referral_user_id uuid;
  v_spin_id uuid;
  v_rewards numeric[] := ARRAY[100, 150, 250, 300, 500]::numeric[];
  v_reward numeric(12,2);
  v_reward_index integer;
  v_available integer := 0;
  v_balance numeric(14,2);
begin
  if v_user_id is null then
    return jsonb_build_object('ok', false, 'error', 'unauthorized');
  end if;

  -- Lock one eligible referral row so concurrent requests cannot spend the same entitlement.
  select p.id into v_referral_user_id
  from public.profiles p
  where p.referred_by = v_user_id
    and exists (
      select 1 from public.user_products up where up.user_id = p.id
    )
    and not exists (
      select 1 from public.spin_plays sp where sp.referral_user_id = p.id
    )
  order by p.created_at, p.id
  limit 1
  for update of p skip locked;

  if v_referral_user_id is null then
    return jsonb_build_object('ok', false, 'error', 'no_spins_available');
  end if;

  -- Every listed prize occupies one of five equal-probability outcomes.
  v_reward_index := floor(random() * array_length(v_rewards, 1))::integer + 1;
  v_reward := v_rewards[v_reward_index];

  insert into public.spin_plays(user_id, referral_user_id, reward_amount)
  values (v_user_id, v_referral_user_id, v_reward)
  returning id into v_spin_id;

  insert into public.wallets(user_id, balance, total_profit)
  values (v_user_id, v_reward, v_reward)
  on conflict (user_id) do update set
    balance = public.wallets.balance + excluded.balance,
    total_profit = public.wallets.total_profit + excluded.total_profit,
    updated_at = now()
  returning balance into v_balance;

  insert into public.wallet_transactions(user_id, type, amount, description, reference, metadata)
  values (
    v_user_id,
    'spin_win',
    v_reward,
    'Spin & Win reward',
    'SPIN-' || v_spin_id::text,
    jsonb_build_object(
      'spin_id', v_spin_id,
      'referral_user_id', v_referral_user_id,
      'reward_amount', v_reward,
      'prize_probability_percent', 20
    )
  );

  select count(*)::integer into v_available
  from public.profiles p
  where p.referred_by = v_user_id
    and exists (
      select 1 from public.user_products up where up.user_id = p.id
    )
    and not exists (
      select 1 from public.spin_plays sp where sp.referral_user_id = p.id
    );

  return jsonb_build_object(
    'ok', true,
    'reward_amount', v_reward,
    'available_spins', v_available,
    'wallet_balance', v_balance
  );
end;
$function$;

REVOKE ALL ON FUNCTION public.get_spin_status() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_spin_status() TO authenticated;
REVOKE ALL ON FUNCTION public.spin_and_win() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.spin_and_win() TO authenticated;

NOTIFY pgrst, 'reload schema';
