import { describe, expect, it } from 'vitest'
import { statementIssuedOn, statementTitle } from './statement-title'

describe('statementTitle', () => {
  it('반월정산은 1~15일 / 16일~말일 로 나간다 (문자에 「N주」로 나가던 버그)', () => {
    expect(statementTitle({ period_type: 'semimonthly', start_date: '2026-11-01', end_date: '2026-11-15' })).toBe('11월 1~15일 발주 정산서')
    expect(statementTitle({ period_type: 'semimonthly', start_date: '2026-11-16', end_date: '2026-11-30' })).toBe('11월 16일~말일 발주 정산서')
  })
  it('월정산·주정산은 그대로', () => {
    expect(statementTitle({ period_type: 'monthly', start_date: '2026-11-01', end_date: '2026-11-30' })).toBe('11월 발주 정산서')
    expect(statementTitle({ period_type: 'weekly', start_date: '2026-11-22', end_date: '2026-11-28' })).toBe('11월 4주 발주 정산서')
  })
  it('발행일은 기간 마지막 날', () => {
    expect(statementIssuedOn({ period_type: 'semimonthly', start_date: '2026-11-16', end_date: '2026-11-30' })).toBe('2026.11.30')
    expect(statementIssuedOn(null)).toBe('')
  })
})
