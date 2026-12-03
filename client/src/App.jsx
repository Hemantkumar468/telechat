import React, { Suspense, lazy } from 'react';
import { BrowserRouter, Routes, Route, Navigate } from 'react-router-dom';
import { AuthProvider } from './context/AuthContext';
import { SocketProvider } from './context/SocketContext';
import { ToastProvider } from './context/ToastContext';
import { CallProvider } from './context/CallContext';
import ErrorBoundary from './components/ErrorBoundary';
import OfflineBanner from './components/OfflineBanner';
import ProtectedRoute from './components/ProtectedRoute';
import Logo from './components/Logo';

const CallModal = lazy(() => import('./components/CallModal'));
const Login = lazy(() => import('./pages/Login'));
const ChatPage = lazy(() => import('./pages/ChatPage'));
const Profile = lazy(() => import('./pages/Profile'));
const BlockedUsers = lazy(() => import('./pages/BlockedUsers'));
const JoinGroupPage = lazy(() => import('./pages/JoinGroupPage'));
const JoinChannelPage = lazy(() => import('./pages/JoinChannelPage'));
const NotFound = lazy(() => import('./pages/NotFound'));

const PageLoadingFallback = () => (
  <div className="screen-center loading-screen">
    <Logo size="lg" variant="full" layout="stacked" className="loading-screen-logo" />
    <div className="spinner" aria-hidden="true" />
  </div>
);

function App() {
  return (
    <ErrorBoundary>
      <ToastProvider>
        <AuthProvider>
          <SocketProvider>
            <CallProvider>
              <BrowserRouter>
                <OfflineBanner />
                <Suspense fallback={null}>
                  <CallModal />
                </Suspense>
                <Suspense fallback={<PageLoadingFallback />}>
                  <Routes>
                    <Route path="/login" element={<Login />} />
                    <Route path="/join/:token" element={<JoinGroupPage />} />
                    <Route path="/channel/join/:token" element={<JoinChannelPage />} />

                    <Route
                      path="/chat"
                      element={
                        <ProtectedRoute>
                          <ChatPage />
                        </ProtectedRoute>
                      }
                    />

                    <Route
                      path="/profile"
                      element={
                        <ProtectedRoute>
                          <Profile />
                        </ProtectedRoute>
                      }
                    />

                    <Route
                      path="/blocked"
                      element={
                        <ProtectedRoute>
                          <BlockedUsers />
                        </ProtectedRoute>
                      }
                    />

                    {/* Default redirect & friendly 404 page */}
                    <Route path="/" element={<Navigate to="/chat" replace />} />
                    <Route path="*" element={<NotFound />} />
                  </Routes>
                </Suspense>
              </BrowserRouter>
            </CallProvider>
          </SocketProvider>
        </AuthProvider>
      </ToastProvider>
    </ErrorBoundary>
  );
}

export default App;
