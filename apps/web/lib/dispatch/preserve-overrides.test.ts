import { describe, expect, it } from 'vitest'

import { matchOverrides, restoreDispatchOverrides, type CapturedOverride } from './preserve-overrides'

const JOB = 'job-insuk'

function ov(partial: Partial<CapturedOverride>): CapturedOverride {
  return { dispatchJobId: JOB, productId: 'p-daepa', unit: 'ea', orderQty: 3, qty: 3, excluded: true, ...partial }
}

describe('matchOverrides', () => {
  it('0 으로 뺀 품목은 발주를 다시 저장해도 계속 빠진다 (12/1 마이웨이 달래)', () => {
    const result = matchOverrides(
      [ov({ productId: 'p-dallae', orderQty: 3, qty: 3, excluded: true })],
      [{ id: 'new-1', productId: 'p-dallae', unit: 'ea', qty: 3 }],
    )
    expect(result).toEqual([{ dispatchJobId: JOB, orderItemId: 'new-1', qty: 3, excluded: true }])
  })

  it('식당이 수량을 바꿔도 0 은 유지한다', () => {
    const result = matchOverrides([ov({ orderQty: 3, excluded: true })], [{ id: 'n', productId: 'p-daepa', unit: 'ea', qty: 5 }])
    expect(result).toEqual([{ dispatchJobId: JOB, orderItemId: 'n', qty: 5, excluded: true }])
  })

  it('숫자로 고친 수량은 발주 수량이 그대로일 때 유지한다', () => {
    const result = matchOverrides([ov({ orderQty: 10, qty: 7, excluded: false })], [{ id: 'n', productId: 'p-daepa', unit: 'ea', qty: 10 }])
    expect(result).toEqual([{ dispatchJobId: JOB, orderItemId: 'n', qty: 7, excluded: false }])
  })

  it('식당이 수량을 바꿨으면 숫자 수정은 버리고 새 발주 수량을 따른다', () => {
    const result = matchOverrides([ov({ orderQty: 10, qty: 7, excluded: false })], [{ id: 'n', productId: 'p-daepa', unit: 'ea', qty: 12 }])
    expect(result).toEqual([])
  })

  it('단위가 바뀌었거나 품목이 빠졌으면 되살리지 않는다', () => {
    expect(matchOverrides([ov({ unit: 'ea' })], [{ id: 'n', productId: 'p-daepa', unit: 'box', qty: 3 }])).toEqual([])
    expect(matchOverrides([ov({})], [{ id: 'n', productId: 'p-other', unit: 'ea', qty: 3 }])).toEqual([])
  })

  it('같은 품목·단위 줄이 둘이면 하나씩 짝짓는다', () => {
    const result = matchOverrides(
      [ov({ excluded: true }), ov({ excluded: true })],
      [{ id: 'a', productId: 'p-daepa', unit: 'ea', qty: 3 }, { id: 'b', productId: 'p-daepa', unit: 'ea', qty: 3 }],
    )
    expect(result.map(r => r.orderItemId)).toEqual(['a', 'b'])
  })
})

// supabase 체인을 흉내 내는 최소 가짜. 실행된 update/insert 를 기록한다.
function fakeDb(tables: { order_items: any[]; dispatch_job_items: any[] }) {
  const calls: { op: string; table: string; payload: any; id?: string }[] = []
  return {
    calls,
    from(table: 'order_items' | 'dispatch_job_items') {
      const q: any = {
        _filters: [] as ((r: any) => boolean)[],
        select() { return q },
        eq(col: string, val: any) { q._filters.push((r: any) => r[col] === val); return q },
        in(col: string, vals: any[]) { q._filters.push((r: any) => vals.includes(r[col])); return q },
        then(resolve: any) { resolve({ data: tables[table].filter(r => q._filters.every((f: any) => f(r))), error: null }) },
        update(payload: any) {
          return { eq: (_c: string, id: string) => { calls.push({ op: 'update', table, payload, id }); return Promise.resolve({ error: null }) } }
        },
        insert(payload: any) { calls.push({ op: 'insert', table, payload }); return Promise.resolve({ error: null }) },
      }
      return q
    },
  }
}

describe('restoreDispatchOverrides', () => {
  it('sync 가 새로 만든 줄에 0 을 다시 입힌다', async () => {
    const db = fakeDb({
      order_items: [{ id: 'new-1', order_id: 'o1', product_id: 'p-daepa', unit: 'ea', qty: 3 }],
      dispatch_job_items: [{ id: 'ji-1', dispatch_job_id: JOB, order_item_id: 'new-1' }],
    })
    const n = await restoreDispatchOverrides(db, [ov({})], 'o1')
    expect(n).toBe(1)
    expect(db.calls).toEqual([{ op: 'update', table: 'dispatch_job_items', id: 'ji-1', payload: { qty: 3, qty_overridden: true, is_excluded: true } }])
  })

  it('줄이 아직 없으면 원래 job 에 만든다', async () => {
    const db = fakeDb({
      order_items: [{ id: 'new-1', order_id: 'o1', product_id: 'p-daepa', unit: 'ea', qty: 3 }],
      dispatch_job_items: [],
    })
    await restoreDispatchOverrides(db, [ov({})], 'o1')
    expect(db.calls[0]).toMatchObject({ op: 'insert', payload: { dispatch_job_id: JOB, order_item_id: 'new-1', is_excluded: true } })
  })

  it('새 품목이 다른 공급처 job 으로 갔으면 예전 공급처에 줄을 만들지 않는다', async () => {
    const db = fakeDb({
      order_items: [{ id: 'new-1', order_id: 'o1', product_id: 'p-daepa', unit: 'ea', qty: 3 }],
      dispatch_job_items: [{ id: 'ji-x', dispatch_job_id: 'job-other', order_item_id: 'new-1' }],
    })
    const n = await restoreDispatchOverrides(db, [ov({})], 'o1')
    expect(n).toBe(0)
    expect(db.calls).toEqual([])
  })
})
