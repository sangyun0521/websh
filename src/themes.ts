import type { ITheme } from '@xterm/xterm';

export interface Theme {
  id: string;
  name: string;
  light?: boolean;
  colors: ITheme;
}

const ANSI_KEYS = [
  'black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white',
  'brightBlack', 'brightRed', 'brightGreen', 'brightYellow',
  'brightBlue', 'brightMagenta', 'brightCyan', 'brightWhite',
] as const;

/** Build the 16 ANSI colors from a whitespace-separated list in standard order. */
function ansi(list: string): ITheme {
  const colors = list.trim().split(/\s+/);
  return Object.fromEntries(ANSI_KEYS.map((key, i) => [key, colors[i]])) as ITheme;
}

export const THEMES: Theme[] = [
  {
    id: 'tokyo-night',
    name: 'Tokyo Night',
    colors: {
      background: '#1a1b26', foreground: '#c0caf5', cursor: '#c0caf5', cursorAccent: '#1a1b26',
      selectionBackground: '#33467c',
      ...ansi(`#15161e #f7768e #9ece6a #e0af68 #7aa2f7 #bb9af7 #7dcfff #a9b1d6
               #414868 #f7768e #9ece6a #e0af68 #7aa2f7 #bb9af7 #7dcfff #c0caf5`),
    },
  },
  {
    id: 'websh-dark',
    name: 'websh Dark',
    colors: {
      background: '#1e1e1e', foreground: '#d4d4d4', cursor: '#aeafad', cursorAccent: '#1e1e1e',
      selectionBackground: '#264f78',
      ...ansi(`#000000 #cd3131 #0dbc79 #e5e510 #2472c8 #bc3fbc #11a8cd #e5e5e5
               #666666 #f14c4c #23d18b #f5f543 #3b8eea #d670d6 #29b8db #ffffff`),
    },
  },
  {
    id: 'dracula',
    name: 'Dracula',
    colors: {
      background: '#282a36', foreground: '#f8f8f2', cursor: '#f8f8f2', cursorAccent: '#282a36',
      selectionBackground: '#44475a',
      ...ansi(`#21222c #ff5555 #50fa7b #f1fa8c #bd93f9 #ff79c6 #8be9fd #f8f8f2
               #6272a4 #ff6e6e #69ff94 #ffffa5 #d6acff #ff92df #a4ffff #ffffff`),
    },
  },
  {
    id: 'nord',
    name: 'Nord',
    colors: {
      background: '#2e3440', foreground: '#d8dee9', cursor: '#d8dee9', cursorAccent: '#2e3440',
      selectionBackground: '#434c5e',
      ...ansi(`#3b4252 #bf616a #a3be8c #ebcb8b #81a1c1 #b48ead #88c0d0 #e5e9f0
               #4c566a #bf616a #a3be8c #ebcb8b #81a1c1 #b48ead #8fbcbb #eceff4`),
    },
  },
  {
    id: 'gruvbox-dark',
    name: 'Gruvbox Dark',
    colors: {
      background: '#282828', foreground: '#ebdbb2', cursor: '#ebdbb2', cursorAccent: '#282828',
      selectionBackground: '#504945',
      ...ansi(`#282828 #cc241d #98971a #d79921 #458588 #b16286 #689d6a #a89984
               #928374 #fb4934 #b8bb26 #fabd2f #83a598 #d3869b #8ec07c #ebdbb2`),
    },
  },
  {
    id: 'one-dark',
    name: 'One Dark',
    colors: {
      background: '#282c34', foreground: '#abb2bf', cursor: '#528bff', cursorAccent: '#282c34',
      selectionBackground: '#3e4451',
      ...ansi(`#282c34 #e06c75 #98c379 #e5c07b #61afef #c678dd #56b6c2 #abb2bf
               #5c6370 #e06c75 #98c379 #e5c07b #61afef #c678dd #56b6c2 #ffffff`),
    },
  },
  {
    id: 'solarized-dark',
    name: 'Solarized Dark',
    colors: {
      background: '#002b36', foreground: '#839496', cursor: '#93a1a1', cursorAccent: '#002b36',
      selectionBackground: '#073642',
      ...ansi(`#073642 #dc322f #859900 #b58900 #268bd2 #d33682 #2aa198 #eee8d5
               #586e75 #cb4b16 #586e75 #657b83 #839496 #6c71c4 #93a1a1 #fdf6e3`),
    },
  },
  {
    id: 'solarized-light',
    name: 'Solarized Light',
    light: true,
    colors: {
      background: '#fdf6e3', foreground: '#657b83', cursor: '#586e75', cursorAccent: '#fdf6e3',
      selectionBackground: '#eee8d5',
      ...ansi(`#073642 #dc322f #859900 #b58900 #268bd2 #d33682 #2aa198 #eee8d5
               #586e75 #cb4b16 #93a1a1 #657b83 #839496 #6c71c4 #93a1a1 #fdf6e3`),
    },
  },
  {
    id: 'daylight',
    name: 'Daylight',
    light: true,
    colors: {
      background: '#ffffff', foreground: '#24292f', cursor: '#0969da', cursorAccent: '#ffffff',
      selectionBackground: '#b6d6fd',
      ...ansi(`#24292f #cf222e #116329 #4d2d00 #0969da #8250df #1b7c83 #6e7781
               #57606a #a40e26 #1a7f37 #633c01 #218bff #a475f9 #3192aa #8c959f`),
    },
  },
];

export function getTheme(id: string): Theme {
  return THEMES.find((t) => t.id === id) ?? THEMES[0];
}

/** Palette plus scrollbar/ruler colors derived from it, ready for xterm's `theme` option. */
export function terminalTheme(theme: Theme): ITheme {
  const bg = theme.colors.background ?? '#000000';
  const fg = theme.colors.foreground ?? '#ffffff';
  return {
    ...theme.colors,
    overviewRulerBorder: bg,
    scrollbarSliderBackground: `${fg}33`,
    scrollbarSliderHoverBackground: `${fg}55`,
    scrollbarSliderActiveBackground: `${fg}77`,
  };
}

/** Color the app chrome (tabs, status bar, dialogs) to match the terminal theme. */
export function applyChrome(theme: Theme): void {
  const root = document.documentElement;
  root.style.setProperty('--term-bg', theme.colors.background ?? '#000');
  root.style.setProperty('--term-fg', theme.colors.foreground ?? '#fff');
  root.style.setProperty('--accent', theme.colors.blue ?? '#7aa2f7');
  root.dataset.scheme = theme.light ? 'light' : 'dark';
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', theme.colors.background ?? '#000');
}
