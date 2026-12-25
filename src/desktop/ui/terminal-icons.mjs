// Local line icons and a shared symbol. Labels remain native, selectable text.
const svgNS='http://www.w3.org/2000/svg';
const glyph={
  play:'M6 4q0-1 1-.5l13 8q1 .5 0 1l-13 8q-1 .5-1-.5Z',pause:'M8 5v14m8-14v14',
  'flask-conical':'M9 3h6m-5 0v6L4 19q-1 2 2 2h12q3 0 2-2L14 9V3M8 13h8',
  'chevron-left':'M15 5l-7 7 7 7','chevron-right':'M9 5l7 7-7 7','chevron-down':'M5 9l7 7 7-7','chevron-up':'M5 15l7-7 7 7',
  signal:'M4 20v-2m5 2v-6m5 6V9m5 11V4',
  waypoints:'M3 18V7m18 11V7M1 18h22M3 8q9 13 18 0M7 13v5m10-5v5M12 14v4',
  'book-heart':'M19 21H6a3 3 0 0 1-3-3V6a3 3 0 0 1 3-3h13v13H6a2.5 2.5 0 0 0 0 5m12-5v5M11 13 8 10q-2-4 3-3 5-1 3 3Z',
  'library-big':'M4 4v16m4-16v16m4-16v16M15 5l4-1 3 15-4 1Z',
  'messages-square':'M14 3H5Q3 3 3 5v12l4-3h7q2 0 2-2V5Q16 3 14 3ZM8 17q0 2 2 2h7l4 3V10q0-2-2-2',
  'panels-top-left':'M5 3h14q2 0 2 2v14q0 2-2 2H5q-2 0-2-2V5q0-2 2-2ZM3 9h18M9 9v12',
  brain:'M12 5Q9 1 6 4Q4 5 5 8 1 9 3 14q-2 4 3 5 3 5 6 0V5q3-4 6-1 2 2 1 4 4 1 2 6 2 4-3 5-3 5-6 0M5 8q3 0 3 3M19 8q-3 0-3 3M4 15q3 1 4-1m12 1q-3 1-4-1',
  blocks:'M3 4h7v7H3ZM3 14h7v7H3ZM13 14h7v7h-7ZM13 7l5-5 5 5-5 5Z',
  inbox:'M6 4h12l4 10v5q0 1-1 1H3q-1 0-1-1v-5ZM2 14h6l2 3h4l2-3h6',
  'settings-2':'M3 7h3m6 0h9M3 17h9m6 0h3M12 7a3 3 0 1 1-6 0 3 3 0 1 1 6 0m6 10a3 3 0 1 1-6 0 3 3 0 1 1 6 0',
  check:'M5 12l5 5L20 6','check-circle-2':'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0M7 12l3 3 7-7',
  activity:'M2 12h5l3-8 4 16 3-8h5','clock-3':'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0M12 6v6h5',
  'circle-alert':'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0M12 7v6m0 3v.5',
  'circle-dashed':'M10 2.2q2-.4 4 0m3 1.1q2 1 3.4 3.2m1.4 3.5q.4 2 0 4m-1.3 3q-1 2-3.4 3.5M14 21.8q-2 .4-4 0m-3-1.3Q5 19.5 3.5 17m-1.3-3q-.4-2 0-4m1.3-3Q4.5 5 7 3.5',
  hexagon:'M12 2l9 5v10l-9 5-9-5V7ZM3 7l9 5 9-5m-9 5v10',
  'shield-check':'M12 2Q6 6 3 6v5q1 8 9 11 8-3 9-11V6q-3 0-9-4ZM8 12l3 3 5-6',
  'shield-alert':'M12 2Q6 6 3 6v5q1 8 9 11 8-3 9-11V6q-3 0-9-4ZM12 8v5m0 3v.2',
  'alert-triangle':'M11 4Q12 2 13 4L22 19Q23 21 21 21H3Q1 21 2 19ZM12 9v5m0 3v.2',
  folder:'M3 5h6l3 3h9v12H3Z',
  'folder-check':'M3 5h6l3 3h9v12H3ZM9 14l2 2 4-4',
  'user-round':'M16 7a4 4 0 1 1-8 0 4 4 0 1 1 8 0M4 21a8 7 0 0 1 16 0',
  'users-round':'M13 8a4 4 0 1 1-8 0 4 4 0 1 1 8 0M2 21a7 6 0 0 1 14 0m0-17q6 4 0 8m2 3q4 1 4 6',
  'list-checks':'M2 6l2 2 4-5m3 3h11M2 15l2 2 4-5m3 3h11m-11 5h7',
  'arrow-up-right':'M6 18 18 6M6 6h12v12','arrow-left':'M4 12h16M4 12l6-6m-6 6 6 6',
  'octagon-pause':'M8 2h8l6 6v8l-6 6H8l-6-6V8ZM10 8v8m4-8v8',
  palette:'M12 2Q1 3 2 13q2 10 12 9 2-1 0-4-2-3 4-3 5 0 4-5-2-8-10-8ZM7 13v.1M9 8v.1m4-2v.1m4 3v.1',
  'file-check-2':'M5 2h10l5 5v15H5ZM14 2v6h6M8 14l3 3 5-6',
  image:'M3 3h18v18H3ZM3 17l5-5 4 4 5-6 4 5M10 8a1.5 1.5 0 1 1-3 0 1.5 1.5 0 1 1 3 0',
  lock:'M5 10h14v11H5ZM8 10V7a4 4 0 1 1 8 0v3M12 14v3',
  dices:'M4 3h12q2 0 2 2v12q0 2-2 2H4q-2 0-2-2V5q0-2 2-2ZM6 7v.2M10 11v.2m4 4v.2M22 8v11q0 3-3 3H8',
  film:'M3 3h18v18H3ZM7 3v18M17 3v18M3 8h4m10 0h4M3 16h4m10 0h4M7 12h10',
  'gamepad-2':'M8 5h8q5 0 6 12 0 4-4 2l-4-4h-4l-4 4q-4 2-4-2Q3 5 8 5ZM6 10h4m-2-2v4m7-1v.2m3-2v.2',
  network:'M9 2h6v6H9ZM2 16h7v6H2ZM15 16h7v6h-7ZM12 8v4M5 16v-4h14v4',
  info:'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0M12 11v6m0-10v.1',
  sun:'M17 12a5 5 0 1 1-10 0 5 5 0 1 1 10 0M12 1v2m0 18v2M1 12h2m18 0h2M4 4l1.5 1.5m13 13L20 20M4 20l1.5-1.5m13-13L20 4',
  moon:'M20.5 15A10 10 0 0 1 9 3 9.5 9.5 0 1 0 20.5 15Z',
  feather:'M3 21 16 8M7 17V9L14 3a5 5 0 0 1 7 7l-7 7H7ZM10 14h7',
  'panel-left-close':'M3 3h18v18H3ZM9 3v18m8-6-3-3 3-3',
  'panel-right':'M5 3h14q2 0 2 2v14q0 2-2 2H5q-2 0-2-2V5q0-2 2-2ZM15 3v18',
  'book-open':'M12 6Q7 3 2 5v14q5-2 10 1 5-3 10-1V5q-5-2-10 1v14',
  'user-plus':'M14 8a4 4 0 1 1-8 0 4 4 0 1 1 8 0M2 21a8 7 0 0 1 16 0m1-14v6m-3-3h6',
  search:'M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0m-2 5 6 6',
  plus:'M12 4v16M4 12h16',x:'M6 6l12 12M18 6 6 18',
  copy:'M9 8h10q2 0 2 2v9q0 2-2 2H9q-2 0-2-2v-9q0-2 2-2ZM16 5q0-2-2-2H5Q3 3 3 5v9q0 2 2 2',
  paperclip:'M20.5 11.5 12 20a6 6 0 0 1-8.5-8.5l8.3-8.3a4 4 0 0 1 5.7 5.7L9 17.4a2 2 0 0 1-2.8-2.8l7.9-7.9',
  'arrow-up':'M12 20V4M5 11l7-7 7 7','arrow-down':'M12 4v16M5 13l7 7 7-7',
  stop:'M6 5h12q1 0 1 1v12q0 1-1 1H6q-1 0-1-1V6q0-1 1-1Z',
  menu:'M3 6h18M3 12h18M3 18h18'
 };
 glyph['lock-keyhole']=glyph.lock;
export function icon(key) {
 const svg=document.createElementNS(svgNS,'svg'),path=document.createElementNS(svgNS,'path');
 svg.setAttribute('class','uiIcon');
 svg.setAttribute('viewBox','0 0 24 24');
 svg.setAttribute('aria-hidden','true');
 path.setAttribute('d',glyph[key] || glyph.info);
 svg.append(path);
 return svg;
}
export function landscape(page) {
 const svg=document.createElementNS(svgNS,'svg'),use=document.createElementNS(svgNS,'use');
 svg.setAttribute('class','bridgeLandscape');
 svg.setAttribute('aria-hidden','true');
 const symbol=({soul:'libraryLandscape',knowledge:'libraryLandscape',
  memory:'starLandscape',extensions:'extensionLandscape',inbox:'mailLandscape'})[page]||'bridgeLandscape';
 use.setAttribute('href','#'+symbol);
 svg.append(use);
 return svg;
}
