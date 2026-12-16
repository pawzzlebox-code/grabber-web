import type { Metadata } from 'next'
import { headers } from 'next/headers'
import { notFound } from 'next/navigation'
import { isAdminConfigured, isAdminRequest } from '@/lib/admin-auth'
import AdminClientGate from './AdminClientGate'

export const dynamic = 'force-dynamic'

export const metadata: Metadata = {
  title: 'Admin',
  robots: { index: false, follow: false },
}

export default async function AdminPage() {
  if (!isAdminConfigured()) {
    notFound()
  }

  const hdrs = await headers()
  const authed = isAdminRequest({ headers: hdrs })
  return <AdminClientGate authenticated={authed} />
}
