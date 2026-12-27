-- Santa & New Year Exclusive packages
-- Income is paid ONCE at maturity, never daily:
--   * Santa Sleigh Package  — ₦10,000 → earn ₦24,000 after 3 days
--   * New Year Star Package — ₦25,000 → earn ₦40,000 after 4 days
-- NOTE: products_type_check only allows 'newbie'/'vip', so these rows use
-- type='newbie' + an [EXCLUSIVE_SANTA] description marker and are matched by name.
-- daily_income = 0; payout (total_return) is credited by POST /api/user?action=santa-claim
-- on/after the maturity day. Daily collect-income excludes them by name/marker.
-- Rows are also auto-created by GET /api/user?action=santa-packages.

insert into public.products (name, description, type, vip_level, price, daily_income, duration_days, total_return, sort_order, status)
values
  (
    'Santa Sleigh Package',
    '🎅 Santa & New Year Exclusive — ₦10,000 package. Earn ₦24,000 once at maturity after 3 days (not daily). [EXCLUSIVE_SANTA]',
    'newbie', 0, 10000, 0, 3, 24000, 101, 'active'
  ),
  (
    'New Year Star Package',
    '🎆 Santa & New Year Exclusive — ₦25,000 package. Earn ₦40,000 once at maturity after 4 days (not daily). [EXCLUSIVE_SANTA]',
    'newbie', 0, 25000, 0, 4, 40000, 102, 'active'
  )
on conflict do nothing;

update public.products
set type = 'newbie',
    daily_income = 0,
    total_return = 24000,
    duration_days = 3,
    description = '🎅 Santa & New Year Exclusive — ₦10,000 package. Earn ₦24,000 once at maturity after 3 days (not daily). [EXCLUSIVE_SANTA]',
    updated_at = now()
where name = 'Santa Sleigh Package';

update public.products
set type = 'newbie',
    daily_income = 0,
    total_return = 40000,
    duration_days = 4,
    description = '🎆 Santa & New Year Exclusive — ₦25,000 package. Earn ₦40,000 once at maturity after 4 days (not daily). [EXCLUSIVE_SANTA]',
    updated_at = now()
where name = 'New Year Star Package';
