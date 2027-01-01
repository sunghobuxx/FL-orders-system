/* eslint-disable @typescript-eslint/no-explicit-any */

export interface SmsSendLogRow {
  source: 'notice' | 'restaurant_notify'
  notice_id?: string | null
  organization_id: string | null
  organization_name: string | null
  phone: string
  message: string
  success: boolean
  error_message: string | null
  external_id: string | null
  sent_by: string | null
}

/**
 * 발송 결과를 sms_send_logs 에 남긴다. 문자는 이미 나간 뒤라, 기록이 실패해도
 * 발송 결과 응답을 막지 않는다(로그만 남긴다).
 */
export async function recordSmsSends(db: any, rows: SmsSendLogRow[]): Promise<void> {
  if (!rows.length) return
  try {
    const { error } = await db.from('sms_send_logs').insert(rows)
    if (error) console.error('[sms-log] 발송 기록 저장 실패', error)
  } catch (e) {
    console.error('[sms-log] 발송 기록 저장 실패', e)
  }
}
