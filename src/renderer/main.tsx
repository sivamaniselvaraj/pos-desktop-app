import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import { AuthProvider } from './auth/AuthContext';
import { ConfirmProvider } from './context/ConfirmContext';
import './styles/globals.css';
import { applySavedBrand } from './settings/brandSettings';

// The business's colour from the last run, before anything paints (sign-in then confirms it).
applySavedBrand();

ReactDOM.createRoot(document.getElementById('root') as HTMLElement).render(
  <React.StrictMode>
    <AuthProvider>
      <ConfirmProvider>
        <App />
      </ConfirmProvider>
    </AuthProvider>
  </React.StrictMode>,
);
