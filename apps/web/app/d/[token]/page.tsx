export const runtime = 'edge'

import { createAdminClient } from '@/lib/supabase/admin'
import PrintButton from '@/app/s/[token]/PrintButton'
import DailySpecSheet from '@/components/DailySpecSheet'
import { loadDailySpecSheet } from '@/lib/specs/daily-spec-sheet'

/**
 * 로그인 없이 보는 당일명세서.
 *
 * 정산서 공유 페이지(app/s/[token])와 같은 이유 — 문자를 받은 거래처가 그 자리에서
 * 열 수 있어야 한다. 명세서 내역이 담기므로 유효기간(7일)으로 노출을 제한한다.
 */
export const metadata = {
  robots: { index: false, follow: false },
}

interface Props {
  params: Promise<{ token: string }>
}

export default async function SharedSpecPage({ params }: Props) {
  const { token } = await params
  const db = createAdminClient()

  const { data: link } = await db
    .from('spec_share_links')
    .select('daily_spec_id, expires_at')
    .eq('token', token)
    .maybeSingle()

  if (!link || new Date(link.expires_at) < new Date()) {
    return (
      <main className="min-h-screen flex items-center justify-center bg-gray-50 px-6">
        <div className="max-w-sm text-center space-y-2">
          <p className="text-lg font-semibold text-gray-800">기간이 지난 링크입니다</p>
          <p className="text-sm text-gray-500">
            명세서는 발송일로부터 7일간 볼 수 있습니다. 다시 필요하시면 담당자에게 문의해 주세요.
          </p>
        </div>
      </main>
    )
  }

  // 양식과 계산(단가·전일미수금·금일미수금·확정 표시)은 어드민 프린트(app/print/spec)와 같은 것을 쓴다.
  // 예전에는 품목·금액만 있는 간단한 목록이라 거래처가 받는 명세서와 종이 명세표가 달랐다(2026-12-03).
  const data = await loadDailySpecSheet(db, link.daily_spec_id)

  if (!data) {
    return (
      <main className="min-h-screen flex items-center justify-center bg-gray-50 px-6">
        <p className="text-sm text-gray-500">명세서를 찾을 수 없습니다.</p>
      </main>
    )
  }

  return (
    <main className="min-h-screen bg-gray-100 py-4 px-2 sm:py-6 sm:px-3 print:bg-white print:p-0">
      <div className="mx-auto max-w-3xl space-y-3">
        <div className="rounded-xl border border-gray-200 bg-white p-3 sm:p-4 print:border-0 print:p-0">
          <DailySpecSheet data={data} compact />
        </div>

        <PrintButton />

        <p className="px-1 text-center text-xs text-gray-400 print:hidden">
          이 링크는 발송일로부터 7일간 볼 수 있습니다. 이후에도 명세서가 필요하시면
          010-8680-5475 로 연락 주세요 — 출력해서 보내드립니다.
        </p>
      </div>
    </main>
  )
}
