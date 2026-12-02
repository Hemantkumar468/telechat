import React from 'react';
import { BrowserRouter, Routes, Route, Navigate } from 'react-router-dom';
import { AuthProvider } from './context/AuthContext';
import { SocketProvider } from './context/SocketContext';
import { ToastProvider } from './context/ToastContext';
import { CallProvider } from './context/CallContext';
import CallModal from './components/CallModal';
import ErrorBoundary from './components/ErrorBoundary';
import OfflineBanner from './components/OfflineBanner';
import ProtectedRoute from './components/ProtectedRoute';
import Login from './pages/Login';
import ChatPage from './pages/ChatPage';
import Profile from './pages/Profile';
import BlockedUsers from './pages/BlockedUsers';
import JoinGroupPage from './pages/JoinGroupPage';
import JoinChannelPage from './pages/JoinChannelPage';
import NotFound from './pages/NotFound';

function App() {
  return (
    <ErrorBoundary>
      <ToastProvider>
        <AuthProvider>
          <SocketProvider>
            <CallProvider>
              <BrowserRouter>
                <OfflineBanner />
                <CallModal />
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
              </BrowserRouter>
            </CallProvider>
          </SocketProvider>
        </AuthProvider>
      </ToastProvider>
    </ErrorBoundary>
  );
}

export default App;
