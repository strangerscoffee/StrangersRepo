import { noteDrawing } from './note-drawings.js';

// Every coffee's place to stand. The drawings share a 400 by 320 stage: the bag covers x 110 to 290 and
// stands on y 296, and the background carries on above y 0 for taller frames. Colours are in norwich-shop.css.
const ink = 'stroke="var(--note-line)" stroke-width="1.6" stroke-linejoin="round" stroke-linecap="round"';
const fill = (d, colour, extra = ink) => `<path d="${d}" fill="${colour}" ${extra}/>`;
const wash = (colour = 'var(--sky)') => `<path d="M-60-200H460V330H-60Z" fill="${colour}"/>`;
const ground = (y, dip = -14, colour = 'var(--ground)') => fill(`M-60 ${y}Q200 ${y + dip * 2} 460 ${y}V340H-60Z`, colour);
const cloud = (x, y, size) => `<g class="scene-loop scene-cloud"><path transform="translate(${x} ${y}) scale(${size})" d="M0 0c-14 0-14-17 0-17 2-14 24-16 28-3 12-5 22 4 17 13 9 1 8 7 0 7Z" fill="var(--cloud)"/></g>`;
const mist = (x, y, size) => `<g class="scene-loop scene-cloud"><path transform="translate(${x} ${y}) scale(${size})" d="M-70 6C-60-6-46-8-34-4-24-18 0-18 8-6 22-14 40-10 46 0 62-4 78 0 84 6 40 14-30 14-70 6Z" fill="var(--cloud)" opacity=".82"/></g>`;
const swift = (x, y, size) => `<g class="scene-loop scene-swift"><g transform="translate(${x} ${y}) scale(${size})"><path class="scene-loop scene-wing" d="M-16-7Q-6-8 0 0 6-8 16-7 6-4 1 5L0 9-1 5Q-6-4-16-7Z" fill="var(--note-line)"/></g></g>`;
const star = (x, y, size, extra = '') => `<path class="scene-loop scene-twinkle" transform="translate(${x} ${y}) scale(${size})" d="M0-11 3-3 11-3 5 2 7 10 0 5-7 10-5 2-11-3-3-3Z" fill="#ffd34d" ${extra}/>`;
const pine = (x, y, size, colour) => `<g transform="translate(${x} ${y}) scale(${size})" ${ink}><path d="M-4 0v-12h8V0Z" fill="#7a5138"/><path d="M0-92-18-60h9l-15 25h12l-18 25h60L12-35h12L9-60h9Z" fill="${colour}"/><path d="M-5-62l2 5M5-56l2 5M-9-34l2 5M4-36l2 5M-14-16l2 4M0-18l2 4M12-18l2 4" stroke="#fff" stroke-opacity=".75"/></g>`;
const dots = (points, colour, width) => `<path d="${points.map(([x, y]) => `M${x} ${y}h.1`).join('')}" fill="none" stroke="${colour}" stroke-width="${width}" stroke-linecap="round"/>`;
// Heaped coffee cherries, drawn as three paths rather than a node for each.
const heap = (x, y, width, rows) => {
  const layers = [[], [], []];
  for (let row = 0; row < rows; row++) {
    const count = Math.max(1, Math.round((width - row * 15) / 9.5));
    for (let i = 0; i < count; i++) layers[(i * 2 + row) % 3].push([x + (i - (count - 1) / 2) * 9.5, y - row * 7 - (i % 2) * 2]);
  }
  const all = layers.flat();
  return dots(all, 'var(--note-line)', 12.6) + dots(layers[0], '#c8323c', 10) + dots(layers[1], '#a81f35', 10) + dots(layers[2], '#e0574b', 10);
};
const litWindows = points => points.map(([x, y]) => `<rect class="scene-window" x="${x}" y="${y}" width="6" height="9" rx="1" fill="#ffd977"/>`).join('');
const coffeeLeaf = (x, y, angle, size, colour) => `<g transform="translate(${x} ${y}) rotate(${angle}) scale(${size})"><path d="M0 0C14-20 44-21 66-2 46 17 15 17 0 0Z" fill="${colour}" ${ink}/><path d="M2 0h58M16-1l7-9M30-1l7-9M44-1l6-7M16 1l7 8M30 1l7 8M44 1l6 6" fill="none" stroke="var(--note-line)" stroke-width="1" opacity=".5"/></g>`;
const cane = (x, height, lean, index) => {
  const joints = Array.from({ length: Math.floor(height / 24) }, (_, i) => `M-4.500 ${-(i + 1) * 24}q4.500 3 9 0`).join('');
  // Long, narrow grass blades: some off the stalk, then a tuft of upright ones at the top.
  const blade = (y, reach, rise, side) => `M0 ${-y}Q${side * reach * .35} ${-y - rise} ${side * reach} ${-y - rise * .35}Q${side * reach * .4} ${-y - rise * .78} 0 ${-y + 7}Z`;
  return `<g transform="translate(${x} 278) rotate(${lean})"><g class="scene-loop scene-sway" data-step="${index % 3}" ${ink}>
    <path d="${blade(height * .55, 34, 40, 1)}${blade(height * .7, 36, 44, -1)}" fill="var(--blade)"/><path d="M-4.500 0V-${height}h9V0Z" fill="var(--cane)"/><path d="${joints}" fill="none"/>
    <path d="${blade(height - 6, 40, 62, -1)}${blade(height - 6, 38, 66, 1)}${blade(height, 20, 88, -1)}${blade(height, 16, 96, 1)}" fill="var(--blade)"/></g></g>`;
};
const crate = (x, y, width) => `${heap(x + width / 2, y - 3, width - 10, 3)}<g ${ink}><path d="M${x} ${y}h${width}l-5 44H${x + 5}Z" fill="var(--crate)"/><path d="M${x - 3} ${y - 4}h${width + 6}v9H${x - 3}Z" fill="var(--crate-lip)"/>${Array.from({ length: Math.floor((width - 14) / 13) }, (_, i) =>
  `<path d="M${x + 12 + i * 13} ${y + 14}v20" stroke-width="4" opacity=".75"/>`).join('')}</g>`;
const basket = (x, y) => `${heap(x, y - 34, 78, 4)}<g ${ink}><path d="M${x - 48} ${y - 36}h96l-14 38h-68Z" fill="#f7ead2"/>${[0, 1, 2].map(row => `<path d="M${x - 44 + row * 4.500} ${y - 28 + row * 11}h${88 - row * 9}" stroke="${row % 2 ? '#e4687e' : '#2fa79d'}" stroke-width="8" stroke-dasharray="8 8" stroke-linecap="butt"/>`).join('')}<path d="M${x - 48} ${y - 36}h96l-14 38h-68Z" fill="none"/><path d="M${x - 50} ${y - 40}h100v6h-100Z" fill="#d9a25f"/></g>`;

const scenes = {
  'fine-city-blend': () => `${wash()}<circle cx="326" cy="60" r="25" fill="var(--sun)"/><path d="M-60 158Q100 120 200 150T460 146V320H-60Z" fill="var(--haze)" opacity=".7"/>${cloud(14, 40, 1)}
    <g class="scene-rise">${fill('M-60 262v-58h60v-8l18-12 18 12v-14h22v14l14-10 14 10v66ZM270 262v-50h20v-14l16-10 16 10v8h138v56Z', 'var(--far)')}
    <g fill="var(--mid)" ${ink}><path d="M-60 262v-56h62l6-18h44v-44h5l3-9 3 9h2L71 50 77 144h2l3-9 3 9h5v44h34v74Z"/><path d="M71 50v94M52 158h38M-60 206H52v56M90 206h34M58 188v-20q5-9 10 0v20M74 188v-20q5-9 10 0v20" fill="none" stroke-width="1"/>
    <path d="M296 262v-94h7v8h8v-8h8v8h8v-8h8v8h8v-8h8v8h8v-8h8v8h7v86Z"/><path d="M304 262v-60q6-9 12 0v60M326 262v-60q6-9 12 0v60M348 262v-60q6-9 12 0v60" fill="none" stroke-width="1"/><path d="M372 262V136l9-14 9 14v126Z"/><circle cx="381" cy="150" r="5.500" fill="#fff6dc"/></g>
    ${litWindows([[8, 218], [22, 218], [36, 218], [60, 174], [76, 174], [60, 206], [76, 206], [98, 218], [306, 220], [329, 212], [351, 224], [378, 178], [378, 198]])}</g>
    ${swift(124, 62, .9)}${swift(98, 22, .7)}${swift(26, 96, .6)}${fill('M-60 258h520v82H-60Z', 'var(--ground)')}<path d="M-60 276h520M40 258v18M130 258v18M220 258v18M310 258v18M-60 298h520M90 276v22M180 276v22M270 276v22M360 276v22" stroke="var(--note-line)" opacity=".25"/>`,

  'cherry-bomb': () => `${wash()}<g class="scene-burst"><path d="${Array.from({ length: 18 }, (_, i) => {
    const point = angle => `${(200 + 420 * Math.sin(angle)).toFixed(1)} ${(170 - 420 * Math.cos(angle)).toFixed(1)}`;
    return `M200 170L${point(i * Math.PI / 9 - .036)} ${point(i * Math.PI / 9 + .036)}Z`;
  }).join('')}" fill="var(--haze)"/>${fill('M200 14l24 48 46-26 1 53 53 0-26 45 46 27-46 26 26 45-53 0-1 53-46-25-24 46-24-46-46 25-1-53-53 0 26-45-46-26 46-27-26-45 53 0 1-53 46 26Z', 'var(--sun)')}</g>${ground(268, -11)}`,

  'twin-peaks-blend': () => `${wash()}<g class="scene-rise"><circle cx="200" cy="128" r="124" fill="var(--sun)" opacity=".45"/><circle cx="200" cy="128" r="104" fill="var(--sun)"/></g>${cloud(318, 44, 1)}${cloud(14, 58, .8)}
    <path d="M-60 214Q60 180 120 200T260 190T460 200V280H-60Z" fill="var(--far)"/><g ${ink}><path d="M-52 280 66 96 184 280Z" fill="var(--mid)"/><path d="M216 280 332 76 452 280Z" fill="var(--mid)"/><path d="M66 96 96 280M66 96 42 160 54 280M46 176 12 280M86 170 130 280M332 76 354 280M332 76 304 146 318 280M300 166 262 280M352 160 394 280" fill="none" stroke-width="2.200"/><path d="M66 96 50 121l9 5 8-7 9 9 6-4ZM332 76 314 107l11 5 8-8 10 9 6-5Z" fill="#fff"/></g>
    ${ground(262, -7)}`,

  'bom-jesus': () => `${wash()}${cloud(16, 66, 1.4)}${cloud(306, 40, 1.3)}${cloud(334, 104, .8)}${fill('M-60 150Q90 128 190 140T460 134V180H-60Z', 'var(--far)')}${fill('M-60 160H460V290H-60Z', 'var(--soil)')}
    <g fill="var(--mid)" ${ink}>${[-11, -9, -7, -5, -3.2, -1.7, -.4, .9, 2.2, 3.9, 5.8, 7.8, 9.8].map(k => `<path d="M${200 + k * 17} 160h9L${200 + k * 62 + 44} 290h-46Z"/>`).join('')}</g>
    <path d="${[-11, -9, -7, -5, -3.2, -1.7, -.4, .9, 2.2, 3.9, 5.8, 7.8, 9.8].map(k => `M${200 + k * 17 + 5} 162L${200 + k * 62 + 20} 288`).join('')}" stroke="var(--row)" stroke-width="5" stroke-dasharray="3 6" fill="none"/>
    <ellipse class="scene-loop scene-shade" cx="40" cy="214" rx="110" ry="28" fill="var(--note-line)" opacity=".2"/>${ground(268, -6)}`,

  'house-blend': () => `${wash()}<g ${ink}><path d="M24 14H376V262H24Z" fill="var(--frame)"/><path d="M36 26H194V252H36ZM206 26H364V252H206Z" fill="var(--glass)"/></g>${cloud(52, 84, .9)}${cloud(306, 72, .9)}${fill('M36 206l18-14 18 14v-10l22-16 22 16v14h78v42H36ZM206 210h84l20-18 20 18v-8h34v50H206Z', 'var(--far)')}<path d="M36 138H194M206 138H364" stroke="var(--frame)" stroke-width="7"/>
    ${fill('M-60-200H44V0q8 90-30 170l-74 10ZM460-200H356V0q-8 90 30 170l74 10Z', 'var(--curtain)')}<path d="M18-60q8 130-10 226M382-60q-8 130 10 226" fill="none" stroke="var(--note-line)" opacity=".35"/>${fill('M-60 256H460V340H-60Z', 'var(--ground)')}<path d="M-60 274h520" stroke="var(--note-line)" opacity=".3"/>
    <g transform="translate(92 262) scale(.9)" ${ink}><g class="scene-steam" fill="none" stroke="var(--cloud)" stroke-width="3"><path class="scene-loop" d="M-9-46q-6-8 0-15t0-14"/><path class="scene-loop" d="M5-46q-6-8 0-15t0-14"/></g><path d="M18-31c15-3 17 20-1 20" fill="none" stroke-width="5"/><path d="M-21-38h41L17 0h-35Z" fill="#fff"/><ellipse cy="-38" rx="20.500" ry="4.500" fill="#6b3f2a"/><path d="M-20-20h38" stroke="#0b5cc4" stroke-width="3"/></g>`,

  'christmas-blend': () => `${wash()}<path d="M-60 176Q90 130 200 160T460 150V320H-60Z" fill="var(--haze)"/>${pine(114, 250, 1.25, '#4f9a83')}${pine(292, 250, 1.35, '#4f9a83')}${fill('M-60 240Q120 212 230 234T460 226V340H-60Z', 'var(--far)')}${pine(12, 284, 1.5, '#1f6f5c')}${pine(56, 270, 2, '#e2655a')}${pine(394, 286, 1.5, '#e2655a')}${pine(348, 270, 2.15, '#1f6f5c')}${star(56, 84, 1, ink)}${star(348, 70, 1, ink)}${ground(276, -12)}`,

  'boozy-santa-blend': () => `${wash()}<path d="M-40-200V120M0-200V120M40-200V120M80-200V120M120-200V120M160-200V120M200-200V120M240-200V120M280-200V120M320-200V120M360-200V120M400-200V120" stroke="var(--haze)" stroke-width="14"/>
    <g ${ink}><path d="M10 104H390V264H10Z" fill="var(--mid)"/><path d="M10 128H390M10 152H390M10 176H390M10 200H390M10 224H390M10 248H390M40 104v24M100 104v24M300 104v24M360 104v24M22 128v24M70 128v24M330 128v24M378 128v24M40 152v24M360 152v24M22 176v24M60 176v24M340 176v24M378 176v24M40 200v24M360 200v24M22 224v24M60 224v24M340 224v24M378 224v24" fill="none" stroke-width="1" opacity=".4"/><path d="M78 264v-76q0-36 40-36h164q40 0 40 36v76Z" fill="#2b1418"/><path d="M-6 88H406v16H-6Z" fill="var(--shelf)"/></g>
    <path d="M84 262v-70q0-32 36-32h160q36 0 36 32v70Z" fill="#f07a2c" opacity=".38"/><g class="scene-loop scene-flame"><path d="M82 264c-4-26 14-34 10-60 18 16 26 38 20 60ZM318 264c4-26-14-34-10-60-18 16-26 38-20 60Z" fill="#f28b2e"/><path d="M90 264c0-16 8-20 7-36 9 10 13 24 10 36ZM310 264c0-16-8-20-7-36-9 10-13 24-10 36Z" fill="#ffd34d"/></g>
    ${fill('M-20 6Q90 60 200 10 310 60 420 6l2 12Q310 78 200 26 90 78-22 18Z', '#2d6b56')}<path d="M20 26h.1M66 40h.1M112 42h.1M156 32h.1M244 32h.1M288 42h.1M334 40h.1M380 26h.1" stroke="var(--note-line)" stroke-width="13" stroke-linecap="round"/><path d="M20 26h.1M112 42h.1M244 32h.1M334 40h.1" stroke="#e2404a" stroke-width="10" stroke-linecap="round"/><path d="M66 40h.1M156 32h.1M288 42h.1M380 26h.1" stroke="#ffd34d" stroke-width="10" stroke-linecap="round"/>
    <g ${ink}><path d="M342 100h26v38q0 10 14 14 8 14-10 16-28 2-30-20Z" fill="#e2404a"/><path d="M338 96h34v14h-34Z" fill="#fff"/><path d="M30 88V64h12v24ZM52 88V52h12v36Z" fill="#fff3dd"/></g><g class="scene-loop scene-flame"><path d="M36 64c-7-8 0-10 0-18 7 8 7 13 0 18ZM58 52c-7-8 0-10 0-18 7 8 7 13 0 18Z" fill="#ffd34d"/></g>${ground(266, -4)}`,

  'roasters-blend': () => `${wash()}<path d="M-60 24h520M-60 58h520M-60 92h520M-60 126h520M-60 160h520M-60 194h520M-60 228h520M-20 24v34M40 24v34M340 24v34M400 24v34M10 58v34M380 58v34M-20 92v34M340 92v34M400 92v34M380 126v34M340 160v34M400 160v34M380 194v34" stroke="var(--haze)" stroke-width="2"/>
    ${fill('M300 30q0-24 34-24t34 24v84h-68Z', 'var(--glass)')}<path d="M334 6v108M300 58h68" stroke="var(--note-line)" stroke-width="2"/>${fill('M292 130h120v8H292ZM292 196h120v8H292Z', 'var(--shelf)')}
    <g ${ink}><path d="M306 130v-6h14v6ZM328 130c-4-16 0-20 4-20h18c4 0 8 4 4 20ZM364 130v-16h20v16Z" fill="#d9b27a"/><path d="M302 196c-6-28 0-38 6-38h26c6 0 12 10 6 38ZM350 196c-6-26 0-34 6-34h24c6 0 12 8 6 34Z" fill="#cfa56b"/><path d="M308 158q13 6 26 0M356 162q12 6 24 0" fill="none"/></g>
    <g ${ink}><path d="M44-200V92h20V-200Z" fill="var(--metal)"/><path d="M28 56h52L66 104H42Z" fill="var(--metal)"/><path d="M-4 110q0-12 12-12h86q12 0 12 12v116H-4Z" fill="var(--mid)"/><path d="M4 226h16v40H4ZM84 226h16v40H84Z" fill="var(--metal)"/><circle cx="51" cy="164" r="44" fill="var(--metal)"/><circle cx="51" cy="164" r="34" fill="#3a231b"/></g>
    <g class="scene-loop scene-turn"><path d="M51 132v64M19 164h64" stroke="var(--metal)" stroke-width="4"/><path d="M36 148h.1M66 150h.1M40 182h.1M64 178h.1M51 143h.1M31 170h.1M72 166h.1" stroke="#a8693c" stroke-width="9" stroke-linecap="round"/></g><circle cx="51" cy="164" r="7" fill="var(--metal)" ${ink}/>
    ${fill('M-60 262H460V340H-60Z', 'var(--ground)')}<path d="M-60 284h520M-60 306h520M60 262v22M180 262v22M320 262v22M20 284v22M120 284v22M260 284v22M380 284v22" stroke="var(--note-line)" opacity=".25"/>`,

  'half-caff-blend': () => `${wash()}<path d="M200-200H460V330H200Z" fill="var(--night)"/><g class="scene-rise"><g fill="none" stroke="#ffd977" stroke-width="4" stroke-linecap="round"><circle cx="62" cy="80" r="29" fill="#ffc94f" stroke="none"/><path class="scene-loop scene-twinkle" d="M62 38v-9M62 131v-9M20 80h-9M113 80h-9M32 50l-6-6M98 116l-6-6M92 50l6-6M26 116l6-6"/></g><path d="M344 46a34 34 0 1 0 24 56 31 31 0 0 1-24-56Z" fill="#fbeec4"/></g>
    ${star(306, 38, .5)}${star(384, 60, .4)}${star(312, 140, .45)}${star(376, 128, .35)}${star(300, 90, .3)}${cloud(10, 144, .8)}
    ${fill('M-60 210Q60 160 200 204V330H-60Z', 'var(--far)')}${fill('M200 204Q330 160 460 210V330H200Z', 'var(--night-far)')}${fill('M-60 246Q80 214 200 246V330H-60Z', 'var(--mid)')}${fill('M200 246Q320 214 460 246V330H200Z', 'var(--night-mid)')}${fill('M-60 270Q100 262 200 268V340H-60Z', 'var(--ground)')}${fill('M200 268Q300 262 460 270V340H200Z', 'var(--night-ground)')}`,

  'ethiopia-idido-anaerobic-natural': () => `${wash()}<circle cx="336" cy="66" r="25" fill="var(--sun)"/>${fill('M-60 170Q30 116 110 158T270 150T460 140V270H-60Z', 'var(--far)')}
    ${[[14, 1], [40, .8], [312, .85], [346, 1.05], [384, .9]].map(([x, size]) => `<g transform="translate(${x} 196) scale(${size})" ${ink}><path d="M-2 0v-40h4V0Z" fill="#8a5a3c"/><path d="M0-86c-22 0-26 20-20 32 6 12 34 12 40 0 6-12 2-32-20-32Z" fill="var(--mid)"/></g>`).join('')}${fill('M-60 192Q200 176 460 192V330H-60Z', 'var(--soil)')}
    <g ${ink}>${[[208, 0], [240, 1]].map(([y, front]) => `<path d="M-50 ${y + 8}v${24 + front * 8}M6 ${y + 8}v${24 + front * 8}M104 ${y + 8}v${24 + front * 8}M296 ${y + 8}v${24 + front * 8}M394 ${y + 8}v${24 + front * 8}" stroke-width="4"/><path d="M-60 ${y}H116l-8 12H-60ZM284 ${y}H460v12H292Z" fill="#e3b678"/>`).join('')}</g>
    ${[205, 237].map(y => dots(Array.from({ length: 17 }, (_, i) => [-52 + i * 10, y - i % 2 * 2]).concat(Array.from({ length: 17 }, (_, i) => [292 + i * 10, y - i % 2 * 2])), 'var(--note-line)', 11) + dots(Array.from({ length: 9 }, (_, i) => [-52 + i * 20, y]).concat(Array.from({ length: 9 }, (_, i) => [292 + i * 20, y])), '#c8323c', 8.5) + dots(Array.from({ length: 8 }, (_, i) => [-42 + i * 20, y - 2]).concat(Array.from({ length: 8 }, (_, i) => [302 + i * 20, y - 2])), '#8f2a3c', 8.5)).join('')}
    <g ${ink}><path d="M20 10v200M380 10v200" stroke-width="5"/><g class="scene-loop scene-cloth"><path d="M-60 0Q20 26 100 2 200 34 300 2 380 26 460 0V20Q380 50 300 24 200 56 100 24 20 50-60 20Z" fill="var(--cloth)"/><path d="M-20 10v24M60 14v26M140 14v22M260 14v22M340 14v26M420 10v24" stroke="#fff" stroke-width="7" stroke-opacity=".6"/></g></g>${ground(276, -6)}`,

  rocko: () => `${wash()}<circle cx="200" cy="76" r="60" fill="var(--sun)"/>${cloud(18, 60, 1)}${cloud(322, 48, 1)}${fill('M-60 200 20 96 60 130 104 80 200 180 290 84 340 126 384 92 460 190V270H-60Z', 'var(--far)')}<path d="M20 96 34 190M104 80 90 180M104 80l26 90M290 84l-14 90M290 84l22 96M384 92l-10 90" fill="none" stroke="var(--note-line)" opacity=".4"/>${fill('M-60 206Q60 170 200 200T460 196V300H-60Z', 'var(--mid)')}
    ${ground(256, -5)}<path d="M-60 270h520M-60 286h520M-60 302h520" stroke="var(--weave)" stroke-width="5" stroke-dasharray="16 12"/>${basket(56, 262)}${basket(344, 262)}`,

  anserma: () => `${wash()}${fill('M-60 160Q20 70 96 128T220 120T330 90T460 150V270H-60Z', 'var(--far)')}${mist(60, 134, .9)}${mist(330, 116, .9)}${fill('M-60 200Q60 160 180 196T460 180V280H-60Z', 'var(--mid)')}
    ${ground(256, -4)}${crate(22, 156, 78)}${crate(-14, 222, 98)}${crate(64, 230, 60)}${crate(304, 150, 80)}${crate(284, 226, 72)}${crate(346, 218, 92)}`,

  'colombia-campo-santo-washed': () => `${wash()}<circle cx="82" cy="54" r="22" fill="var(--sun)"/>${fill('M-60 130 30 60 112 128 210 60 318 40 460 130V270H-60Z', 'var(--haze)')}${mist(40, 122, 1)}${mist(340, 100, 1.1)}${fill('M-60 190Q20 104 108 160T300 130T460 170V280H-60Z', 'var(--far)')}
    <path d="M-40 184q60-50 130-28M-30 200q60-44 124-24M302 150q60-14 130 22M300 168q60-14 130 20" fill="none" stroke="var(--row)" stroke-width="5" stroke-dasharray="4 5" stroke-linecap="round"/>${mist(336, 172, .9)}${fill('M-60 236Q60 176 200 226T460 206V300H-60Z', 'var(--mid)')}
    ${fill('M8 274C64 262 100 256 96 246S30 236 34 226 74 214 84 206L88 208C82 218 46 220 46 227S112 234 114 246 82 266 40 276ZM400 274C340 262 306 256 308 246S366 238 364 228 336 218 330 210L334 209C344 215 376 218 377 228S324 240 324 247 372 262 430 274Z', 'var(--track)')}
    ${[[14, 214], [310, 226], [376, 190]].map(([x, y]) => `<g transform="translate(${x} ${y})" ${ink}><path d="M0 0v-12h20V0Z" fill="#fff6e6"/><path d="M-4-12 10-22 24-12Z" fill="#d9603f"/><path d="M8 0v-7h5v7" fill="none"/></g>`).join('')}${ground(270, -7)}`,

  decaf: () => `${wash()}<circle cx="336" cy="64" r="42" fill="#fbeec4" opacity=".18"/><circle cx="336" cy="64" r="29" fill="#fbeec4"/><path d="M326 54h.1M344 70h.1M340 52h.1" stroke="#e2cf96" stroke-width="8" stroke-linecap="round"/>${star(40, 30, .4)}${star(98, 18, .3)}${star(286, 22, .35)}${star(384, 122, .3)}
    ${fill('M-60 180Q80 130 200 170T460 156V280H-60Z', 'var(--far)')}${fill('M-60 226Q80 196 200 222T460 210V290H-60Z', 'var(--mid)')}${cane(4, 150, -4, 0)}${cane(96, 128, 3, 1)}${cane(52, 172, -1, 2)}${cane(304, 124, -3, 1)}${cane(394, 146, 4, 0)}${cane(350, 164, 1, 2)}${ground(270, -7)}`,

  'honduras-rosalina-ramos-natural': () => `${wash()}${fill('M-60 170 30 92 90 140 160 84 250 146 330 80 400 130 460 100V280H-60Z', 'var(--far)')}${fill('M-60 214Q80 176 200 206T460 192V290H-60Z', 'var(--mid)')}
    <g class="scene-loop scene-dapple" fill="var(--sun)"><ellipse cx="70" cy="222" rx="34" ry="9"/><ellipse cx="330" cy="212" rx="38" ry="9"/><ellipse cx="24" cy="246" rx="26" ry="7"/><ellipse cx="376" cy="242" rx="28" ry="7"/></g>
    <g class="scene-loop scene-bough"><path d="M-60-20Q30 10 74 74T110 160M460-30Q366 4 326 66T300 140" fill="none" stroke="var(--note-line)" stroke-width="7" stroke-linecap="round"/><path d="M-60-20Q30 10 74 74T110 160M460-30Q366 4 326 66T300 140" fill="none" stroke="#8a5a3c" stroke-width="4" stroke-linecap="round"/>
    ${[[0, 4, 100, 1], [10, 6, -14, 1.05], [44, 34, 118, 1.05], [48, 38, 4, 1], [74, 74, 128, 1.1], [78, 78, 20, .7], [96, 116, 126, .95], [388, 6, 82, 1], [380, 8, 194, 1.05], [354, 30, 62, 1.05], [350, 34, 176, 1], [326, 66, 52, 1.1], [310, 106, 54, .95], [150, -22, 20, 1.1], [250, -22, 160, 1.1]].map(([x, y, angle, size], i) => coffeeLeaf(x, y, angle, size, i % 2 ? 'var(--leaf)' : 'var(--leaf-dark)')).join('')}
    ${dots([[52, 46], [62, 54], [50, 58], [84, 92], [94, 98], [82, 104], [346, 44], [336, 54], [350, 56], [318, 86], [310, 96], [322, 98]], 'var(--note-line)', 14)}${dots([[52, 46], [84, 92], [82, 104], [336, 54], [318, 86], [322, 98]], '#c8323c', 11.4)}${dots([[62, 54], [50, 58], [94, 98], [346, 44], [350, 56], [310, 96]], '#a9c26a', 11.4)}</g>${ground(264, -6)}`,
};

const snow = () => [[24, 5.6], [24, 3.4]].map(([count, width], layer) => {
  const flakes = Array.from({ length: count }, (_, i) => [(i * 61 + layer * 37) % 440 - 20, (i * 83 + layer * 29) % 400 - 70]);
  return `<g class="scene-loop scene-snow" data-layer="${layer}">${dots(flakes.concat(flakes.map(([x, y]) => [x, y - 400])), '#fff', width)}</g>`;
}).join('');
const brandyFlame = '<g transform="translate(54 262)"><g class="scene-loop scene-flame"><path d="M-22 0C-30-16-14-20-18-34-6-28-4-20-4-14 0-24-4-32 2-44 12-32 8-22 10-14 14-20 14-26 20-32 20-20 28-14 22 0 12 8-12 8-22 0Z" fill="#5a9cff" opacity=".55"/><path d="M-12 0C-16-10-8-14-9-22 0-16 0-12 2-8 6-14 6-18 8-22 12-12 16-8 12 0 6 5-6 5-12 0Z" fill="#cfe6ff" opacity=".8"/></g></g>';
const fuse = `<g transform="translate(54 302) scale(1.3)" ${ink}><path d="M4-46C6-62 22-66 30-58" fill="none" stroke-width="3"/><circle cy="-23" r="23" fill="#d62f3a"/><path d="M-5-49h13v7h-13Z" fill="#8f1d2b"/><path d="M-14-29q3-8 10-10" fill="none" stroke="#ffb7ae" stroke-width="3.500"/><path class="scene-loop scene-spark" d="M31-70 34-62 42-61 36-56 38-48 31-53 24-48 26-56 20-61 28-62Z" fill="#ffd34d"/></g>`;
const places = [[54, 302, 1.15], [317, 302, .98], [363, 307, .8]];

export const hasBagScene = id => Object.hasOwn(scenes, id);

export function bagScene(id, tastingNotes) {
  const props = tastingNotes.slice(0, 3).map((note, index) => {
    // The lit cherry stands in for Cherry Bomb's cherry liqueur.
    const art = id === 'cherry-bomb' && !index ? fuse : noteDrawing(note);
    if (!art) return '';
    const [x, y, size] = places[index];
    return `<g class="scene-note" data-step="${index}">${art === fuse ? art : `<g transform="translate(${x} ${y}) scale(${size})">${art}</g>`}${id === 'boozy-santa-blend' && !index ? brandyFlame : ''}</g>`;
  }).join('');
  const layer = (name, body) => `<svg class="${name}" viewBox="0 0 400 320" focusable="false">${body}</svg>`;
  return { back: layer('scene-back', scenes[id]()), front: layer('scene-front', props + (id === 'christmas-blend' ? snow() : '')) };
}
