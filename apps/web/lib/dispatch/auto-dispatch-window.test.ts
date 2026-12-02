import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { isAutoDispatchWindow } from './auto-dispatch-window'

const kst = (s: string) => new Date(`${s}+09:00`)

describe('isAutoDispatchWindow', () => {
  it('발주일 당일 02:25~06:00 사이만 true', () => {
    expect(isAutoDispatchWindow('2026-12-03', kst('2026-12-03T02:30:00'))).toBe(true)
    expect(isAutoDispatchWindow('2026-12-03', kst('2026-12-03T02:25:00'))).toBe(true)
    expect(isAutoDispatchWindow('2026-12-03', kst('2026-12-03T05:59:59'))).toBe(true)
  })

  it('★ 백업 예약이 밀려 00:14 에 돌면 보내지 않는다(2026-12-03 사고)', () => {
    expect(isAutoDispatchWindow('2026-12-03', kst('2026-12-03T00:14:56'))).toBe(false)
  })

  it('06:00 이후, 다른 날짜는 보내지 않는다', () => {
    expect(isAutoDispatchWindow('2026-12-03', kst('2026-12-03T06:00:00'))).toBe(false)
    expect(isAutoDispatchWindow('2026-12-03', kst('2026-12-03T17:40:00'))).toBe(false)
    expect(isAutoDispatchWindow('2026-12-03', kst('2026-12-04T02:30:00'))).toBe(false)
  })
})

const m = vi.hoisted(() => ({ session: vi.fn(), createDb: vi.fn() }))
vi.mock('@/lib/admin-member-user', () => ({ getAdminSession: m.session }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: m.createDb }))

describe('POST /api/admin/orders/auto-dispatch — 발송 시간 창', () => {
  beforeEach(() => {
    vi.resetModules(); vi.clearAllMocks()
    process.env = { ...process.env, PUSH_CRON_SECRET: 'cron-secret' }
    vi.useFakeTimers({ toFake: ['Date'] })
  })
  afterEach(() => vi.useRealTimers())

  it('크론이 창 밖(00:14)에 부르면 0건으로 돌아오고 DB 를 건드리지 않는다', async () => {
    vi.setSystemTime(kst('2026-12-03T00:14:56'))
    const { POST } = await import('../../app/api/admin/orders/auto-dispatch/route')
    const res = await POST(new Request('https://x.test', {
      method: 'POST',
      headers: { Authorization: 'Bearer cron-secret', 'Content-Type': 'application/json' },
      body: JSON.stringify({ businessDate: '2026-12-03' }),
    }) as never)
    const body = await res.json()
    expect(body.dispatched).toBe(0)
    expect(body.message).toContain('02:25')
    expect(m.createDb).not.toHaveBeenCalled()
  })
})
