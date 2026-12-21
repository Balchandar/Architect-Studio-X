import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import './styles/index.css';
import { purgeLegacyProviderSettings } from './components/layout/SettingsModal';

// Earlier versions stored API keys in plaintext localStorage; remove them.
purgeLegacyProviderSettings();

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
