CREATE OR REPLACE FUNCTION public.purchase_product(p_user_id uuid, p_product_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'auth', 'pg_temp'
AS $function$
declare
  v_product public.products%rowtype;
  v_wallet public.wallets%rowtype;
  v_profile public.profiles%rowtype;
  v_required integer;
  v_active_referrals integer;
begin
  if auth.uid() is not null and auth.uid() <> p_user_id then
    return jsonb_build_object('ok', false, 'error', 'unauthorized');
  end if;

  select * into v_product from public.products where id = p_product_id for share;
  if not found or v_product.status <> 'active' then
    return jsonb_build_object('ok', false, 'error', 'product_unavailable');
  end if;

  select * into v_profile from public.profiles where id = p_user_id;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'profile_not_found');
  end if;

  if v_product.type = 'vip' then
    v_required := case v_product.vip_level
      when 1 then 1
      when 2 then 2
      when 3 then 2
      when 4 then 3
      else 0
    end;
    if v_required > 0 then
      select count(*)::integer into v_active_referrals
      from public.profiles p
      where p.referred_by = p_user_id
        and exists (select 1 from public.user_products up where up.user_id = p.id);
      if v_active_referrals < v_required then
        return jsonb_build_object('ok', false, 'error', 'referrals_required');
      end if;
    end if;
  end if;

  if exists (select 1 from public.user_products where user_id = p_user_id and product_id = p_product_id) then
    return jsonb_build_object('ok', false, 'error', 'already_purchased');
  end if;

  select * into v_wallet from public.wallets where user_id = p_user_id for update;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'wallet_not_found');
  end if;
  if v_wallet.balance < v_product.price then
    return jsonb_build_object('ok', false, 'error', 'insufficient_balance');
  end if;

  update public.wallets set balance = balance - v_product.price, updated_at = now()
  where user_id = p_user_id;

  insert into public.user_products(user_id, product_id, price, amount_paid, daily_income, duration_days, total_return)
  values (p_user_id, p_product_id, v_product.price, v_product.price, v_product.daily_income, v_product.duration_days, v_product.total_return);

  insert into public.wallet_transactions(user_id, type, amount, description, metadata)
  values (p_user_id, 'purchase', -v_product.price, 'Purchased ' || v_product.name,
          jsonb_build_object('product_id', p_product_id));

  return jsonb_build_object('ok', true, 'product_id', p_product_id, 'price', v_product.price);
exception
  when unique_violation then
    return jsonb_build_object('ok', false, 'error', 'already_purchased');
end;
$function$;
