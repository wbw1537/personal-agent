const glyphs = {
  file: <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8zM14 2v6h6M8 13h8M8 17h5" />,
  plus: <path d="M12 4v16M4 12h16" />,
  photo: <><rect x="3" y="4" width="18" height="16" rx="3" /><circle cx="9" cy="10" r="1.6" /><path d="m6 20 9-9 6 6" /></>,
  bell: <path d="M18 9a6 6 0 0 0-12 0c0 6-2 6-2 8h16c0-2-2-2-2-8M10 20a2.5 2.5 0 0 0 4 0" />,
  send: <path d="M12 20V4m-7 7 7-7 7 7" />,
  stop: <rect x="5" y="5" width="14" height="14" rx="3" fill="currentColor" stroke="none" />,
  mic: <><rect x="8.5" y="2" width="7" height="13" rx="3.5" /><path d="M5 11a7 7 0 0 0 14 0M12 18v4" /></>,
  more: <path strokeWidth="3.4" d="M5 12h.01M12 12h.01M19 12h.01" />,
  down: <path d="m6 9 6 6 6-6" />,
  right: <path d="m9 6 6 6-6 6" />,
  open: <path d="M6 18 18 6M7 6h11v11" />,
  sound: <path d="M3 9v6h4l6 5V4L7 9zm14 0a5 5 0 0 1 0 6m2-9a9 9 0 0 1 0 12" />,
  download: <path d="M12 3v12m-5-5 5 5 5-5M4 16v3a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-3" />,
  code: <path d="m7 7-5 5 5 5M17 7l5 5-5 5M14 4l-4 16" />,
  expand: <path d="M4 9V4h5m6 0h5v5M4 15v5h5m6 0h5v-5" />,
  browser: <><rect x="2" y="4" width="20" height="16" rx="3" /><path d="M2 9h20M6 6.5h.1m3 0h.1" /></>,
  key: <path d="M14 14a6 6 0 1 0-4-4L3 17v4h4v-3h3v-2zM16 7l1 1" />,
  refresh: <path d="M20 10a8 8 0 1 0-.5 6m.5-6V4m0 6h-6" />,
  logout: <path d="M10 4H6a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h4m0-8h11m-5-5 5 5-5 5" />,
};

export function Icon({ name }: { name: keyof typeof glyphs }) {
  return <svg className="icon" aria-hidden="true" viewBox="0 0 24 24" fill="none"
    stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">{glyphs[name]}</svg>;
}
