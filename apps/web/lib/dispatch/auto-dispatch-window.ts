/**
 * 예약(크론) 자동발송은 발주일 당일 KST 02:25~06:00 에만 보낸다.
 * GitHub 백업 예약이 하루 가까이 밀려 12/3 00:14 에 돌면서, 실행 시점 날짜(12/3)로 발주가 다
 * 들어오기도 전에 문자를 보냈고 02:30 정시 발송은 "이미 발송됨"으로 건너뛰었다(2026-12-03).
 * 관리자가 직접 부르는 발송은 이 창의 제한을 받지 않는다.
 */
const WINDOW_START_MIN = 2 * 60 + 25
const WINDOW_END_MIN = 6 * 60

export function isAutoDispatchWindow(businessDate: string, now: Date = new Date()): boolean {
  const kst = new Date(now.getTime() + 9 * 60 * 60 * 1000)
  const minutes = kst.getUTCHours() * 60 + kst.getUTCMinutes()
  return kst.toISOString().slice(0, 10) === businessDate && minutes >= WINDOW_START_MIN && minutes < WINDOW_END_MIN
}

export const AUTO_DISPATCH_WINDOW_MESSAGE = '자동발송은 발주일 새벽 02:25~06:00 사이에만 보냅니다'
