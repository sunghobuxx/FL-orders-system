import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fakeDb } from '@/lib/testing/fake-db'

const m = vi.hoisted(() => ({ session: vi.fn(), createDb: vi.fn(), sendSms: vi.fn() }))
vi.mock('@/lib/admin-member-user', () => ({ getAdminSession: m.session }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: m.createDb }))
vi.mock('@/lib/messaging/kakao', () => ({ sendSms: m.sendSms }))
vi.mock('@/lib/admin-notices', () => ({ hasNoticeAdminAccess: () => true }))

async function post(id = 'n1') {
  const { POST } = await import('../../app/api/admin/notices/[id]/send-sms/route')
  return POST(new Request('https://x.test', { method: 'POST' }) as never, { params: Promise.resolve({ id }) })
}

describe('POST /api/admin/notices/[id]/send-sms — 발송 기록', () => {
  beforeEach(() => { vi.resetModules(); vi.clearAllMocks() })

  it('★ 공지 문자 발송 결과를 업체별로 sms_send_logs 에 남긴다', async () => {
    m.session.mockResolvedValue({ user: { id: 'admin-1' } })
    const f = fakeDb({
      memberships: [{ role: 'admin' }],
      notices: [{ id: 'n1', title: '신정 휴무', body: '1/1 배송 없습니다' }],
      organizations: [{ id: 'org-1', name: '식당A' }],
      contacts: [{ organization_id: 'org-1', name: '대표', phone: '010-1234-5678', is_primary: true }],
    })
    m.createDb.mockReturnValue(f.db)
    m.sendSms.mockResolvedValue({ success: true, externalId: 'G9' })

    const res = await post()
    expect(res.status).toBe(200)
    const inserts = f.writes.filter(w => w.table === 'sms_send_logs' && w.op === 'insert')
    expect(inserts).toHaveLength(1)
    expect(inserts[0].payload).toEqual([
      expect.objectContaining({
        source: 'notice', notice_id: 'n1', organization_id: 'org-1', organization_name: '식당A', phone: '01012345678',
        message: '[프루트라이프]\n신정 휴무\n\n1/1 배송 없습니다', success: true, external_id: 'G9', sent_by: 'admin-1',
      }),
    ])
  })
})
