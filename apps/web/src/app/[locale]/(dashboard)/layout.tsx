import type { ReactNode } from 'react';

// Layout only: the dashboard pages arrive with the auth and tenancy work. This group exists so
// the route structure and the shared providers are in place before any screen.
export default function DashboardLayout({ children }: { children: ReactNode }) {
  return <div data-layout="dashboard">{children}</div>;
}
