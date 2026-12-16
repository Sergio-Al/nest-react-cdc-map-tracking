import { useEffect } from 'react';
import { Navigate, Outlet, useLocation } from 'react-router-dom';
import { useAuthStore } from '@/stores/auth.store';
import { canAccessPath } from './nav';
import AccessDenied from '@/pages/AccessDenied';

export function ProtectedRoute() {
  const { isAuthenticated, isLoading, checkAuth, user } = useAuthStore();
  const { pathname } = useLocation();

  useEffect(() => {
    checkAuth();
  }, [checkAuth]);

  if (isLoading) {
    return (
      <div className="flex items-center justify-center min-h-screen">
        <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-gray-900"></div>
      </div>
    );
  }

  if (!isAuthenticated) {
    return <Navigate to="/login" replace />;
  }

  if (!canAccessPath(pathname, user?.role)) {
    return <AccessDenied />;
  }

  return <Outlet />;
}
