/**
 * 정산서 제목과 발행일. 어드민 프린트와 문자로 보내는 정산서 링크(/s/[token])가 같이 쓴다.
 *
 * 예전에는 두 화면이 제목을 따로 계산해서, 반월정산(인계점)이 프린트에는
 * 「11월 16일~말일 발주 정산서」, 문자에는 「11월 3주 발주 정산서」로 나갔다(2026-12-03 발견).
 * 기준은 프린트 쪽 계산이다 — 그대로 옮겼다.
 */
export interface StatementPeriodLike {
  period_type: string
  start_date: string
  end_date: string
}

export function statementTitle(period: StatementPeriodLike | null | undefined): string {
  const pMon = period ? Number(period.start_date.split('-')[1]) : 0
  const pDay = period ? Number(period.start_date.split('-')[2]) : 0
  const weekNum = Math.ceil(pDay / 7)
  return period?.period_type === 'monthly'
    ? `${pMon}월 발주 정산서`
    : period?.period_type === 'semimonthly'
    ? `${pMon}월 ${pDay <= 15 ? '1~15일' : '16일~말일'} 발주 정산서`
    : `${pMon}월 ${weekNum}주 발주 정산서`
}

export function statementIssuedOn(period: StatementPeriodLike | null | undefined): string {
  if (!period) return ''
  const pYear = Number(period.start_date.split('-')[0])
  const pMon = Number(period.start_date.split('-')[1])
  const endDay = Number(period.end_date.split('-')[2])
  return `${pYear}.${pMon}.${endDay}`
}
