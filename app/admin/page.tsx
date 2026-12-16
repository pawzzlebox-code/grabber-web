import type { Metadata } from 'next'
import nextDynamic from 'next/dynamic'
import { headers } from 'next/headers'
import { notFound } from 'next/navigation'
import { isAdminConfigured, isAdminRequest } from '@/lib/admin-auth'
import AdminLoginForm from './AdminLoginForm'

const AdminDashboard = nextDynamic(() => import('./AdminDashboard'))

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
  if (!isAdminRequest({ headers: hdrs })) {
    return <AdminLoginForm />
  }

  return <AdminDashboard />
}
