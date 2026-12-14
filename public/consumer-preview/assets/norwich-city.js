// Norwich in two inks. Each pair is daylight, then night.
const inks = {
 sky:['#c4e1f0','#24396c'], skyEdge:['#85aecc','#455b90'],
 sun:['#ffb929','#fff2c4'], cloud:['#f7fbfe','#50679b'], bird:['#202934','#fff5d6'],
 far:['#859eac','#304273'], hill:['#a4b79a','#324e63'], darkHill:['#688f86','#234156'],
 shadow:['#37576b','#132843'], stone:['#ffe0a0','#7183a8'], wall:['#fff3cd','#a1afd3'],
 shade:['#dda65e','#4c608d'], glass:['#1c3d51','#ffd47d'], slate:['#345b73','#162445'],
 wood:['#193c4a','#142d3c'], house:['#fffcf2','#a3b8d6'], sunlit:['#f6b646','#d09e54'],
 rose:['#f09a81','#a66779'], tile:['#ec6547','#a04b50'], lowtile:['#a93837','#663854'],
 teal:['#518088','#356576'], river:['#79bad1','#254474'], glint:['#ffffff','#94aee8'],
 bank:['#243e46','#101e37'], grass:['#9fb991','#4d847e'], fore:['#557e70','#265660'],
 deep:['#173849','#10263c'], branch:['#254c4c','#163b42'], rim:['#fffaf1','#e8eeff'],
 gold:['#f5b339','#d98c35'], china:['#192331','#111927'], chinaLight:['#394759','#364861'],
 cherry:['#f05237','#ee5645'], steam:['#ffffff','#c0daff']
};
const repeat=(n,f)=>Array.from({length:n},(_,i)=>f(i)).join('');
function arch(x,y,w,h,color){
 return `<path fill="@${color}" d="M${x} ${y+h}v-${h-w*.8}q0 -${.5*w} ${w/2} -${.8*w}q${w/2} ${.3*w} ${w/2} ${.8*w}v${h-w*.8}Z"/>`;
}
function tree(x,y,s,col='wood'){
 return `<g transform="translate(${x} ${y}) scale(${s})">
 <path fill="@${col}" d="M-2 0l-1-18C-47-20-25-90-3-99Q21-91 25-52Q28-22 3-17L1 0Z"/>
 <path fill="none" stroke="@wall" stroke-width="1.8" opacity=".6" d="M0 -2l-2-76m1 50 14-18m-14 4-13-15m13 5 12-16"/>
 </g>`;
}
function house(x,y,w,h,paint,roof,shape=0){
 const peak=shape===1?25:shape===2?15:0;
 return `<g transform="translate(${x} ${y})">
 <path fill="@shadow" d="M0 0H${w+11}V${h}H0Z"/>
 <path fill="@${paint}" d="M0 0L${w/2} -${peak} ${w} 0V${h}H0Z"/>
 <rect x="${w-7}" y="-23" width="6" height="19" fill="@lowtile"/>
 ${peak?`<path d="m-4 2 ${w/2+4} -${peak+5} ${w/2+4} ${peak+5}h10l-${w/2+5}-${peak+10}h-15l-${w/2+4} ${peak+10}" fill="@${roof}"/>
 <circle cx="${w*.5}" cy="-5" r="4" fill="@glass"/>`:`<path fill="@${roof}" d="M-4 0l11-17h${w}l8 17Z"/><path d="m-3 0h${w+18}" stroke="@lowtile" stroke-width="4"/>`}
 ${repeat(2,i=>repeat(3,j=>`<path class="pane" style="--light:${(x*7+i*83+j*53)%415}ms" fill="@glass" d="M${w*(.12+.30*j)} ${8+i*19}h${w*.14}v11h-${w*.14}z"/>`))}
 <path fill="@slate" d="M${w*.4} ${h}v-17h${w*.23}v17Z"/>
 </g>`;
}
function leaf(x,y,a,s,col='branch',light='grass'){
 return `<g transform="translate(${x} ${y}) rotate(${a}) scale(${s})">
 <path fill="@${col}" d="M0 0C-37-34-25-82 5-115Q9-93 22-75C40-46 27-20 0 0"/>
 <path stroke="@${light}" stroke-width="1.65" fill="none" d="M0 1Q-8-35 5-106M-2-20L-19-42M-3-43l-13-20M-2-23l20-20M0-48l15-16M0-64l-9-14"/>
 </g>`;
}
function fruit(x,y,s){
 return `<g transform="translate(${x} ${y}) rotate(-22) scale(${s})"><ellipse rx="14" ry="16" fill="@lowtile"/><ellipse cx="1" cy="-2" rx="13" ry="14" fill="@cherry"/><ellipse cx="-4" cy="-9" rx="4.3" ry="2" fill="#ffb077"/></g>`;
}
function scene(cupPath){
 return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 860 590" class="norwich" role="img" aria-label="A steaming cup of Strangers coffee by the River Wensum, with Norwich Cathedral and the castle beyond" preserveAspectRatio="xMaxYMax meet">
 <defs>
 <path id="skyline" d="M80 511Q5 383 104 287C229 166 207 34 407 60C597 85 644-10 754 47Q830 80 896 235V611H78Z"/>
 <clipPath id="views"><use href="#skyline"/></clipPath>
 <path id="swift" d="M-26-9Q-7-9 1 3Q8-6 25-6Q5-1 1 12Q-5-1-26-9"/>
 <path id="star" d="M0-10Q.7-1 7 0Q.7 1 0 10Q-.7 1-7 0Q-.7-1 0-10"/>
 </defs>
 <g class="travel">
 <path d="M88 432C7 322 172 254 213 174S294 22 441 51S704-78 849 106" stroke="@skyEdge" stroke-width="2" fill="none"/>
 <path d="M111 403C43 298 183 259 220 179S304 37 439 58S697-65 846 124" stroke="@skyEdge" stroke-width="1.8" fill="none"/>
 <use href="#skyline" fill="@sky"/>
 <g clip-path="url(#views)">
 <g class="sky-depth">
 <g class="day-sun"><circle cx="549" cy="192" r="104" fill="@sun"/>
 <g class="rays" stroke="@sun" stroke-width="3">${repeat(31,i=>`<path transform="rotate(${i*360/31} 549 192)" d="M549 79v-${i%2===0?12:6}"/>`)}</g></g>
 <g class="night-sky" fill="@sun">
 <g class="moon">
 <circle cx="548" cy="160" r="70"/><circle cx="579" cy="137" r="64" fill="@sky"/></g>
 <g class="starlight">
 ${repeat(74,i=>`<circle cx="${(i*41)%762+70}" cy="${(37*i+i*i)%249}" r="${.65+i%3*.45}"/>`)}
 <use href="#star" transform="translate(320 116)"/><use href="#star" transform="translate(703 77) scale(1.3)"/><use href="#star" transform="translate(434 169) scale(.7)"/><use href="#star" transform="translate(658 156) scale(.7)"/>
 </g>
 <path class="meteor" pathLength="1" d="M763 66Q703 78 647 111" fill="none" stroke="@sun" stroke-linecap="round" stroke-width="2"/>
 </g>
 <g fill="@cloud" class="wisps">
 <path d="M-12 207H282Q256 203 247 187Q228 159 195 174Q158 110 109 169Q55 159 43 188Z"/>
 <path d="M240 227H514Q482 217 457 220Q457 205 424 208Q397 176 366 199Q333 190 321 211Z"/>
 <path d="M632 147H892Q885 93 808 115Q775 55 728 115Q681 106 676 135Z"/>
 <path d="M623 208h252v-34q-37-15-51 8-53-15-73 10-74 0-128 16"/>
 </g>
 </g>
 <path fill="@far" d="M-10 323q164-115 340-61Q484 308 582 257Q760 176 881 224V410H-10Z"/>
 <path fill="@hill" d="M-5 337Q198 241 362 310Q454 324 564 288Q735 208 861 259V386H-5Z"/>
 <path fill="@darkHill" d="M12 362q174-98 334-23t343-50q125-76 230-20v164H12Z"/>
 ${repeat(15,i=>tree(64+i*56,341+(i%3)*5,.55+(i%4)*.094,'shadow'))}
 </g>
 <g fill="@bird" class="swifts">
 <g transform="translate(167 146) rotate(-9) scale(.86)"><use class="swift-wing" href="#swift"/></g>
 <g transform="translate(216 111) rotate(9) scale(.57)"><use class="swift-wing" href="#swift" style="--wing-delay:-2.2s"/></g>
 <g transform="translate(125 115) rotate(-17) scale(.42)"><use class="swift-wing" href="#swift" style="--wing-delay:-4.7s"/></g>
 </g>
 <g class="landmarks">
 <!-- Norwich Cathedral -->
 <g transform="translate(351 0)">
 <path fill="@slate" d="M-24 207 0 31l24 176Z" stroke="@skyEdge" stroke-width="1.5"/>
 <path fill="@shadow" d="M0 31 9 204H-8Z"/>
 <path stroke="@wall" stroke-width="1.3" d="M-9 193 0 46l3 154" fill="none"/>
 <path d="M0 49V17m-6 7h12" stroke="@bird" stroke-width="2.6"/>
 <path fill="@wall" d="M-31 318V201l4-20 4 20h45l6-20 4 20v117Z"/>
 <path fill="@shade" d="M14 201h18v116H14z"/>
 <path fill="@stone" d="M-32 208h46v80h-46z"/>
 ${repeat(2,j=>repeat(5,i=>arch(i*12-28,215+j*26,6,19,'slate')))}
 <path d="M-32 211h65m-65 27h65m-65 27h65" stroke="@wall" stroke-width="3"/>
 <path fill="@stone" d="M-124 327v-39l15-15h63l15-13 61 5 76 23v41Z"/>
 <path fill="@slate" d="m-133 290 18-21h83l2 21zm91-14 32-24 44 28H20l-30-17-23 18Zm57 2 17-12 69 9 14 16H24Z"/>
 <path fill="@wall" d="m-36 280 26-19 29 19v50h-55Z"/>
 ${arch(-25,277,29,48,'glass')}${repeat(14,i=>i>=6&&i<=8?'':arch(-116+i*16,295,9,27,'glass'))}
 <path d="M-10 279v46m-8-39v38m15-39v39m-22-24H4" stroke="@wall" stroke-width="2"/>
 </g>
 <!-- Castle keep -->
 <g transform="translate(654 213)">
 <path d="M69 3v-27" stroke="@slate" stroke-width="2"/>
 <path class="castle-pennant" d="M69-23q8-4 18 1l-3 8q-7-6-15-2Z" fill="@tile"/>
 <path d="M0 79V13l86-8 57 14v60Z" fill="@stone"/><path d="M86 5 143 19v62H86Z" fill="@shade"/>
 <path fill="@wall" d="m-3 9 92-9 58 15v10L88 11-3 19Z"/>
 ${repeat(9,i=>`<rect x="${i*10-2}" y="${i*-1+3}" width="6" height="10" fill="@wall"/>`)}
 ${repeat(6,i=>`<rect x="${i*10+86}" y="${i*2.5-5}" width="6" height="10" fill="@wall"/>`)}
 ${repeat(7,i=>arch(6+i*11,26-i,5,14,'slate')+arch(6+i*11,51-i,5,14,'slate'))}
 ${repeat(4,i=>arch(95+i*12,22+i*3,5,16,'slate'))}
 <path d="M0 46l86-6 59 10M3 17v64m81-67v67" stroke="@wall" stroke-width="4" fill="none"/>
 </g>
 </g>
 <path d="M65 377Q228 289 367 332Q515 324 731 270L864 251V420H65Z" fill="@fore"/>
 ${[135,181,198,270,417,448,505,602,791,817,851].map((x,i)=>tree(x,357, .74+((i*13)%5)*.08,i%2?'teal':'wood')).join('')}
 ${[[111,355,38,60,'wall','lowtile'],[162,340,42,70,'rose','tile',1],[216,350,37,63,'sunlit','lowtile',2],[260,334,51,75,'house','tile',1],[317,345,42,67,'rose','slate'],[370,334,49,74,'house','tile',2],[432,339,38,68,'sunlit','tile'],[488,324,60,82,'wall','slate'],[556,336,43,70,'rose','tile',2],[610,327,44,80,'house','slate'],[660,312,50,89,'sunlit','tile',1],[717,321,56,85,'house','tile',2],[779,317,42,86,'rose','slate']].map(h=>house(...h)).join('')}
 <g fill="none" stroke="@cloud" stroke-linecap="round">
 <path class="roof-plume" pathLength="1" d="M145 331c-1-8 13-7 11-16s7-11 12-19" stroke-width="3.1"/>
 </g>
 <path d="M105 405h765v188H0Q11 470 105 405Z" fill="@river"/>
 <path class="under-bridge-light" d="M159 454q20-2 43-4m10 7 26-2m61-12 29-2" fill="none" stroke="@glint" stroke-linecap="round" stroke-width="2.3"/>
 <g class="reflections" stroke-linecap="round">
 ${repeat(4,band=>`<g style="--ripple:-${band*1.45}s">${repeat(band<2?6:5,index=>{
   const i=index*4+band;
   return `<path d="M${85+(i*53)%302} ${415+(i*19)%87}h${12+i%8*4}" stroke="@glint" stroke-width="${1.5+i%3}"/>`;
 })}</g>`)}
 </g>
 <path fill="@slate" d="M58 454v-54l373-13v45l-45 6q-32-45-118-35-87 1-121 44Z"/>
 <path fill="@wall" d="M48 450v-51l368-19v58l-38-1c-14-51-219-46-244 12Z"/>
 <path d="M55 399l370-21" fill="none" stroke="@slate" stroke-width="5"/>
 ${repeat(25,i=>`<path d="M${63+i*14} ${398-i*.8}v-12" stroke="@wood" stroke-width="2.4"/>`)}
 <path d="M58 386l366-21" stroke="@wood" stroke-width="3.5"/>
 ${tree(122,422,1.06)}${tree(82,457,1.49,'teal')}${tree(46,467,.94)}
 <path d="M0 581Q174 484 341 479Q623 400 873 408V611H0Z" fill="@grass"/>
 <path d="M0 610Q197 485 481 500Q694 479 876 440V610Z" fill="@fore"/>
 <path d="M171 609Q460 482 860 508V609Z" fill="@deep"/>
 ${leaf(763,492,-2,1.65,'fore')}${leaf(780,476,14,2.3)}${leaf(807,505,44,1.8,'teal','sky')}
 <ellipse class="saucer-shadow" cx="515" cy="539" rx="243" ry="40" fill="#0d2636" opacity=".5"/>
 <g class="latte">
 <image href="${cupPath}" x="261" y="246" width="492" height="328"/>
 <image href="/consumer-preview/assets/mark.svg" x="453" y="419" width="82" height="79" opacity=".955"/>
 </g>
 <g class="vapour" transform="translate(36 6) scale(.89 .806)" stroke="@steam" fill="none" stroke-linecap="round">
 <path pathLength="1" d="M461 314c5-20-28-24-7-57s-13-40 2-67" stroke-width="6"/>
 <path pathLength="1" d="M503 303c23-41-46-49-7-102s-14-55 6-86" stroke-width="9"/>
 <path pathLength="1" d="M543 306c24-22-22-32 6-62s-7-44 1-64" stroke-width="5"/>
 </g>
 <g class="coffee-branches">
 <g class="sprig left-sprig">
 ${leaf(224,558,-67,1.49,'deep')+leaf(231,566,-38,1.7)+leaf(249,539,-12,1.04,'teal')+leaf(239,545,22,1.24,'branch')+leaf(245,552,60,.99,'teal')+leaf(162,602,-70,1.35,'wood')+leaf(203,604,-36,1.04,'fore','wall')+leaf(274,595,67,1.04,'wood')}
 ${fruit(227,514,1.1)+fruit(202,527,1)+fruit(246,536,1.08)+fruit(220,551,1.23)}
 </g>
 <g class="sprig right-sprig">
 ${leaf(822,609,-61,1.5,'fore')+leaf(803,566,-32,1.42,'wood')+leaf(802,553,17,1.93,'fore','wall')+leaf(783,599,58,1.41,'deep')+fruit(769,502,1.2)+fruit(788,518,1.07)+fruit(762,534,1.19)}
 </g></g>
 </g></svg>`
}
const palette=Object.entries(inks).map(([k,[day,night]])=>`--sc-${k}:${day}`).join(';');
const dusk=Object.entries(inks).map(([k,[day,night]])=>`--sc-${k}:${night}`).join(';');

export function showNorwichCover(figure, fallback, cupPath) {
  const city = scene(cupPath).replaceAll(/(fill|stroke)="@(\w+)"/g, (_, prop, key) => `${prop}="var(--sc-${key})"`);
  const colours = document.createElement('style');
  colours.textContent = `.norwich-home .norwich{${palette}} html[data-scheme="dark"] .norwich-home .norwich{${dusk}}`;
  document.head.append(colours);
  const tracksVisibility = 'IntersectionObserver' in window;
  figure.classList.add(tracksVisibility ? 'norwich-city-offscreen' : 'norwich-city-still');
  figure.insertAdjacentHTML('beforeend', city);
  fallback.classList.add('norwich-hero-fallback');

  if (tracksVisibility) {
    const observer = new IntersectionObserver(entries => {
      for (const { target, isIntersecting } of entries) {
        target.classList.toggle('norwich-city-offscreen', !isIntersecting);
      }
    }, { threshold: 0.01 });
    observer.observe(figure);
  }
}
