import { BrowserRouter, Navigate, Route, Routes } from 'react-router';
import { AppShell } from './pages/AppShell';
import { Landing } from './pages/Landing';

export function App() {
  return (
    <BrowserRouter>
      <Routes>
        <Route path="/" element={<Landing />} />
        <Route path="/app" element={<AppShell />} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </BrowserRouter>
  );
}
