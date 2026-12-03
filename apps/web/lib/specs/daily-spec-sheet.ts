import type { createAdminClient } from '@/lib/supabase/admin'
import { NO_PRICE_STATUS, displayFor, priceStatusPrintText } from '@/lib/pricing/price-status'
import { loadSpecStatuses } from '@/lib/pricing/price-status-loader'
import { getKstToday } from '@/lib/date-kst'

/**
 * 일일 명세표 한 장에 들어갈 값. 어드민 프린트(app/print/spec)와 문자로 보내는 명세서 링크(app/d/[token])가
 * 같이 쓴다. 예전에는 문자 쪽이 품목·금액만 있는 간단한 목록이라, 거래처가 받는 명세서와 종이 명세표가 달랐다
 * (단가·전일미수금·금일미수금·확정 표시가 없었다, 2026-12-03). 계산은 프린트 화면에 있던 것을 그대로 옮겼다.
 */
export interface DailySpecSheetLine {
  id: string
  qty: number
  unit: string
  unit_price: number
  amount: number
  vat_amount: number
  products: { standard_name: string }
}

export interface DailySpecSheetData {
  businessDate: string
  printDateLabel: string
  printStatus: string | null
  orgName: string
  lines: DailySpecSheetLine[]
  totalAmount: number
  prevOutstanding: number
  outstanding: number
}

export async function loadDailySpecSheet(db: ReturnType<typeof createAdminClient>, specId: string): Promise<DailySpecSheetData | null> {
  const { data: spec } = await db
    .from('daily_specs')
    .select('id, business_date, restaurant_id, restaurants(organizations(name), settlement_cycle)')
    .eq('id', specId)
    .maybeSingle()

  if (!spec) return null

  const restRaw = spec.restaurants as unknown as { organizations: { name: string } | null; settlement_cycle: string } | null
  const orgName = restRaw?.organizations?.name ?? '알 수 없음'
  const settlementCycle = restRaw?.settlement_cycle ?? 'weekly'

  type SpecLine = DailySpecSheetLine
  const { data: rawLines } = await db
    .from('daily_spec_lines')
    .select('id, qty, unit, unit_price, amount, vat_amount, products(standard_name)')
    .eq('daily_spec_id', specId)
  const lines = (rawLines ?? []) as unknown as SpecLine[]

  // totalAmount = 공급가 + 세액 (daily_specs.total_amount 기준과 일치)
  const totalAmount = lines.reduce((s, l) => s + Number(l.amount ?? 0) + Number(l.vat_amount ?? 0), 0)

  // 인쇄된 종이에도 단가가 확정인지 임시인지 찍는다. 이 화면은 사장님·배송 매니저가 업체에 건넬 종이를 뽑는
  // 곳이라 배송앱과 같은 표시 규칙(오래된 미확정도 표시)을 쓴다. 조회가 실패해도 인쇄는 그대로 나온다.
  let printStatus: string | null = null
  try {
    const statuses = await loadSpecStatuses(db, [{ id: spec.id, business_date: spec.business_date, monthly: settlementCycle === 'monthly' }])
    const shown = displayFor(statuses.get(spec.id) ?? NO_PRICE_STATUS, spec.business_date,
      { audience: 'driver', today: getKstToday() })
    printStatus = shown ? priceStatusPrintText(shown) : null
  } catch (e) {
    console.error('[print/spec] 단가 확정 상태 조회 실패', e)
  }

  // 전일미수금 = 미납(outstanding) 정산서에 포함된 spec 중 오늘 이전 날짜 합계
  // 입금 처리 전까지 자동 누적
  let prevOutstanding = 0
  // settlement_cycle에 맞는 period_type의 정산서만 조회 (주간/월간 혼합 방지)
  // 1단계: settlement_cycle과 일치하는 period IDs + 날짜 정보
  const { data: matchingPeriods } = await db
    .from('settlement_periods')
    .select('id, start_date, end_date')
    .eq('period_type', settlementCycle)
  const periodIds = (matchingPeriods ?? []).map((p: { id: string }) => p.id)
  const periodById = new Map(
    (matchingPeriods ?? []).map((p: { id: string; start_date: string; end_date: string }) => [p.id, p])
  )

  // 2단계: 해당 periods의 이 식당 statements
  if (periodIds.length > 0) {
    const { data: matchingStmts } = await db
      .from('sales_statements')
      .select('id, settlement_period_id, total_amount')
      .eq('restaurant_id', spec.restaurant_id)
      .in('settlement_period_id', periodIds)

    const stmtIds = (matchingStmts ?? []).map((s: { id: string }) => s.id)
    const stmtPeriodMap = new Map(
      (matchingStmts ?? []).map((s: { id: string; settlement_period_id: string }) => [s.id, s.settlement_period_id])
    )

    // 3단계: 미납 receivables
    if (stmtIds.length > 0) {
      const { data: outstandingRecvs } = await db
        .from('receivables')
        .select('statement_id, balance')
        .in('statement_id', stmtIds)
        .in('status', ['unpaid', 'partial', 'overdue'])

      // receivable이 있는 statement는 모두 covered (paid 포함) — open period check에서 제외
      const { data: allRecvs } = await db
        .from('receivables')
        .select('statement_id')
        .in('statement_id', stmtIds)
      const coveredStmtIds = new Set<string>(
        (allRecvs ?? []).map((r: { statement_id: string }) => r.statement_id)
      )

      for (const recv of outstandingRecvs ?? []) {
        const r = recv as { statement_id: string; balance: number }
        const periodId = stmtPeriodMap.get(r.statement_id)
        const period = periodId ? periodById.get(periodId) : null
        if (!period) continue
        coveredStmtIds.add(r.statement_id)

        if (period.start_date > spec.business_date) {
          // 아직 시작 안 된 기간 → 건너뜀 (이 spec 날짜보다 미래 기간)
        } else if (period.end_date < spec.business_date) {
          // 이미 끝난 기간 → 실제 미납 잔액 사용 (부분납부 정확히 반영)
          prevOutstanding += Number(r.balance ?? 0)
        } else {
          // 현재 진행중인 기간 → 오늘 이전 spec 금액 합산
          const { data: stmtLines } = await db
            .from('sales_statement_lines')
            .select('source_doc_id, amount')
            .eq('sales_statement_id', r.statement_id)
            .eq('source_doc_type', 'daily_spec')

          const specIdToAmount: Record<string, number> = Object.fromEntries(
            (stmtLines ?? []).map((l: { source_doc_id: string; amount: number }) => [l.source_doc_id, Number(l.amount)])
          )
          const specIds = Object.keys(specIdToAmount)

          // 이 기간의 미수금 잔액(입금 반영됨)에서 오늘 이후 매출을 뺀다.
          // 예전에는 오늘 이전 매출 합계를 그대로 더해서, 이미 받은 입금이 빠지지 않았다(2026-10-05 수원대점 619,250 오표시).
          // 잔액은 정산기간 전체(이월 포함)를 이미 담고 있으므로 이월을 따로 더하지 않는다.
          let fromTodayOn = 0
          if (specIds.length > 0) {
            const { data: todayOnSpecs } = await db
              .from('daily_specs')
              .select('id')
              .in('id', specIds)
              .gte('business_date', spec.business_date)

            fromTodayOn = (todayOnSpecs ?? []).reduce(
              (s: number, ps: { id: string }) => s + (specIdToAmount[ps.id] ?? 0), 0
            )
          }
          prevOutstanding += Math.max(0, Number(r.balance ?? 0) - fromTodayOn)
        }
      }

      // receivable 없는 open 기간 statement도 spec 합산 (receivable 삭제된 경우 대비)
      for (const stmt of matchingStmts ?? []) {
        const s = stmt as { id: string; settlement_period_id: string }
        if (coveredStmtIds.has(s.id)) continue
        const period = periodById.get(s.settlement_period_id)
        if (!period || period.end_date < spec.business_date) continue
        // open 기간 + receivable 없음 → statement_lines에서 직접 합산
        const { data: stmtLines } = await db
          .from('sales_statement_lines')
          .select('source_doc_id, amount')
          .eq('sales_statement_id', s.id)
          .eq('source_doc_type', 'daily_spec')
        const specIdToAmount: Record<string, number> = Object.fromEntries(
          (stmtLines ?? []).map((l: { source_doc_id: string; amount: number }) => [l.source_doc_id, Number(l.amount)])
        )
        const specIds = Object.keys(specIdToAmount)
        if (specIds.length > 0) {
          const { data: prevSpecs } = await db
            .from('daily_specs').select('id')
            .in('id', specIds).lt('business_date', spec.business_date)
          prevOutstanding += (prevSpecs ?? []).reduce(
            (sum: number, ps: { id: string }) => sum + (specIdToAmount[ps.id] ?? 0), 0
          )
        }
      }
    }
  }

  // 정산서가 아직 생성되지 않은 과거 명세서도 미수금에 반영
  // 범위: 현재 + 직전 정산기간 / 납부 추적 불가 → spec 전액을 미수금으로 간주
  // 정산서에 이미 포함된 spec은 제외 → 위 합산과 이중 계산 방지
  {
    const sortedPeriods = (matchingPeriods ?? [])
      .slice()
      .sort((a, b) => (a as { start_date: string }).start_date.localeCompare((b as { start_date: string }).start_date)) as { id: string; start_date: string; end_date: string }[]
    // business_date 시점에 이미 시작된 기간들 (오름차순)
    const priorPeriods = sortedPeriods.filter(p => p.start_date <= spec.business_date)
    let windowStart: string | null = null
    if (priorPeriods.length > 0) {
      const anchor = priorPeriods[priorPeriods.length - 1] // 가장 최근 시작 기간
      if (anchor.end_date >= spec.business_date) {
        // business_date가 anchor 기간 안 → anchor=현재 기간, 그 직전 기간부터 합산
        const prev = priorPeriods[priorPeriods.length - 2]
        windowStart = (prev ?? anchor).start_date
      } else {
        // business_date가 anchor 종료 이후 (이번 기간 record 아직 없음)
        // → anchor=직전 기간, 그 이후 미정산 날짜들=현재 기간으로 보고 anchor 시작부터 합산
        windowStart = anchor.start_date
      }
    }

    if (windowStart) {
      const { data: windowSpecs } = await db
        .from('daily_specs')
        .select('id, total_amount')
        .eq('restaurant_id', spec.restaurant_id)
        .gte('business_date', windowStart)
        .lt('business_date', spec.business_date)

      const candidateSpecs = (windowSpecs ?? []) as { id: string; total_amount: number }[]
      const candidateIds = candidateSpecs.map(s => s.id)

      if (candidateIds.length > 0) {
        // 어떤 정산서에든 포함된(=위에서 합산했거나 납부완료) spec 제외
        const { data: coveredLines } = await db
          .from('sales_statement_lines')
          .select('source_doc_id')
          .eq('source_doc_type', 'daily_spec')
          .in('source_doc_id', candidateIds)
        const coveredIds = new Set(
          (coveredLines ?? []).map((l: { source_doc_id: string }) => l.source_doc_id)
        )

        prevOutstanding += candidateSpecs.reduce(
          (sum, s) => (coveredIds.has(s.id) ? sum : sum + Number(s.total_amount ?? 0)),
          0
        )
      }
    }
  }

  const outstanding = prevOutstanding + totalAmount

  const [, pM, pD] = spec.business_date.split('-')
  const printDateLabel = `${Number(pM)}월 ${Number(pD)}일`

  return {
    businessDate: spec.business_date,
    printDateLabel,
    printStatus,
    orgName,
    lines,
    totalAmount,
    prevOutstanding,
    outstanding,
  }
}
