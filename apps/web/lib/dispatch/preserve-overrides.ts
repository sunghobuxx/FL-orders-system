/**
 * 발주를 다시 저장해도 «공급처별 발주 내역» 에서 손으로 고친 문자 수량이 남게 한다.
 *
 * 발주 저장 API 는 order_items 를 전부 지우고 새로 넣는다. 그 전에 dispatch_job_items 를
 * order_item_id 로 지우므로 qty_overridden / is_excluded 가 함께 사라지고,
 * refreshDispatchJobItems 가 새 줄을 발주 수량으로 다시 만든다.
 * 그래서 사장님이 0 으로 뺀 품목이 02:30 문자에 원래 수량으로 나가 이중발주가 됐다.
 * (2026-12-01 인숙이네: 01:56 수정 → 02:01 고강점·02:05 마이웨이 발주 재저장 → 7건 소멸)
 *
 * 지우기 전에 captureDispatchOverrides 로 떠 두고, 새 품목을 넣은 뒤
 * restoreDispatchOverrides 로 같은 job · 같은 품목 · 같은 단위의 새 줄에 다시 입힌다.
 *
 * 규칙
 * - 0(문자에서 뺌)은 식당이 수량을 바꿔도 계속 뺀다. 다른 곳에서 사기로 한 결정이기 때문이다.
 * - 숫자로 고친 수량은 발주 수량이 그대로일 때만 유지한다. 식당이 수량을 바꿨으면
 *   예전에 고친 숫자는 근거가 사라졌으므로 새 발주 수량을 따른다.
 * - 단위가 바뀌었거나 품목이 빠졌으면 대응하는 줄이 없으므로 버린다.
 */

export interface CapturedOverride {
  dispatchJobId: string
  productId: string
  unit: string
  /** 수정 당시의 발주 수량 */
  orderQty: number
  /** 문자에 나갈 수량 (뺀 줄은 원래 수량이 남아 있다 — qty 체크 제약이 0 을 막는다) */
  qty: number
  excluded: boolean
}

export interface NewOrderItem {
  id: string
  productId: string
  unit: string
  qty: number
}

export interface OverrideRestore {
  dispatchJobId: string
  orderItemId: string
  qty: number
  excluded: boolean
}

/** 떠 둔 수정값을 새 품목에 대응시킨다. 같은 품목·단위가 여러 줄이면 앞에서부터 하나씩 짝짓는다. */
export function matchOverrides(captured: CapturedOverride[], newItems: NewOrderItem[]): OverrideRestore[] {
  const used = new Set<string>()
  const result: OverrideRestore[] = []
  for (const ov of captured) {
    const item = newItems.find(i => !used.has(i.id) && i.productId === ov.productId && i.unit === ov.unit)
    if (!item) continue
    if (ov.excluded) {
      used.add(item.id)
      result.push({ dispatchJobId: ov.dispatchJobId, orderItemId: item.id, qty: item.qty > 0 ? item.qty : ov.qty, excluded: true })
      continue
    }
    if (Number(item.qty) !== Number(ov.orderQty)) continue
    used.add(item.id)
    result.push({ dispatchJobId: ov.dispatchJobId, orderItemId: item.id, qty: ov.qty, excluded: false })
  }
  return result
}

/** order_items 를 지우기 전에 부른다. 손으로 고친 줄만 떠 둔다. */
export async function captureDispatchOverrides(adminDb: any, orderItemIds: string[]): Promise<CapturedOverride[]> {
  if (!orderItemIds.length) return []
  const { data, error } = await adminDb
    .from('dispatch_job_items')
    .select('dispatch_job_id, qty, is_excluded, order_items(product_id, unit, qty)')
    .in('order_item_id', orderItemIds)
    .eq('qty_overridden', true)
  if (error) throw error
  return (data ?? [])
    .filter((row: any) => row.order_items)
    .map((row: any) => ({
      dispatchJobId: row.dispatch_job_id,
      productId: row.order_items.product_id,
      unit: row.order_items.unit ?? '',
      orderQty: Number(row.order_items.qty),
      qty: Number(row.qty),
      excluded: Boolean(row.is_excluded),
    }))
}

/**
 * 새 품목을 넣고 refreshDispatchJobItems 까지 끝난 뒤에 부른다.
 * 새 줄이 이미 있으면 고치고, 없으면(배치가 아직 확정 전이라 sync 가 안 넣은 경우 등) 만든다.
 * 돌려준 값은 되살린 줄 수다.
 */
export async function restoreDispatchOverrides(adminDb: any, captured: CapturedOverride[], orderId: string): Promise<number> {
  if (!captured.length) return 0
  const { data: items, error: readError } = await adminDb
    .from('order_items').select('id, product_id, unit, qty').eq('order_id', orderId)
  if (readError) throw readError

  const restores = matchOverrides(captured, (items ?? []).map((i: any) => ({
    id: i.id, productId: i.product_id, unit: i.unit ?? '', qty: Number(i.qty),
  })))
  if (!restores.length) return 0

  const { data: existing, error: existingError } = await adminDb
    .from('dispatch_job_items')
    .select('id, dispatch_job_id, order_item_id')
    .in('order_item_id', restores.map(r => r.orderItemId))
  if (existingError) throw existingError
  const existingByKey = new Map<string, string>(
    (existing ?? []).map((row: any) => [`${row.dispatch_job_id}:${row.order_item_id}`, row.id]),
  )
  const itemsWithAnyRow = new Set<string>((existing ?? []).map((row: any) => row.order_item_id))

  let restored = 0
  for (const r of restores) {
    const patch = { qty: r.qty, qty_overridden: true, is_excluded: r.excluded }
    const rowId = existingByKey.get(`${r.dispatchJobId}:${r.orderItemId}`)
    // 새 품목이 다른 공급처 job 으로 갔으면 예전 공급처에 줄을 또 만들지 않는다 (만들면 두 곳에 발주가 나간다).
    if (!rowId && itemsWithAnyRow.has(r.orderItemId)) continue
    const { error } = rowId
      ? await adminDb.from('dispatch_job_items').update(patch).eq('id', rowId)
      : await adminDb.from('dispatch_job_items').insert({ dispatch_job_id: r.dispatchJobId, order_item_id: r.orderItemId, ...patch })
    if (error) throw error
    restored++
  }
  return restored
}
