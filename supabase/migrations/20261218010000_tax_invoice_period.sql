-- 기간 지정 세금계산서(2026-12-18 베테랑: 매달 20일 전후에 「지난 발행 다음 날~발행일」을 한 장으로).
-- 달력상 월이 아닌 기간을 남겨 다음 회차의 겹침(이중 발행)을 막는다. 비어 있으면 invoice_month 의 1일~말일로 본다.
alter table public.tax_invoices
  add column if not exists period_start date,
  add column if not exists period_end date;
