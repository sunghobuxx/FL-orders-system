export const runtime = 'edge'

import { NextRequest, NextResponse } from 'next/server'

import { createAdminClient } from '@/lib/supabase/admin'
import { getAdminSession } from '@/lib/admin-member-user'
import { validateLoginEmail } from '@/lib/members/login-email'

export async function POST(req: NextRequest) {
  try {
    const {
      name, address, contact_name, phone, biz_no, tax_invoice_email, settlement_cycle, org_type, product_ids, email, password,
    } = await req.json() as {
      name: string; address?: string; contact_name?: string; phone?: string; biz_no?: string; tax_invoice_email?: string | null
      settlement_cycle?: string; org_type: string; product_ids?: string[]
      email?: string; password?: string
    }

    if (!name || !org_type) {
      return NextResponse.json({ error: '상호명, 업체 유형 필수' }, { status: 400 })
    }
    const taxEmail = (tax_invoice_email ?? '').trim()
    if (taxEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(taxEmail)) {
      return NextResponse.json({ error: '계산서 이메일 형식이 올바르지 않습니다.' }, { status: 400 })
    }

    // 로그인만 보면 회원 계정으로도 통과한다. 관리자 권한까지 확인한다.
    const session = await getAdminSession()
    if (!session) return NextResponse.json({ error: '권한이 없습니다' }, { status: 403 })
    const { user } = session

    // 로그인 이메일 검사는 **아무것도 만들기 전에** 한다. 나중에 실패하면 로그인 계정이 없는
    // 업체가 남고, 그런 업체는 「이메일 변경」 도 할 수 없다.
    const loginEmail = validateLoginEmail(org_type, email)
    if (!loginEmail.ok) return NextResponse.json({ error: loginEmail.error }, { status: 400 })

    const adminDb = createAdminClient()

    // 1. 조직 생성
    const { data: org, error: orgErr } = await adminDb
      .from('organizations')
      .insert({ name, organization_type: org_type, status: 'active', address: address?.trim() || null })
      .select('id')
      .single()
    if (orgErr || !org) throw orgErr ?? new Error('조직 생성 실패')
    const orgId = org.id

    // 2. 연락처
    if (contact_name || phone) {
      await adminDb
        .from('contacts')
        .insert({ organization_id: orgId, name: contact_name ?? '', phone: phone ?? '', is_primary: true })
    }

    // 3. 식당 or 공급처
    let entityId: string | null = null
    if (org_type === 'restaurant') {
      const { data: rest } = await adminDb
        .from('restaurants')
        .insert({
          organization_id: orgId,
          biz_no: biz_no ?? null,
          tax_invoice_email: taxEmail || null,
          settlement_cycle: settlement_cycle ?? 'weekly',
          waiting_enabled: false,
        })
        .select('id')
        .single()
      entityId = rest?.id ?? null

      if (product_ids?.length && entityId) {
        await adminDb
          .from('restaurant_products')
          .insert(product_ids.map(pid => ({ restaurant_id: entityId, product_id: pid })))
      }
    } else {
      const { data: supp } = await adminDb
        .from('suppliers')
        .insert({ organization_id: orgId })
        .select('id')
        .single()
      entityId = supp?.id ?? null

      if (product_ids?.length && entityId) {
        await adminDb
          .from('supplier_products')
          .insert(product_ids.map(pid => ({ supplier_id: entityId, product_id: pid, purchase_unit: '', supplier_name: name })))
      }
    }

    // 4. 로그인 계정 생성
    let warning: string | null = null
    if (loginEmail.email) {
      const email = loginEmail.email
      try {
        const { data: authData, error: authErr } = await adminDb.auth.admin.createUser({
          email,
          password: password || 'aaaa1111',
          email_confirm: true,
        })
        if (authErr) {
          warning = `계정 생성 실패: ${authErr.message}`
        } else if (authData?.user) {
          // insert 결과를 확인한다. supabase 는 실패해도 예외를 던지지 않아서,
          // 확인하지 않으면 조용히 실패한다. memberships.role 이 NOT NULL 인데
          // 값을 안 넣어 계정이 조직에 연결되지 않던 사고가 있었다(학익점 2026-07-31).
          const { error: userErr } = await adminDb
            .from('users').upsert({ id: authData.user.id, email })
          const { error: memberErr } = await adminDb
            .from('memberships')
            .insert({ user_id: authData.user.id, organization_id: orgId, role: 'owner' })
          if (userErr || memberErr) {
            warning = `계정은 만들어졌으나 업체 연결에 실패했습니다: ${(memberErr ?? userErr)?.message}`
            console.error('[POST /api/admin/members] 계정 연결 실패', { userErr, memberErr })
          }
        }
      } catch (e) {
        warning = `계정 생성 중 오류: ${e instanceof Error ? e.message : '알 수 없는 오류'}`
      }
    }

    return NextResponse.json({ orgId, ...(warning ? { warning } : {}) })
  } catch (e) {
    console.error('[POST /api/admin/members]', e)
    return NextResponse.json({ error: '등록 실패' }, { status: 500 })
  }
}
