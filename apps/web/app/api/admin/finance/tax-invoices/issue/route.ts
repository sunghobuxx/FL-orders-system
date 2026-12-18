export const runtime = 'edge'

import { NextResponse } from 'next/server'
import { getAdminSession } from '@/lib/admin-member-user'
import { loadPopbillConfig } from '@/lib/popbill/config'
import { PopbillClient, PopbillError } from '@/lib/popbill/client'
import { registerAndIssue, getInfo } from '@/lib/popbill/taxinvoice'
import { buildTaxinvoicePayload, generateMgtKey } from '@/lib/payments/tax-invoice'
import { monthRange } from '@/lib/payments/tax-invoice-month'
import { splitTaxByTaxability } from '@/lib/payments/tax-invoice-split'

/**
 * 세금계산서 발행(2단계). 업체 1곳의 달력상 한 달(1일~말일)을 등록+즉시발행(RegistIssue)한다.
 *
 * **정산기간이 아니라 달력상 월 단위다**(2026-09-30 정정) — 정산주기가 주/일인 업체(45/61)는 정산기간이
 * 한 달과 안 맞아, 정산기간 단위로는 "이번 달치 한 번에" 발행이 안 됐다. 한국 실무의 월합계세금계산서
 * (작성일자=말일, 익월 10일까지 발행)를 따르려면 정산주기와 무관하게 달력상 월로 집계해야 한다.
 * 그 달의 daily_specs(총액·부가세, 이미 splitVat 으로 나뉜 ground truth 값)를 restaurant_id·business_date
 * 로 직접 더한다 — 정산서·정산기간을 거치지 않는다(daily_specs 는 overwrite-in-place 라 날짜로 바로
 * 조회해도 중복·고아 행 걱정이 없다).
 *
 * 공급받는자 대표자성명은 별도 컬럼을 만들지 않는다 — 회원 수정 화면의 "대표자"(contacts.name, is_primary)
 * 가 이미 61곳 중 59곳에 채워져 있어 그대로 쓴다(2026-09-29).
 *
 * TAX_INVOICE_ISSUE_ENABLED=true 로 켜기 전까지는 항상 403 — 계획서(2026-09-25) §5 공통 원칙(기본 OFF).
 * 이미 발행된(status='issued') 건은 다시 부르지 않는다(이중 발행 차단, unique 제약과 별개의 응답 차원 방어).
 * 결과가 불명(status='unknown', 팝빌 응답을 못 받음)이면 자동 재시도하지 않는다 — 실제 처리 여부를
 * 조회로 먼저 확인해야 한다(PopbillClient 의 outcome 규칙과 같은 정책).
 */
const INVOICER = {
  corpName: '커넥티드',
  ceoName: '김성호',
  addr: '인천 남동구 청능대로 559',
  tel: '010-8680-5475',
}

export async function POST(req: Request) {
  try {
    const { restaurantId, month, writeDate, includeMonths, fromDate, toDate } = await req.json() as {
      restaurantId?: string; month?: string; writeDate?: string; includeMonths?: unknown
      fromDate?: string; toDate?: string
    }
    if (!restaurantId || !month) {
      return NextResponse.json({ error: '필수 값이 없습니다.' }, { status: 400 })
    }
    let range: { start: string; end: string }
    try {
      range = monthRange(month)
    } catch {
      return NextResponse.json({ error: 'month 형식이 올바르지 않습니다(YYYY-MM).' }, { status: 400 })
    }
    // 이전 달 합산 발행(선택). 그 달들 금액을 이 달 계산서에 품목 줄로 더해 한 장으로 낸다.
    // 사장님 지시로 특정 업체에만 쓴다(2026-12-10 찬란한 아구 강남·공덕: 9·10월 미발행분을 11월에 합산).
    let extraRanges: Array<{ month: string; start: string; end: string }> = []
    if (includeMonths !== undefined) {
      if (!Array.isArray(includeMonths) || includeMonths.length > 11
        || includeMonths.some(x => typeof x !== 'string' || !/^\d{4}-\d{2}$/.test(x) || x >= month)
        || new Set(includeMonths).size !== includeMonths.length) {
        return NextResponse.json({ error: '합산할 달은 이 달보다 이전의 YYYY-MM 목록이어야 합니다.' }, { status: 400 })
      }
      extraRanges = [...(includeMonths as string[])].sort().map(mm => ({ month: mm, ...monthRange(mm) }))
    }
    // 기간 지정 발행(선택). 업체가 정한 날(예: 베테랑 매달 20일 전후)에 「지난 발행 다음 날~오늘」을 한 장으로 낸다.
    // month 는 toDate 가 속한 달이어야 하고 tax_invoices 의 키(invoice_month)로 쓴다. 기간은 period_start/end 에 남긴다.
    // 사장님 지시(2026-12-18 베테랑롯데인천점). 달력상 월이 아니라 겹침 검사로 이중 발행을 막는다.
    let customRange: { start: string; end: string } | null = null
    if (fromDate !== undefined || toDate !== undefined) {
      const DATE_RE = /^\d{4}-\d{2}-\d{2}$/
      if (includeMonths !== undefined || !fromDate || !toDate || !DATE_RE.test(fromDate) || !DATE_RE.test(toDate)
        || fromDate > toDate || toDate < range.start || toDate > range.end
        || fromDate < monthRange(shiftMonth(month, -12)).start) {
        return NextResponse.json({ error: '기간은 fromDate≤toDate(YYYY-MM-DD), toDate 는 month 안, 최대 12개월 전까지여야 합니다(includeMonths 와 같이 쓸 수 없음).' }, { status: 400 })
      }
      customRange = { start: fromDate, end: toDate }
    }
    // 작성일자는 기본 말일(월합계 실무). 늦게 발행하는 건은 관리자가 날짜를 직접 줄 수 있다.
    const todayKst = new Date(Date.now() + 9 * 60 * 60 * 1000).toISOString().slice(0, 10)
    if (writeDate !== undefined && writeDate !== '') {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(writeDate) || writeDate < range.start || writeDate > todayKst) {
        return NextResponse.json({ error: '작성일자는 그 달 1일부터 오늘 사이여야 합니다.' }, { status: 400 })
      }
    }
    const invoiceWriteDate = (writeDate || customRange?.end || range.end).replace(/-/g, '')

    if (process.env.TAX_INVOICE_ISSUE_ENABLED !== 'true') {
      return NextResponse.json({ error: '세금계산서 발행 기능이 꺼져 있습니다.' }, { status: 403 })
    }

    const session = await getAdminSession()
    if (!session) return NextResponse.json({ error: '권한이 없습니다' }, { status: 403 })
    const { user, db } = session

    const { data: restaurant } = await db
      .from('restaurants')
      .select('id, biz_no, tax_invoice_email, organization_id, organizations(name)')
      .eq('id', restaurantId)
      .maybeSingle()
    if (!restaurant) return NextResponse.json({ error: '업체를 찾을 수 없습니다.' }, { status: 404 })

    const bizNo = (restaurant.biz_no ?? '').replace(/-/g, '')
    if (!/^\d{10}$/.test(bizNo)) {
      return NextResponse.json({ error: '이 업체는 사업자번호가 없습니다. 회원 정보에서 먼저 입력해 주세요.' }, { status: 400 })
    }

    const { data: primaryContact } = await db
      .from('contacts')
      .select('name')
      .eq('organization_id', restaurant.organization_id)
      .eq('is_primary', true)
      .maybeSingle()
    // 운영 팝빌은 대표자명이 비면 500 으로 거절한다 — 500 은 「결과 불명」으로 남아 재시도가 막히므로 먼저 막는다(2026-11-10 수원대점).
    const ceoName = primaryContact?.name?.trim() ?? ''
    if (!ceoName) {
      return NextResponse.json({ error: '이 업체는 대표자명이 없습니다. 회원 정보에서 대표자를 먼저 입력해 주세요.' }, { status: 400 })
    }

    // 같은 업체·같은 달·같은 과세구분은 한 번만 발행한다. 과세·면세는 따로 장이 나간다.
    const { data: existingRows } = await db
      .from('tax_invoices')
      .select('tax_type, status, nts_confirm_num')
      .eq('restaurant_id', restaurantId)
      .eq('invoice_month', range.start)
    const existingByType = new Map((existingRows ?? []).map(
      (r: { tax_type: string; status: string; nts_confirm_num: string | null }) => [r.tax_type, r]))
    if ((existingRows ?? []).some((r: { status: string }) => r.status === 'unknown')) {
      return NextResponse.json({ error: '이전 시도의 처리 결과를 알 수 없습니다. 조회로 먼저 확인해 주세요.' }, { status: 409 })
    }
    // 합산할 달에 이미 발행(또는 결과불명)된 계산서가 있으면 이중 발행이라 막는다.
    if (extraRanges.length) {
      const { data: extraRows } = await db
        .from('tax_invoices')
        .select('invoice_month, status')
        .eq('restaurant_id', restaurantId)
        .in('invoice_month', extraRanges.map(r => r.start))
      const blocked = (extraRows ?? []).filter((r: { status: string }) => r.status === 'issued' || r.status === 'unknown')
      if (blocked.length) {
        return NextResponse.json({
          error: `합산할 달 중 이미 발행된 계산서가 있습니다: ${blocked.map((r: { invoice_month: string }) => String(r.invoice_month).slice(0, 7)).join(', ')}`,
        }, { status: 409 })
      }
    }

    // 이 발행이 덮는 기간이 이미 발행된(또는 결과불명) 계산서 기간과 겹치면 막는다.
    // 기간 칸이 없는 옛 행은 그 달 1일~말일로 본다. 이 달 자체 행은 위(existingByType)에서 따로 다룬다.
    const coverFrom = customRange?.start ?? (extraRanges.length ? extraRanges[0].start : range.start)
    const coverTo = customRange?.end ?? range.end
    {
      const { data: issuedRows } = await db
        .from('tax_invoices')
        .select('invoice_month, status, period_start, period_end')
        .eq('restaurant_id', restaurantId)
        .in('status', ['issued', 'unknown'])
      type IssuedRow = { invoice_month?: string | null; status: string; period_start?: string | null; period_end?: string | null }
      const overlaps = ((issuedRows ?? []) as IssuedRow[]).filter(r => {
        if (!r.invoice_month || (r.status !== 'issued' && r.status !== 'unknown')) return false
        const im = String(r.invoice_month).slice(0, 10)
        if (im === range.start) return false
        const mr = monthRange(im)
        const ps = r.period_start ?? mr.start
        const pe = r.period_end ?? mr.end
        return ps <= coverTo && pe >= coverFrom
      })
      if (overlaps.length) {
        return NextResponse.json({
          error: `이 기간(${coverFrom}~${coverTo})과 겹치는 계산서가 이미 있습니다: ${overlaps.map(r => String(r.invoice_month).slice(0, 7)).join(', ')}`,
        }, { status: 409 })
      }
    }

    const { data: specs } = await db
      .from('daily_specs')
      .select('id, business_date')
      .eq('restaurant_id', restaurantId)
      .gte('business_date', coverFrom)
      .lte('business_date', coverTo)
    if (!specs || specs.length === 0) {
      return NextResponse.json({ error: '이 달에는 거래 내역이 없습니다.' }, { status: 404 })
    }
    const specIds = specs.map((sp: { id: string }) => sp.id)
    const dateOfSpec = new Map<string, string>(specs.map((sp: { id: string; business_date?: string }) => [sp.id, sp.business_date ?? '']))
    // 명세서 → 달(YYYY-MM). 합산이 아니면 전부 이 달이다.
    const monthOfSpec = new Map<string, string>(specs.map((sp: { id: string; business_date?: string }) =>
      [sp.id, extraRanges.length && sp.business_date ? sp.business_date.slice(0, 7) : month] as [string, string]))
    const { data: lines } = await db
      .from('daily_spec_lines')
      .select('daily_spec_id, product_id, amount, vat_amount')
      .in('daily_spec_id', specIds)
    const productIds = [...new Set((lines ?? []).map((l: { product_id: string }) => l.product_id))]
    const { data: productRows } = productIds.length
      ? await db.from('products').select('id, taxable_flag').in('id', productIds)
      : { data: [] as Array<{ id: string; taxable_flag: boolean | null }> }
    const taxableOf = new Map((productRows ?? []).map((p: { id: string; taxable_flag: boolean | null }) => [p.id, Boolean(p.taxable_flag)]))

    type LineRow = { daily_spec_id: string; product_id: string; amount: number; vat_amount: number | null }
    const toTaxLine = (l: LineRow) => ({
      amount: Number(l.amount),
      vat: Number(l.vat_amount ?? 0),
      taxable: taxableOf.get(l.product_id) ?? false,
    })
    const groups = splitTaxByTaxability(((lines ?? []) as LineRow[]).map(toTaxLine))
    if (groups.length === 0) {
      return NextResponse.json({ error: '이 달에는 거래 내역이 없습니다.' }, { status: 404 })
    }
    // 합산 발행이면 달별·과세구분별 금액을 따로 낸다(품목 줄 + 이전 달 기록용).
    const allMonths = [...extraRanges.map(r => r.month), month]
    const perMonth = new Map(allMonths.map(mm => [mm, splitTaxByTaxability(
      ((lines ?? []) as LineRow[]).filter(l => monthOfSpec.get(l.daily_spec_id) === mm).map(toTaxLine))]))
    const monthLabel = (mm: string) => `${mm.slice(0, 4)}년 ${Number(mm.slice(5, 7))}월분 식자재`

    const config = loadPopbillConfig(process.env as Record<string, string | undefined>)
    type RestRow = { organizations: { name: string } | null; tax_invoice_email: string | null }
    const orgName = (restaurant as unknown as RestRow).organizations?.name ?? '알 수 없음'
    const invoiceeEmail = (restaurant as unknown as RestRow).tax_invoice_email?.trim() || undefined

    const results: Array<{ taxType: string; status: string; ntsConfirmNum: string | null }> = []
    for (const group of groups) {
      const prior = existingByType.get(group.taxType)
      if (prior?.status === 'issued') {
        results.push({ taxType: group.taxType, status: 'issued', ntsConfirmNum: prior.nts_confirm_num ?? null })
        continue
      }

      const mgtKey = await generateMgtKey(restaurantId, `${range.start}:${group.taxType}`)
      const payload = buildTaxinvoicePayload({
        mgtKey,
        // 월합계세금계산서 작성일자는 그 달의 말일(한국 실무).
        writeDate: invoiceWriteDate,
        invoicer: { corpNum: config.corpNum, ...INVOICER },
        invoicee: { corpNum: bizNo, corpName: orgName, ceoName, email: invoiceeEmail },
        supplyCostTotal: group.supplyCostTotal,
        taxTotal: group.taxTotal,
        taxType: group.taxType,
        ...(customRange ? {
          details: [{ purchaseDT: invoiceWriteDate, itemName: `${shortDate(customRange.start)}~${shortDate(customRange.end)} 식자재`, supplyCost: group.supplyCostTotal, tax: group.taxTotal }],
        } : extraRanges.length ? {
          details: allMonths.flatMap(mm => {
            const g = perMonth.get(mm)?.find(x => x.taxType === group.taxType)
            return g ? [{ purchaseDT: invoiceWriteDate, itemName: monthLabel(mm), supplyCost: g.supplyCostTotal, tax: g.taxTotal }] : []
          }),
        } : {}),
      })

      const client = new PopbillClient(config)
      try {
        const result = await registerAndIssue(client, payload) as { ntsconfirmNum?: string } | null
        let ntsConfirmNum = result?.ntsconfirmNum ?? null
        // 즉시발행 응답에 승인번호가 비어 올 때가 있다(2026-10-07 바닷가아구찜에서 확인 — 조회(GetInfo)에는
        // 있었다). 발행 자체는 끝난 뒤라 실패로 보지 않고, 조회로 한 번 더 받아 본다.
        if (!ntsConfirmNum) {
          try {
            const info = await getInfo(client, { keyType: 'SELL', mgtKey }) as { ntsconfirmNum?: string } | null
            ntsConfirmNum = info?.ntsconfirmNum ?? null
          } catch (e) {
            console.error('[tax-invoices/issue] 승인번호 조회 실패', group.taxType, e)
          }
        }
        await db.from('tax_invoices').upsert({
          restaurant_id: restaurantId, invoice_month: range.start, tax_type: group.taxType, mgt_key: mgtKey,
          status: 'issued', supply_cost_total: group.supplyCostTotal, tax_total: group.taxTotal,
          total_amount: group.supplyCostTotal + group.taxTotal,
          nts_confirm_num: ntsConfirmNum, issued_at: new Date().toISOString(), error_message: null, created_by: user.id,
          ...(customRange ? { period_start: customRange.start, period_end: customRange.end } : {}),
        }, { onConflict: 'restaurant_id,invoice_month,tax_type' })
        // 기간 지정 발행이 통째로 덮은 이전 달은 「발행됨(합산)」으로 남긴다 — 화면에서 미발행으로 다시 뜨지 않게.
        if (customRange) {
          for (let mm = shiftMonth(month, -1); monthRange(mm).start >= customRange.start; mm = shiftMonth(mm, -1)) {
            const mr = monthRange(mm)
            const g = splitTaxByTaxability(((lines ?? []) as LineRow[])
              .filter(l => (dateOfSpec.get(l.daily_spec_id) ?? '').slice(0, 7) === mm).map(toTaxLine))
              .find(x => x.taxType === group.taxType)
            if (!g) continue
            await db.from('tax_invoices').upsert({
              restaurant_id: restaurantId, invoice_month: mr.start, tax_type: group.taxType,
              mgt_key: await generateMgtKey(restaurantId, `${mr.start}:${group.taxType}:merged:${range.start}`),
              status: 'issued', supply_cost_total: g.supplyCostTotal, tax_total: g.taxTotal,
              total_amount: g.supplyCostTotal + g.taxTotal,
              nts_confirm_num: ntsConfirmNum, issued_at: new Date().toISOString(),
              error_message: `${customRange.start}~${customRange.end} 계산서(${mgtKey})에 합산 발행`, created_by: user.id,
              period_start: mr.start, period_end: mr.end,
            }, { onConflict: 'restaurant_id,invoice_month,tax_type' })
          }
        }
        // 합산된 이전 달도 「발행됨」으로 남긴다 — 그래야 화면에서 미발행으로 다시 뜨지 않는다.
        // 팝빌 문서는 이 달 한 장뿐이라 승인번호를 같이 적고, 사유를 error_message 칸에 남긴다.
        for (const er of extraRanges) {
          const g = perMonth.get(er.month)?.find(x => x.taxType === group.taxType)
          if (!g) continue
          await db.from('tax_invoices').upsert({
            restaurant_id: restaurantId, invoice_month: er.start, tax_type: group.taxType,
            mgt_key: await generateMgtKey(restaurantId, `${er.start}:${group.taxType}:merged:${range.start}`),
            status: 'issued', supply_cost_total: g.supplyCostTotal, tax_total: g.taxTotal,
            total_amount: g.supplyCostTotal + g.taxTotal,
            nts_confirm_num: ntsConfirmNum, issued_at: new Date().toISOString(),
            error_message: `${month} 계산서(${mgtKey})에 합산 발행`, created_by: user.id,
          }, { onConflict: 'restaurant_id,invoice_month,tax_type' })
        }
        results.push({ taxType: group.taxType, status: 'issued', ntsConfirmNum })
      } catch (e) {
        const outcome = e instanceof PopbillError ? e.outcome : 'unknown'
        const message = e instanceof Error ? e.message : String(e)
        await db.from('tax_invoices').upsert({
          restaurant_id: restaurantId, invoice_month: range.start, tax_type: group.taxType, mgt_key: mgtKey,
          status: outcome, supply_cost_total: group.supplyCostTotal, tax_total: group.taxTotal,
          total_amount: group.supplyCostTotal + group.taxTotal,
          error_message: message, created_by: user.id,
        }, { onConflict: 'restaurant_id,invoice_month,tax_type' })
        console.error('[tax-invoices/issue] 발행 실패', group.taxType, message)
        return NextResponse.json({
          error: `${group.taxType} 세금계산서 발행 실패: ${message}`,
          results,
        }, { status: outcome === 'rejected' ? 400 : 502 })
      }
    }

    return NextResponse.json({ success: true, results, ntsConfirmNum: results[0]?.ntsConfirmNum ?? null })
  } catch (e) {
    console.error('[tax-invoices/issue] unexpected error', e)
    return NextResponse.json({ error: '요청 처리 중 오류가 발생했습니다.' }, { status: 500 })
  }
}

/** 'YYYY-MM' 를 n 달 옮긴다. */
function shiftMonth(month: string, n: number): string {
  const d = new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)) - 1 + n, 1))
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`
}

/** '2026-11-01' → '11/1' */
function shortDate(d: string): string {
  return `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}`
}
