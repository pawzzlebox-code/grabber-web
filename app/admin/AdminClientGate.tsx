'use client'

import { Suspense, lazy } from 'react'
import AdminLoginForm from './AdminLoginForm'

const LazyAdminDashboard = lazy(() => import('./AdminDashboard'))

export default function AdminClientGate({ authenticated }: { authenticated: boolean }) {
  if (!authenticated) {
    return <AdminLoginForm />
  }
  return (
    <Suspense fallback={<div className="min-h-screen" />}>
      <LazyAdminDashboard />
    </Suspense>
  )
}
