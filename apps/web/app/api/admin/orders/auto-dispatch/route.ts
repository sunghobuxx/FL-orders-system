export const runtime = 'edge'

import { NextRequest, NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'
import {
  getCurrentDispatchGroups,
  buildLinesFromDispatchJob,
  countDispatchJobItems,
  buildDispatchLines,
  formatDispatchLine,
  loadShowBreakdown,
  syncDispatchJobItems,
  type DispatchOrderItem,
} from '@/lib/dispatch/current-items'
import { sendKakaoAlimtalk } from '@/lib/messaging/kakao'
import { getKstToday } from '@/lib/date-kst'
import { getAdminSession } from '@/lib/admin-member-user'
import { isDispatchBlockedDate, DISPATCH_BLOCKED_MESSAGE } from '@/lib/dispatch/no-send-days'
import { isAutoDispatchWindow, AUTO_DISPATCH_WINDOW_MESSAGE } from '@/lib/dispatch/auto-dispatch-window'
import { pickMessageSource } from '@/lib/dispatch/message-source'
import { isGarakDispatchGroup } from '@/lib/dispatch/garak-suppliers'

const CRON_SECRET = process.env.PUSH_CRON_SECRET

/**
 * 발주 문자 자동 발송.
 *
 * 인증이 없던 동안 이 주소를 아는 누구나 발주 문자를 발송시킬 수 있었다.
 * 크론은 Authorization: Bearer <PUSH_CRON_SECRET>, 사람은 로그인 세션으로 부른다.
 */
export async function POST(req: NextRequest) {
  try {
    const auth = req.headers.get('Authorization')
    const isCron = Boolean(CRON_SECRET) && auth === `Bearer ${CRON_SECRET}`
    if (!isCron) {
      // 로그인만 보면 회원 계정으로도 통과한다. 관리자 권한까지 확인한다.
      const session = await getAdminSession()
      if (!session) return NextResponse.json({ error: '권한이 없습니다' }, { status: 403 })
      const { user } = session
    }

    const body = await req.json().catch(() => ({})) as { businessDate?: string }
    const businessDate: string = body.businessDate ?? getKstToday()
    if (isDispatchBlockedDate(businessDate)) {
      return NextResponse.json({ success: true, businessDate, dispatched: 0, message: DISPATCH_BLOCKED_MESSAGE })
    }
    if (isCron && !isAutoDispatchWindow(businessDate)) {
      return NextResponse.json({ success: true, businessDate, dispatched: 0, message: AUTO_DISPATCH_WINDOW_MESSAGE })
    }

    const adminDb = createAdminClient()

    const { grouped, inactiveGrouped, unmappedItems } = await getCurrentDispatchGroups(adminDb, businessDate, {
      batchStatuses: ['submitted', 'validated', 'ordered'],
    })
    const supplierIds = Object.keys(grouped)

    if (!supplierIds.length) {
      return NextResponse.json({
        success: true,
        businessDate,
        dispatched: 0,
        processedDates: [businessDate],
        excludedInactiveItems: Object.values(inactiveGrouped).flat().length,
        unmappedItems: unmappedItems.length,
        message: '자동 발송 대상 발주 없음',
      })
    }

    // 1. 기존 dispatch_jobs 일괄 조회
    const { data: existingJobs } = await adminDb
      .from('dispatch_jobs')
      .select('id, supplier_id, status')
      .eq('business_date', businessDate)
      .in('supplier_id', supplierIds)

    const existingJobMap = new Map<string, { id: string; status: string }>(
      (existingJobs ?? []).map((j: { supplier_id: string; id: string; status: string }) => [j.supplier_id, { id: j.id, status: j.status }])
    )

    // 2. 이미 발송된 dispatch_messages 일괄 조회
    const existingJobIds = (existingJobs ?? []).map((j: { id: string }) => j.id)
    const { data: sentMessages } = existingJobIds.length
      ? await adminDb
          .from('dispatch_messages')
          .select('dispatch_job_id')
          .in('dispatch_job_id', existingJobIds)
          .eq('status', 'sent')
      : { data: [] as { dispatch_job_id: string }[] }

    const sentJobIdSet = new Set((sentMessages ?? []).map((m: { dispatch_job_id: string }) => m.dispatch_job_id))

    // 3. 공급처 연락처 일괄 조회
    const { data: supplierRows } = await adminDb
      .from('suppliers')
      .select('id, organization_id, dispatch_group')
      .in('id', supplierIds)
    const garakSupplierIds = new Set(
      (supplierRows ?? []).filter((s: { dispatch_group: string | null }) => isGarakDispatchGroup(s.dispatch_group)).map((s: { id: string }) => s.id),
    )

    const orgIds = (supplierRows ?? []).map((s: { organization_id: string }) => s.organization_id).filter(Boolean) as string[]
    const { data: contacts } = orgIds.length
      ? await adminDb
          .from('contacts')
          .select('organization_id, phone')
          .in('organization_id', orgIds)
          .eq('is_primary', true)
      : { data: [] as { organization_id: string; phone: string }[] }

    const orgToPhone = new Map((contacts ?? []).map((c: { organization_id: string; phone: string }) => [c.organization_id, c.phone]))
    const supplierOrgMap = new Map((supplierRows ?? []).map((s: { id: string; organization_id: string }) => [s.id, s.organization_id]))

    let dispatched = 0

    // 공급처마다 「업체별 수량 표시」 설정을 따른다 (인숙이네는 총합만)
    const breakdownOf = await loadShowBreakdown(adminDb, supplierIds)
    for (const supplierId of supplierIds) {
      if (garakSupplierIds.has(supplierId)) continue
      const lineOpts = { showBreakdown: breakdownOf.get(supplierId) !== false }
      const items = (grouped as Record<string, DispatchOrderItem[]>)[supplierId]

      let job = existingJobMap.get(supplierId)

      // dispatch_job 없으면 생성
      if (!job) {
        const { data: newJob } = await adminDb
          .from('dispatch_jobs')
          .insert({
            supplier_id: supplierId,
            business_date: businessDate,
            status: 'pending',
            idempotency_key: `${supplierId}_${businessDate}`,
          })
          .select('id, status')
          .single()
        if (!newJob) continue
        job = { id: newJob.id, status: newJob.status }
      }

      const jobId = job.id

      // 이미 발송된 경우 skip
      if (sentJobIdSet.has(jobId)) continue

      // 02:30 발송 직전의 최신 주문을 항상 스냅샷으로 저장한다.
      // 미리 생성된 job에 일부 item만 있을 때 나머지 품목이 누락되던 문제를 방지한다.
      await syncDispatchJobItems(adminDb, jobId, items)

      // 발주 라인 구성 (확정 items → fallback: order items 직접)
      let messageLines: string
      const lines = await buildLinesFromDispatchJob(adminDb, jobId)
      const source = pickMessageSource({
        confirmedLineCount: lines.length,
        snapshotRowCount: await countDispatchJobItems(adminDb, jobId),
      })
      if (source === 'none') continue
      if (source === 'confirmed') {
        messageLines = lines.map((l) => formatDispatchLine(l, ': ', lineOpts)).join('\n')
      } else {
        const fallbackLines = buildDispatchLines(items)
        if (!fallbackLines.length) continue
        messageLines = fallbackLines.map((l) => formatDispatchLine(l, ': ', lineOpts)).join('\n')
      }

      if (!messageLines.trim()) continue

      // 연락처 조회
      const orgId = supplierOrgMap.get(supplierId)
      const phone = orgId ? orgToPhone.get(orgId) : undefined
      if (!phone) {
        console.warn(`[auto-dispatch] 연락처 없음: supplier ${supplierId}`)
        continue
      }

      // 알림톡 발송
      const templateId = process.env.SOLAPI_DISPATCH_TEMPLATE_ID ?? ''
      const templateBody = `[발주내역]\n${businessDate}\n\n#{items}`

      const result = await sendKakaoAlimtalk({
        receiverNum: phone,
        templateId,
        templateBody,
        variables: { items: messageLines },
      })

      // dispatch_messages 기록
      const { error: msgError } = await adminDb.from('dispatch_messages').insert({
        dispatch_job_id: jobId,
        channel: result.channel,
        status: result.success ? 'sent' : 'failed',
        external_message_id: result.externalId ?? null,
        error_message: result.error ?? null,
        sent_at: new Date().toISOString(),
      })
      if (msgError) console.error('[auto-dispatch] dispatch_messages 기록 실패', msgError)

      if (result.success) {
        await adminDb.from('dispatch_jobs').update({ status: 'sent' }).eq('id', jobId)
        dispatched++
      } else {
        console.error(`[auto-dispatch] 발송 실패: supplier ${supplierId}`, result.error)
      }
    }

    return NextResponse.json({
      success: true,
      businessDate,
      dispatched,
      processedDates: [businessDate],
      excludedInactiveItems: Object.values(inactiveGrouped).flat().length,
      unmappedItems: unmappedItems.length,
    })
  } catch (e) {
    console.error('[POST /api/admin/orders/auto-dispatch]', e)
    return NextResponse.json({ error: '처리 중 오류가 발생했습니다' }, { status: 500 })
  }
}
