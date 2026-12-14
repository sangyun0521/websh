import '@xterm/xterm/css/xterm.css';
import './style.css';
import { initToken } from './api';
import { App } from './app';

initToken();
new App(document.getElementById('app')!).start();
