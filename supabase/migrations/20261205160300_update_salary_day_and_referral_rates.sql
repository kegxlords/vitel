INSERT INTO public.site_settings (key, value, updated_at)
VALUES
  ('monthly_salary_day', '20', now()),
  ('referral_level_1_percent', '10', now()),
  ('referral_level_2_percent', '1', now()),
  ('referral_level_3_percent', '1', now())
ON CONFLICT (key) DO UPDATE
SET value = EXCLUDED.value,
    updated_at = now();

CREATE OR REPLACE FUNCTION public.claim_monthly_salary(p_user_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'auth', 'pg_temp'
AS $function$
declare
  v_today date := timezone('utc', now())::date;
  v_month text := to_char(timezone('utc', now()), 'YYYY-MM');
  v_month_start timestamptz := date_trunc('month', timezone('utc', now())) at time zone 'utc';
  v_next_month timestamptz := (date_trunc('month', timezone('utc', now())) + interval '1 month') at time zone 'utc';
  v_claim_day integer;
  v_rate numeric(8,4);
  v_total numeric(14,2);
  v_amount numeric(14,2);
begin
  if auth.uid() is not null and auth.uid() <> p_user_id then
    return jsonb_build_object('ok', false, 'error', 'unauthorized');
  end if;

  select coalesce(nullif(value, '')::integer, 20) into v_claim_day
  from public.site_settings where key = 'monthly_salary_day';
  v_claim_day := coalesce(v_claim_day, 20);
  if extract(day from v_today) < v_claim_day then
    return jsonb_build_object('ok', false, 'error', 'not_available_yet');
  end if;
  if exists (select 1 from public.monthly_salary_claims where user_id = p_user_id and month = v_month) then
    return jsonb_build_object('ok', false, 'error', 'already_claimed');
  end if;

  select coalesce(nullif(value, '')::numeric, 5) into v_rate
  from public.site_settings where key = 'monthly_salary_percent';
  v_rate := coalesce(v_rate, 5);

  with recursive team(id, depth, path) as (
    select p.id, 1, array[p.id] from public.profiles p where p.referred_by = p_user_id
    union all
    select p.id, team.depth + 1, team.path || p.id
    from public.profiles p
    join team on p.referred_by = team.id
    where team.depth < 3 and not p.id = any(team.path)
  )
  select coalesce(sum(d.amount), 0) into v_total
  from team
  join public.deposits d on d.user_id = team.id
  where d.status = 'completed'
    and d.paid_at >= v_month_start
    and d.paid_at < v_next_month;

  v_amount := round(v_total * v_rate / 100, 2);
  if v_amount <= 0 then
    return jsonb_build_object('ok', false, 'error', 'no_qualifying_deposits', 'amount', 0);
  end if;

  insert into public.monthly_salary_claims(user_id, month, amount)
  values (p_user_id, v_month, v_amount)
  on conflict (user_id, month) do nothing;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'already_claimed');
  end if;

  insert into public.wallets(user_id, balance, total_profit) values (p_user_id, v_amount, v_amount)
  on conflict (user_id) do update set
    balance = public.wallets.balance + excluded.balance,
    total_profit = public.wallets.total_profit + excluded.total_profit,
    updated_at = now();
  insert into public.wallet_transactions(user_id, type, amount, description)
  values (p_user_id, 'monthly_salary', v_amount, 'Monthly team salary ' || v_month);

  return jsonb_build_object('ok', true, 'amount', v_amount, 'month', v_month);
end;
$function$;
