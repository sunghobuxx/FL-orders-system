-- 공지·업체 알림 문자 발송 기록. 예전에는 결과를 화면에만 돌려주고 남기지 않아,
-- "문자 못 받았다"는 문의를 Solapi 콘솔에서만 확인할 수 있었다(2027-01-01 신정 휴무 공지).
create table if not exists public.sms_send_logs (
  id uuid primary key default gen_random_uuid(),
  source text not null check (source in ('notice', 'restaurant_notify')),
  notice_id uuid references public.notices(id) on delete set null,
  organization_id uuid references public.organizations(id) on delete set null,
  organization_name text,
  phone text not null,
  message text not null,
  success boolean not null,
  error_message text,
  external_id text,
  sent_by uuid,
  created_at timestamptz not null default now()
);

create index if not exists sms_send_logs_created_at_idx on public.sms_send_logs (created_at desc);
create index if not exists sms_send_logs_phone_idx on public.sms_send_logs (phone);
create index if not exists sms_send_logs_organization_idx on public.sms_send_logs (organization_id, created_at desc);

alter table public.sms_send_logs enable row level security;
