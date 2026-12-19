import { lazy, Suspense } from 'react';
import { BrowserRouter, Navigate, Route, Routes } from 'react-router-dom';
import { RequireAdmin } from './components/RequireAdmin';
import { LoadingState } from './components/StateMessage';
import { QuotaFreeze } from './components/QuotaFreeze';
import { AuthProvider } from './context/AuthProvider';

// Each page is loaded only when it is first opened, which keeps the first load fast.
const LoginPage = lazy(() => import('./pages/LoginPage'));
const MaintenancePage = lazy(() => import('./pages/MaintenancePage'));
const DashboardPage = lazy(() => import('./pages/DashboardPage'));
const ClientsPage = lazy(() => import('./pages/clients/ClientsPage'));
const TrashPage = lazy(() => import('./pages/clients/TrashPage'));
const PrintablesPage = lazy(() => import('./pages/PrintablesPage'));
const PrintStudioPage = lazy(() => import('./pages/PrintStudioPage'));
const LiquidationPage = lazy(() => import('./pages/LiquidationPage'));
const ExpensesPage = lazy(() => import('./pages/ExpensesPage'));
const CollectorsPage = lazy(() => import('./pages/collectors/CollectorsPage'));
const HolidaysPage = lazy(() => import('./pages/HolidaysPage'));
const SettingsPage = lazy(() => import('./pages/SettingsPage'));

export default function App() {
  return (
    <BrowserRouter>
      <AuthProvider>
        <Suspense fallback={<LoadingState />}>
          <Routes>
            <Route path="/login" element={<LoginPage />} />
            <Route path="/maintenance" element={<MaintenancePage />} />
            <Route element={<RequireAdmin standalone />}>
              <Route path="print-studio" element={<PrintStudioPage standalone />} />
            </Route>
            <Route element={<RequireAdmin />}>
              <Route index element={<DashboardPage />} />
              <Route path="clients" element={<ClientsPage />} />
              <Route path="trash" element={<TrashPage />} />
              <Route path="printables" element={<PrintablesPage />} />
              <Route path="liquidation" element={<LiquidationPage />} />
              <Route path="expenses" element={<ExpensesPage />} />
              <Route path="collectors" element={<CollectorsPage />} />
              <Route path="holidays" element={<HolidaysPage />} />
              <Route path="settings" element={<SettingsPage />} />
            </Route>
            <Route path="*" element={<Navigate to="/" replace />} />
          </Routes>
        </Suspense>
      </AuthProvider>
      {/* Above every page, the login page included: a used-up free tier stops all of them. */}
      <QuotaFreeze />
    </BrowserRouter>
  );
}
