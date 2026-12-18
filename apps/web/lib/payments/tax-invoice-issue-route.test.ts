import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fakeDb } from '@/lib/testing/fake-db'

const m = vi.hoisted(() => ({ session: vi.fn(), registerAndIssue: vi.fn(), getInfo: vi.fn() }))
vi.mock('@/lib/admin-member-user', () => ({ getAdminSession: m.session }))
vi.mock('@/lib/popbill/taxinvoice', () => ({ registerAndIssue: m.registerAndIssue, getInfo: m.getInfo, TAXINVOICE_SCOPES: ['110'] }))
vi.mock('@/lib/popbill/config', () => ({ loadPopbillConfig: () => ({ environment: 'test', corpNum: '1234567890', apiBase: 'https://x', linkId: 'l', secretKey: 's', serviceId: 'POPBILL_TEST', authUrl: 'https://a' }) }))
vi.mock('@/lib/popbill/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/popbill/client')>()
  return { ...actual, PopbillClient: class { constructor() {} } }
})

const OLD_ENV = process.env
async function post(db: unknown, body: unknown) {
  m.session.mockResolvedValue({ user: { id: 'admin-1' }, db })
  const { POST } = await import('../../app/api/admin/finance/tax-invoices/issue/route')
  return POST(new Request('https://x.test', { method: 'POST', body: JSON.stringify(body) }) as never)
}

const restaurantRow = (over: Record<string, unknown> = {}) => ({
  id: 'r1', biz_no: '1112223334', organization_id: 'org1', organizations: { name: '할매솥뚜껑삼겹살 별내점' }, ...over,
})
// 공급받는자 대표자성명은 회원 수정 화면의 "대표자"(contacts.name, is_primary) 를 쓴다.
const contactRow = { organization_id: 'org1', is_primary: true, name: '홍길동' }

// 과세/면세는 품목(products.taxable_flag) 기준으로 나뉜다.
const TAXABLE = { id: 'pt', taxable_flag: true }
const EXEMPT = { id: 'pe', taxable_flag: false }
const specRows = [{ id: 'sp1' }]
const taxableLine = (amount: number, vat: number) => ({ daily_spec_id: 'sp1', product_id: 'pt', amount, vat_amount: vat })
const exemptLine = (amount: number) => ({ daily_spec_id: 'sp1', product_id: 'pe', amount, vat_amount: 0 })

describe('POST /api/admin/finance/tax-invoices/issue', () => {
  beforeEach(() => {
    vi.resetModules(); vi.clearAllMocks()
    process.env = { ...OLD_ENV, TAX_INVOICE_ISSUE_ENABLED: 'true' }
    m.registerAndIssue.mockResolvedValue({ ntsconfirmNum: 'nts-1' })
  })

  it('기능이 꺼져 있으면(기본값) 403 — DB 를 건드리지 않는다', async () => {
    process.env.TAX_INVOICE_ISSUE_ENABLED = 'false'
    const f = fakeDb({})
    const res = await post(f.db, { restaurantId: 'r1', month: '2026-09' })
    expect(res.status).toBe(403)
    expect(f.writes).toHaveLength(0)
  })

  it('필수 값이 없으면 400', async () => {
    const f = fakeDb({})
    expect((await post(f.db, { restaurantId: 'r1' })).status).toBe(400)
    expect((await post(f.db, { month: '2026-09' })).status).toBe(400)
  })

  it('month 형식이 아니면 400', async () => {
    const f = fakeDb({})
    expect((await post(f.db, { restaurantId: 'r1', month: '2026/09' })).status).toBe(400)
  })

  it('관리자가 아니면 403', async () => {
    m.session.mockResolvedValue(null)
    const { POST } = await import('../../app/api/admin/finance/tax-invoices/issue/route')
    const res = await POST(new Request('https://x.test', { method: 'POST', body: JSON.stringify({ restaurantId: 'r1', month: '2026-09' }) }) as never)
    expect(res.status).toBe(403)
  })

  it('업체를 찾을 수 없으면 404', async () => {
    const f = fakeDb({ tax_invoices: [], restaurants: [] })
    const res = await post(f.db, { restaurantId: 'r1', month: '2026-09' })
    expect(res.status).toBe(404)
  })

  it('사업자번호가 없으면 400 — 팝빌을 부르지 않는다', async () => {
    const f = fakeDb({ tax_invoices: [], restaurants: [restaurantRow({ biz_no: null })] })
    const res = await post(f.db, { restaurantId: 'r1', month: '2026-09' })
    expect(res.status).toBe(400)
    expect(m.registerAndIssue).not.toHaveBeenCalled()
  })

  it('이 달에 거래 내역이 없으면 404', async () => {
    const f = fakeDb({ tax_invoices: [], restaurants: [restaurantRow()], contacts: [contactRow], daily_specs: [], daily_spec_lines: [], products: [] })
    const res = await post(f.db, { restaurantId: 'r1', month: '2026-09' })
    expect(res.status).toBe(404)
  })

  it('이미 발행됐으면(과세 status=issued) 다시 부르지 않고 기존 결과로 성공 응답', async () => {
    const f = fakeDb({
      tax_invoices: [{ id: 'tx1', tax_type: '과세', status: 'issued', nts_confirm_num: 'nts-old' }],
      restaurants: [restaurantRow()], contacts: [contactRow],
      daily_specs: specRows, daily_spec_lines: [taxableLine(100000, 10000)], products: [TAXABLE],
    })
    const res = await post(f.db, { restaurantId: 'r1', month: '2026-09' })
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ success: true, ntsConfirmNum: 'nts-old' })
    expect(m.registerAndIssue).not.toHaveBeenCalled()
  })

  it('결과 불명(status=unknown)으로 남아 있으면 409 — 자동 재시도하지 않는다(조회로 먼저 확인)', async () => {
    const f = fakeDb({
      tax_invoices: [{ id: 'tx1', tax_type: '과세', status: 'unknown', nts_confirm_num: null }],
      restaurants: [restaurantRow()], contacts: [contactRow],
      daily_specs: specRows, daily_spec_lines: [taxableLine(100000, 10000)], products: [TAXABLE],
    })
    const res = await post(f.db, { restaurantId: 'r1', month: '2026-09' })
    expect(res.status).toBe(409)
    expect(m.registerAndIssue).not.toHaveBeenCalled()
  })

  it('★ 과세 품목만 있는 달: 그 달 공급가·세액을 더해 한 장을 발행하고 tax_invoices 에 기록한다(작성일자=말일)', async () => {
    const f = fakeDb({
      tax_invoices: [], restaurants: [restaurantRow()], contacts: [contactRow],
      daily_specs: [{ id: 'sp1' }, { id: 'sp2' }],
      daily_spec_lines: [
        { daily_spec_id: 'sp1', product_id: 'pt', amount: 55000, vat_amount: 5500 },
        { daily_spec_id: 'sp2', product_id: 'pt', amount: 45000, vat_amount: 4500 },
      ],
      products: [TAXABLE],
    })
    const res = await post(f.db, { restaurantId: 'r1', month: '2026-09' })
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ success: true, ntsConfirmNum: 'nts-1' })

    expect(m.registerAndIssue).toHaveBeenCalledTimes(1)
    const payload = m.registerAndIssue.mock.calls[0][1]
    expect(payload).toMatchObject({
      writeDate: '20260930', taxType: '과세', taxTotal: '10000', supplyCostTotal: '100000', totalAmount: '110000',
      invoiceeCorpNum: '1112223334', invoiceeCorpName: '할매솥뚜껑삼겹살 별내점', invoiceeCEOName: '홍길동',
    })

    const w = f.writes.find(w => w.table === 'tax_invoices' && w.op === 'upsert')!
    expect(w.payload).toMatchObject({
      restaurant_id: 'r1', invoice_month: '2026-09-01', tax_type: '과세', status: 'issued',
      supply_cost_total: 100000, tax_total: 10000, total_amount: 110000, nts_confirm_num: 'nts-1', created_by: 'admin-1',
    })
  })

  it('작성일자를 주면 말일 대신 그 날짜로 발행한다', async () => {
    vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(new Date('2026-11-20T03:00:00Z'))
    try {
      const f = fakeDb({
        tax_invoices: [], restaurants: [restaurantRow()], contacts: [contactRow],
        daily_specs: specRows, daily_spec_lines: [exemptLine(562000)], products: [EXEMPT],
      })
      const res = await post(f.db, { restaurantId: 'r1', month: '2026-10', writeDate: '2026-11-20' })
      expect(res.status).toBe(200)
      expect(m.registerAndIssue.mock.calls[0][1]).toMatchObject({ writeDate: '20261120' })
    } finally { vi.useRealTimers() }
  })

  it('작성일자가 그 달 1일보다 이르거나 오늘보다 늦으면 400 — 팝빌을 부르지 않는다', async () => {
    vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(new Date('2026-11-20T03:00:00Z'))
    try {
      const f = fakeDb({ tax_invoices: [], restaurants: [restaurantRow()], contacts: [contactRow] })
      expect((await post(f.db, { restaurantId: 'r1', month: '2026-10', writeDate: '2026-09-30' })).status).toBe(400)
      expect((await post(f.db, { restaurantId: 'r1', month: '2026-10', writeDate: '2026-11-21' })).status).toBe(400)
      expect((await post(f.db, { restaurantId: 'r1', month: '2026-10', writeDate: '2026/11/20' })).status).toBe(400)
      expect(m.registerAndIssue).not.toHaveBeenCalled()
    } finally { vi.useRealTimers() }
  })

  it('업체에 계산서 이메일이 있으면 팝빌 invoiceeEmail1 로 넘긴다', async () => {
    const f = fakeDb({
      tax_invoices: [], restaurants: [restaurantRow({ tax_invoice_email: ' tax@shop.com ' })], contacts: [contactRow],
      daily_specs: specRows, daily_spec_lines: [exemptLine(562000)], products: [EXEMPT],
    })
    const res = await post(f.db, { restaurantId: 'r1', month: '2026-10' })
    expect(res.status).toBe(200)
    expect(m.registerAndIssue.mock.calls[0][1]).toMatchObject({ taxType: '면세', invoiceeEmail1: 'tax@shop.com' })
  })

  it('★ 즉시발행 응답에 승인번호가 비어 있으면 조회(getInfo)로 한 번 더 받는다(2026-10-07 바닷가아구찜에서 확인)', async () => {
    const f = fakeDb({
      tax_invoices: [], restaurants: [restaurantRow()], contacts: [contactRow],
      daily_specs: specRows, daily_spec_lines: [taxableLine(10000, 1000)], products: [TAXABLE],
    })
    m.registerAndIssue.mockResolvedValue({})
    m.getInfo.mockResolvedValue({ ntsconfirmNum: 'nts-from-getinfo' })
    const res = await post(f.db, { restaurantId: 'r1', month: '2026-09' })
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ success: true, ntsConfirmNum: 'nts-from-getinfo' })
    expect(m.getInfo).toHaveBeenCalledWith(expect.anything(), { keyType: 'SELL', mgtKey: expect.any(String) })
    const w = f.writes.find(w => w.table === 'tax_invoices' && w.op === 'upsert')!
    expect(w.payload).toMatchObject({ nts_confirm_num: 'nts-from-getinfo' })
  })

  it('★ 과세와 면세가 섞이면 과세 장과 면세 장을 따로 발행한다', async () => {
    const f = fakeDb({
      tax_invoices: [], restaurants: [restaurantRow()], contacts: [contactRow],
      daily_specs: specRows,
      daily_spec_lines: [taxableLine(50000, 5000), exemptLine(1000000)],
      products: [TAXABLE, EXEMPT],
    })
    const res = await post(f.db, { restaurantId: 'r1', month: '2026-09' })
    expect(res.status).toBe(200)
    expect(m.registerAndIssue).toHaveBeenCalledTimes(2)
    const first = m.registerAndIssue.mock.calls[0][1]
    const second = m.registerAndIssue.mock.calls[1][1]
    expect(first).toMatchObject({ taxType: '과세', taxTotal: '5000', supplyCostTotal: '50000' })
    expect(second).toMatchObject({ taxType: '면세', taxTotal: '0', supplyCostTotal: '1000000' })
    const types = f.writes.filter(w => w.table === 'tax_invoices' && w.op === 'upsert').map(w => (w.payload as { tax_type: string }).tax_type)
    expect(types).toEqual(['과세', '면세'])
  })

  it('★ 과세 품목인데 세액이 0 이어도 면세로 나가지 않는다(taxType 을 품목 기준으로 명시)', async () => {
    const f = fakeDb({
      tax_invoices: [], restaurants: [restaurantRow()], contacts: [contactRow],
      daily_specs: specRows, daily_spec_lines: [taxableLine(10000, 0)], products: [TAXABLE],
    })
    await post(f.db, { restaurantId: 'r1', month: '2026-09' })
    expect(m.registerAndIssue.mock.calls[0][1]).toMatchObject({ taxType: '과세' })
  })

  it('공급받는자 대표자성명이 없으면 400 — 팝빌을 부르지 않는다(운영 팝빌은 500 으로 거절해 결과불명으로 잠김)', async () => {
    const f = fakeDb({
      tax_invoices: [], restaurants: [restaurantRow()], contacts: [],
      daily_specs: specRows, daily_spec_lines: [taxableLine(10000, 1000)], products: [TAXABLE],
    })
    const res = await post(f.db, { restaurantId: 'r1', month: '2026-09' })
    expect(res.status).toBe(400)
    expect(m.registerAndIssue).not.toHaveBeenCalled()
    expect(f.writes).toHaveLength(0)
  })

  it('팝빌이 거절하면(rejected) 400 이고 tax_invoices 에 rejected 로 남는다', async () => {
    const { PopbillError } = await import('@/lib/popbill/client')
    m.registerAndIssue.mockRejectedValue(new PopbillError('사업자번호 오류', 400, 'E001', 'rejected'))
    const f = fakeDb({
      tax_invoices: [], restaurants: [restaurantRow()], contacts: [contactRow],
      daily_specs: specRows, daily_spec_lines: [taxableLine(10000, 1000)], products: [TAXABLE],
    })
    const res = await post(f.db, { restaurantId: 'r1', month: '2026-09' })
    expect(res.status).toBe(400)
    const w = f.writes.find(w => w.table === 'tax_invoices' && w.op === 'upsert')!
    expect(w.payload).toMatchObject({ tax_type: '과세', status: 'rejected' })
  })

  it('결과가 불명(unknown, 예: 네트워크 오류)이면 502 이고 tax_invoices 에 unknown 으로 남는다 — 이후 재시도는 막힌다', async () => {
    const { PopbillError } = await import('@/lib/popbill/client')
    m.registerAndIssue.mockRejectedValue(new PopbillError('시간 초과', null, null, 'unknown'))
    const f = fakeDb({
      tax_invoices: [], restaurants: [restaurantRow()], contacts: [contactRow],
      daily_specs: specRows, daily_spec_lines: [taxableLine(10000, 1000)], products: [TAXABLE],
    })
    const res = await post(f.db, { restaurantId: 'r1', month: '2026-09' })
    expect(res.status).toBe(502)
    const w = f.writes.find(w => w.table === 'tax_invoices' && w.op === 'upsert')!
    expect(w.payload).toMatchObject({ tax_type: '과세', status: 'unknown' })
  })
  describe('이전 달 합산 발행(includeMonths) — 2026-12-10 찬란한 아구 강남·공덕', () => {
    const specs3 = [
      { id: 's9', business_date: '2026-09-15' },
      { id: 's10', business_date: '2026-10-15' },
      { id: 's11', business_date: '2026-11-15' },
    ]
    const ex = (spec: string, amount: number) => ({ daily_spec_id: spec, product_id: 'pe', amount, vat_amount: 0 })

    it('★ 9·10·11월을 11월 계산서 한 장에 합산하고, 달별 금액을 품목 줄로 넣는다', async () => {
      const f = fakeDb({
        tax_invoices: [], restaurants: [restaurantRow()], contacts: [contactRow],
        daily_specs: specs3,
        daily_spec_lines: [ex('s9', 4785000), ex('s10', 4512500), ex('s11', 3000000), ex('s11', 972000)],
        products: [EXEMPT],
      })
      const res = await post(f.db, { restaurantId: 'r1', month: '2026-11', includeMonths: ['2026-10', '2026-09'] })
      expect(res.status).toBe(200)
      expect(m.registerAndIssue).toHaveBeenCalledTimes(1)
      const payload = m.registerAndIssue.mock.calls[0][1]
      expect(payload).toMatchObject({
        writeDate: '20261130', taxType: '면세', supplyCostTotal: '13269500', taxTotal: '0', totalAmount: '13269500',
      })
      expect(payload.detailList).toEqual([
        { serialNum: 1, purchaseDT: '20261130', itemName: '2026년 9월분 식자재', supplyCost: '4785000', tax: '0' },
        { serialNum: 2, purchaseDT: '20261130', itemName: '2026년 10월분 식자재', supplyCost: '4512500', tax: '0' },
        { serialNum: 3, purchaseDT: '20261130', itemName: '2026년 11월분 식자재', supplyCost: '3972000', tax: '0' },
      ])
      const ups = f.writes.filter(w => w.table === 'tax_invoices' && w.op === 'upsert').map(w => w.payload as Record<string, unknown>)
      expect(ups.map(u => [u.invoice_month, u.status, u.total_amount, u.nts_confirm_num])).toEqual([
        ['2026-11-01', 'issued', 13269500, 'nts-1'],
        ['2026-09-01', 'issued', 4785000, 'nts-1'],
        ['2026-10-01', 'issued', 4512500, 'nts-1'],
      ])
      expect(new Set(ups.map(u => u.mgt_key)).size).toBe(3)
    })

    it('합산할 달에 이미 발행된 계산서가 있으면 409 — 팝빌을 부르지 않는다', async () => {
      const f = fakeDb({
        tax_invoices: [{ id: 't9', invoice_month: '2026-09-01', tax_type: '면세', status: 'issued', nts_confirm_num: 'x' }],
        restaurants: [restaurantRow()], contacts: [contactRow],
        daily_specs: specs3, daily_spec_lines: [ex('s9', 1000), ex('s11', 1000)], products: [EXEMPT],
      })
      const res = await post(f.db, { restaurantId: 'r1', month: '2026-11', includeMonths: ['2026-09'] })
      expect(res.status).toBe(409)
      expect(m.registerAndIssue).not.toHaveBeenCalled()
    })

    it('합산할 달이 이 달 이후이거나 형식이 틀리면 400', async () => {
      const f = fakeDb({})
      expect((await post(f.db, { restaurantId: 'r1', month: '2026-11', includeMonths: ['2026-11'] })).status).toBe(400)
      expect((await post(f.db, { restaurantId: 'r1', month: '2026-11', includeMonths: ['2026/09'] })).status).toBe(400)
      expect((await post(f.db, { restaurantId: 'r1', month: '2026-11', includeMonths: '2026-09' })).status).toBe(400)
      expect(m.registerAndIssue).not.toHaveBeenCalled()
    })
  })

  describe('기간 지정 발행(fromDate~toDate) — 2026-12-18 베테랑 매달 20일 전후 발행', () => {
    const specsR = [
      { id: 'n2', business_date: '2026-11-02' },
      { id: 'n28', business_date: '2026-11-28' },
      { id: 'd18', business_date: '2026-12-18' },
    ]
    const ex = (spec: string, amount: number) => ({ daily_spec_id: spec, product_id: 'pe', amount, vat_amount: 0 })
    const now = () => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(new Date('2026-12-18T03:00:00Z')) }

    it('★ 11/1~12/18 을 12월 키로 한 장 발행하고, 기간을 남기며, 통째로 덮은 11월은 합산으로 기록한다', async () => {
      now()
      try {
        const f = fakeDb({
          tax_invoices: [], restaurants: [restaurantRow()], contacts: [contactRow],
          daily_specs: specsR, daily_spec_lines: [ex('n2', 150000), ex('n28', 969500), ex('d18', 705500)], products: [EXEMPT],
        })
        const res = await post(f.db, { restaurantId: 'r1', month: '2026-12', fromDate: '2026-11-01', toDate: '2026-12-18', writeDate: '2026-12-18' })
        expect(res.status).toBe(200)
        const payload = m.registerAndIssue.mock.calls[0][1]
        expect(payload).toMatchObject({ writeDate: '20261218', taxType: '면세', supplyCostTotal: '1825000', totalAmount: '1825000' })
        expect(payload.detailList).toEqual([
          { serialNum: 1, purchaseDT: '20261218', itemName: '11/1~12/18 식자재', supplyCost: '1825000', tax: '0' },
        ])
        const ups = f.writes.filter(w => w.table === 'tax_invoices' && w.op === 'upsert').map(w => w.payload as Record<string, unknown>)
        expect(ups.map(u => [u.invoice_month, u.total_amount, u.period_start, u.period_end, u.nts_confirm_num])).toEqual([
          ['2026-12-01', 1825000, '2026-11-01', '2026-12-18', 'nts-1'],
          ['2026-11-01', 1119500, '2026-11-01', '2026-11-30', 'nts-1'],
        ])
      } finally { vi.useRealTimers() }
    })

    it('작성일자를 안 주면 toDate 로 쓴다', async () => {
      now()
      try {
        const f = fakeDb({
          tax_invoices: [], restaurants: [restaurantRow()], contacts: [contactRow],
          daily_specs: specsR, daily_spec_lines: [ex('d18', 1000)], products: [EXEMPT],
        })
        await post(f.db, { restaurantId: 'r1', month: '2026-12', fromDate: '2026-12-01', toDate: '2026-12-18' })
        expect(m.registerAndIssue.mock.calls[0][1]).toMatchObject({ writeDate: '20261218' })
      } finally { vi.useRealTimers() }
    })

    it('★ 이미 발행된 기간과 겹치면 409 — 다음 회차(12/19~1/20)는 지난 회차(11/1~12/18)와 안 겹쳐 통과', async () => {
      vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(new Date('2027-01-20T03:00:00Z'))
      try {
        const prior = [
          { invoice_month: '2026-12-01', tax_type: '면세', status: 'issued', period_start: '2026-11-01', period_end: '2026-12-18' },
          { invoice_month: '2026-11-01', tax_type: '면세', status: 'issued', period_start: '2026-11-01', period_end: '2026-11-30' },
        ]
        const ok = fakeDb({ tax_invoices: prior, restaurants: [restaurantRow()], contacts: [contactRow],
          daily_specs: [{ id: 'j', business_date: '2027-01-05' }], daily_spec_lines: [ex('j', 1000)], products: [EXEMPT] })
        expect((await post(ok.db, { restaurantId: 'r1', month: '2027-01', fromDate: '2026-12-19', toDate: '2027-01-20' })).status).toBe(200)
        m.registerAndIssue.mockClear()
        const bad = fakeDb({ tax_invoices: prior, restaurants: [restaurantRow()], contacts: [contactRow],
          daily_specs: [{ id: 'j', business_date: '2027-01-05' }], daily_spec_lines: [ex('j', 1000)], products: [EXEMPT] })
        expect((await post(bad.db, { restaurantId: 'r1', month: '2027-01', fromDate: '2026-12-18', toDate: '2027-01-20' })).status).toBe(409)
        expect(m.registerAndIssue).not.toHaveBeenCalled()
      } finally { vi.useRealTimers() }
    })

    it('기간이 틀리면 400(순서·형식·toDate 가 month 밖·includeMonths 와 함께)', async () => {
      const f = fakeDb({})
      expect((await post(f.db, { restaurantId: 'r1', month: '2026-12', fromDate: '2026-12-18', toDate: '2026-12-01' })).status).toBe(400)
      expect((await post(f.db, { restaurantId: 'r1', month: '2026-12', fromDate: '2026-11-01' })).status).toBe(400)
      expect((await post(f.db, { restaurantId: 'r1', month: '2026-12', fromDate: '2026-11-01', toDate: '2027-01-02' })).status).toBe(400)
      expect((await post(f.db, { restaurantId: 'r1', month: '2026-12', fromDate: '2026/11/01', toDate: '2026-12-18' })).status).toBe(400)
      expect((await post(f.db, { restaurantId: 'r1', month: '2026-12', fromDate: '2026-11-01', toDate: '2026-12-18', includeMonths: ['2026-11'] })).status).toBe(400)
      expect(m.registerAndIssue).not.toHaveBeenCalled()
    })
  })
})
