-- NutshellAI 周期密钥 (role=weekly-avail-key): 每个用户一把, 7 天自动轮换, 可手动刷新。
-- 只给 api_keys.role 增加一个取值并记录 generation; user / admin 两种 Key 的语义与行不变。
-- generation 用于重算明文 (明文不落库); 部分唯一索引保证每用户只有一把未删除的周期密钥。
-- NutshellAI weekly key (role=weekly-avail-key): one per user, rotated every 7 days or on demand.
-- Adds one role value plus the generation used to recompute the plaintext (never stored); existing
-- user / admin keys are untouched. The partial unique index keeps one live weekly key per user.
begin;

alter table public.api_keys
  drop constraint if exists api_keys_role_check;

alter table public.api_keys
  add constraint api_keys_role_check check (role in ('user', 'admin', 'weekly-avail-key'));

alter table public.api_keys
  add column if not exists generation text;

create unique index if not exists api_keys_weekly_avail_key_uniq
  on public.api_keys(user_id)
  where role = 'weekly-avail-key' and deleted_at is null;

delete from public.schema_migrations where version = '0101_api_keys_partner_role';

insert into public.schema_migrations(version) values ('0101_weekly_avail_key') on conflict do nothing;

commit;
