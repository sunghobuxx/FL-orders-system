import type { DailySpecSheetData } from '@/lib/specs/daily-spec-sheet'

/**
 * 일일 발주 명세표. 어드민 프린트(app/print/spec)와 문자로 보내는 명세서 링크(app/d/[token])가
 * 같은 양식을 쓰도록 프린트 화면의 마크업·스타일을 그대로 옮겼다.
 * 스타일은 .daily-spec-sheet 안으로 범위를 좁혔다 — 공유 화면의 다른 요소에 번지지 않게.
 */
/**
 * compact: 문자로 받은 링크를 휴대폰에서 열 때. 양식·내용은 같고, A4 폭 기준 비율(합계 왼쪽 빈칸 74%) 때문에
 * 「전일미수금」이 세로로 꺾이던 것만 막는다. 프린트에서는 쓰지 않는다.
 */
export default function DailySpecSheet({ data, compact = false }: { data: DailySpecSheetData; compact?: boolean }) {
  const { businessDate, printDateLabel, printStatus, orgName, lines, totalAmount, prevOutstanding, outstanding } = data
  return (
    <div className={compact ? 'daily-spec-sheet compact' : 'daily-spec-sheet'}>
      <style>{`
        .daily-spec-sheet { font-family: 'Malgun Gothic', '맑은 고딕', Arial, sans-serif; font-size: 11pt; color: #000; }
        .daily-spec-sheet table { width: 100%; border-collapse: collapse; }
        .daily-spec-sheet td, .daily-spec-sheet th { border: 1px solid #000; padding: 4px 8px; font-size: 10pt; }
        .daily-spec-sheet .info-table td { border: none; font-size: 10pt; line-height: 1.8; }
        .daily-spec-sheet h2 { text-align: center; font-size: 16pt; font-weight: bold; margin: 0 0 6mm; }
        .daily-spec-sheet .price-status { text-align: center; font-size: 10pt; font-weight: bold; border: 1px solid #000; padding: 3px 0; margin: -3mm 0 4mm; }
        .daily-spec-sheet .th-bg { background-color: #f0f0f0; }
        .daily-spec-sheet.compact td, .daily-spec-sheet.compact th { padding: 4px 5px; }
        .daily-spec-sheet.compact .nowrap { white-space: nowrap; }
        .daily-spec-sheet.compact .spacer { width: auto !important; }
      `}</style>

      <h2>{printDateLabel} 발주 명세표</h2>
      {printStatus && <p className="price-status">{printStatus}</p>}

      <table className="info-table" style={{marginBottom:'3mm'}}>
        <tbody>
          <tr>
            <td style={{width:'50%', borderBottom:'1px solid #000', paddingBottom:'3px'}}>{businessDate}</td>
            <td style={{width:'50%', textAlign:'right', verticalAlign:'top'}}>
              상호: 커넥티드 &nbsp; 성명: 김성호<br/>
              사업장 소재지: 인천 남동구 청능대로 559<br/>
              전화번호: 010-8680-5475
            </td>
          </tr>
        </tbody>
      </table>

      <div style={{borderBottom:'1px solid #000', fontWeight:'bold', fontSize:'12pt', padding:'4px 0', marginBottom:'3mm'}}>
        {orgName} 귀하
      </div>
      <div style={{fontSize:'10pt', marginBottom:'4mm'}}>아래와 같이 계산합니다.</div>

      <table>
        <thead>
          <tr>
            <th className="th-bg" style={{width:'38%', textAlign:'center'}}>품목명</th>
            <th className="th-bg" style={{width:'18%', textAlign:'center'}}>수량</th>
            <th className="th-bg" style={{width:'18%', textAlign:'center'}}>단가</th>
            <th className="th-bg" style={{width:'26%', textAlign:'center'}}>공급가</th>
          </tr>
        </thead>
        <tbody>
          {lines.map(line => {
            const p = line.products as unknown as { standard_name: string }
            const qtyStr = Number(line.qty) % 1 === 0 ? Number(line.qty) : Number(line.qty).toFixed(1)
            return (
              <tr key={line.id}>
                <td>{p.standard_name}</td>
                <td style={{textAlign:'center'}}>{qtyStr} {line.unit}</td>
                <td className="nowrap" style={{textAlign:'right'}}>₩ {Number(line.unit_price).toLocaleString()}</td>
                <td className="nowrap" style={{textAlign:'right', fontWeight:'bold'}}>₩ {Number(line.amount ?? 0).toLocaleString()}</td>
              </tr>
            )
          })}
          {Array.from({length: Math.max(0, 3 - lines.length)}).map((_, i) => (
            <tr key={`e${i}`}><td>&nbsp;</td><td></td><td></td><td style={{textAlign:'right'}}>₩ -</td></tr>
          ))}
        </tbody>
      </table>

      <table style={{marginTop:'2mm'}}>
        <tbody>
          <tr>
            <td className="spacer" style={{width:'74%', border:'none'}}></td>
            <td className="th-bg nowrap" style={{textAlign:'center', fontWeight:'bold'}}>합계</td>
            <td className="nowrap" style={{textAlign:'right', fontWeight:'bold'}}>₩ {totalAmount.toLocaleString()}</td>
          </tr>
          <tr>
            <td style={{border:'none'}}></td>
            <td className="th-bg nowrap" style={{textAlign:'center'}}>전일미수금</td>
            <td className="nowrap" style={{textAlign:'right', fontWeight:'bold'}}>₩ {prevOutstanding.toLocaleString()}</td>
          </tr>
          <tr>
            <td style={{border:'none'}}></td>
            <td className="th-bg nowrap" style={{textAlign:'center'}}>금일미수금</td>
            <td className="nowrap" style={{textAlign:'right', fontWeight:'bold', color: outstanding > 0 ? '#cc0000' : 'inherit'}}>
              ₩ {outstanding.toLocaleString()}
            </td>
          </tr>
        </tbody>
      </table>

      <table style={{marginTop:'3mm'}}>
        <tbody>
          <tr><td className="th-bg" style={{textAlign:'center', fontWeight:'bold'}}>기타사항</td></tr>
          <tr><td style={{height:'20mm'}}>&nbsp;</td></tr>
        </tbody>
      </table>
    </div>
  )
}
