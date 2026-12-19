import React from 'react';
import ReactDOM from 'react-dom/client';
import './styles/tokens.css';
import './styles/reset.css';
import './styles/layout.css';
import { ToastProvider } from './components/Toast';
import { App } from './App';

try {
  if (localStorage.getItem('resumatch.contrast') === 'high') {
    document.documentElement.dataset.contrast = 'high';
  }
} catch {
  // ignore storage errors
}

ReactDOM.createRoot(document.getElementById('root') as HTMLElement).render(
  <React.StrictMode>
    <ToastProvider>
      <App />
    </ToastProvider>
  </React.StrictMode>
);
