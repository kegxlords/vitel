-- Santa & New Year Exclusive packages (type = 'exclusive')
-- Income is paid ONCE at maturity, never daily:
--   * Santa Sleigh Package  — ₦10,000 → earn ₦8,000 after 3 days
--   * New Year Star Package — ₦25,000 → earn ₦10,000 after 4 days
-- daily_income = 0; payout (total_return) is credited by POST /api/santa?action=claim
-- on/after the maturity day. Regular daily collection (/api/user?action=collect-income)
-- excludes type='exclusive'. Products are also auto-created by api/santa.js
-- (GET ?action=packages) so this migration is idempotent documentation/seed.

insert into public.products (name, description, type, vip_level, price, daily_income, duration_days, total_return, sort_order, status)
values
  (
    'Santa Sleigh Package',
    '🎅 Santa & New Year Exclusive — ₦10,000 package. Earn ₦8,000 once at maturity after 3 days (not daily).',
    'exclusive', 0, 10000, 0, 3, 8000, 101, 'active'
  ),
  (
    'New Year Star Package',
    '🎆 Santa & New Year Exclusive — ₦25,000 package. Earn ₦10,000 once at maturity after 4 days (not daily).',
    'exclusive', 0, 25000, 0, 4, 10000, 102, 'active'
  )
on conflict do nothing;

-- Keep terms canonical if rows already exist (match by festive name).
update public.products
set daily_income = 0,
    total_return = 8000,
    duration_days = 3,
    description = '🎅 Santa & New Year Exclusive — ₦10,000 package. Earn ₦8,000 once at maturity after 3 days (not daily).',
    updated_at = now()
where type = 'exclusive' and name = 'Santa Sleigh Package';

update public.products
set daily_income = 0,
    total_return = 10000,
    duration_days = 4,
    description = '🎆 Santa & New Year Exclusive — ₦25,000 package. Earn ₦10,000 once at maturity after 4 days (not daily).',
    updated_at = now()
where type = 'exclusive' and name = 'New Year Star Package';
