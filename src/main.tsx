import './theme';
import { start } from './api';
import { useGen } from './settings';
import { SAVE_KEY, useLoom } from './store';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import '@xyflow/react/dist/base.css';
import './styles.css';
import { App } from './App';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);

// sign in (by a link's key, if one is in the address), learn the engine, and line up with the loom kept on the server
void start(SAVE_KEY, Object.keys(useLoom.getState().nodes).length > 1, useGen.getState().character);
