export const runtime = 'edge'

import { redirect } from 'next/navigation'
import { getSessionUser } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import AutoPrint from '@/app/member/spec/print/AutoPrint'
import DailySpecSheet from '@/components/DailySpecSheet'
import { loadDailySpecSheet } from '@/lib/specs/daily-spec-sheet'

interface Props {
  searchParams: Promise<{ specId?: string }>
}

export default async function AdminSpecPrintPage({ searchParams }: Props) {
  const { specId } = await searchParams
  if (!specId) return <div>specId 누락</div>

  const { user } = await getSessionUser()
  if (!user) redirect('/login')

  const db = createAdminClient()

  // 권한 확인은 service role 로 한다. 사용자 세션(RLS)으로 조회하면 세션이 불안정할 때
  // membership 이 null 이 되어 어드민인데도 /member/dashboard 로 튕긴다. (2026-07-27 발생)
  const { data: membership } = await db
    .from('memberships').select('organizations(organization_type)').eq('user_id', user.id).maybeSingle()
  const orgData = membership?.organizations
  const orgType = ((Array.isArray(orgData) ? orgData[0] : orgData) as { organization_type: string } | undefined)?.organization_type
  if (orgType !== 'platform' && orgType !== 'operator') redirect('/member/dashboard')

  const data = await loadDailySpecSheet(db, specId)
  if (!data) return <div>명세서를 찾을 수 없습니다</div>

  return (
    <>
      <AutoPrint />
      <style>{`
        * { margin: 0; padding: 0; box-sizing: border-box; }
        body { font-family: 'Malgun Gothic', '맑은 고딕', Arial, sans-serif; font-size: 11pt; padding: 10mm; background: white; }
        @media print { @page { size: A4; margin: 10mm; } }
      `}</style>

      {/* 양식과 계산은 문자로 보내는 명세서 링크(app/d/[token])와 같은 것을 쓴다 */}
      <DailySpecSheet data={data} />
    </>
  )
}
