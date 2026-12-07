// A row is an sRGB color whose three bytes are its coefficients. Round the
// sum of three byte products once. feComposite alone rounds each product.
const rgb = ['r','g','b'];
const channels = f => rgb.map(f).join(' ');
const rel = (color, f) => `color(from ${color} srgb ${channels(f)} / 1)`;
const mix = (a,b) => `color-mix(in srgb,${a},${b})`;
// The shortest thousandth above n/255 gives both truncation and nearest
// rounding the same byte. The two endpoints are exact.
const byte = n => n === 0 ? '0' : n === 255 ? '1' : String((Math.floor(1000*n/255)+1)/1000).slice(1);
const highTable = Array.from({length:16},(_,i)=>byte(i)).join(' ');

export function compileLiveGrade({id='gamut-grade-live-filter'}={}) {
  if(!/^[a-z][\w-]*$/i.test(id))throw new TypeError('expected a filter id');
  const ops=[];
  const emit=xml=>{const key='v'+ops.length;ops.push(xml(key));return key};
  const highOf=input=>emit(key=>`<feComponentTransfer in="${input}" result="${key}">${['R','G','B'].map(c=>`<feFunc${c} type="discrete" tableValues="${highTable}"/>`).join('')}</feComponentTransfer>`);
  const matrix=(input,rows)=>emit(key=>`<feColorMatrix in="${input}" values="${rows.map(row=>row.join(' ')+' 0 0').join(' ')} 0 0 0 0 1" result="${key}"/>`);
  const scale=(input,k)=>matrix(input,[[k,0,0],[0,k,0],[0,0,k]]);
  const diff=(a,b)=>emit(key=>`<feBlend in="${a}" in2="${b}" mode="difference" result="${key}"/>`);
  const lowOf=(input,hi)=>diff(input,scale(hi,16));
  const arith=(a,b,coeff)=>emit(key=>`<feComposite in="${a}" in2="${b}" operator="arithmetic" ${coeff} result="${key}"/>`);
  const sum=terms=>terms.reduce((a,b)=>arith(a,b,'k2="1" k3="1"'));
  const overflowOf=input=>emit(key=>`<feComponentTransfer in="${input}" result="${key}">${['R','G','B'].map(c=>`<feFunc${c} type="linear" slope="1" intercept="-.995"/>`).join('')}</feComponentTransfer>`);
  const src1=scale('SourceGraphic',1);
  const srcHi=highOf(src1), sh=scale(srcHi,17), sl=scale(lowOf(src1,srcHi),17);
  const rows=rgb.map((c,i)=>`var(--gamut-grade-row-${c},${['red','lime','blue'][i]})`);
  // Add 127 (= 15 + 7*16) before dividing by 255. All digit totals fit into a byte.
  const digits=[
    [emit(key=>`<feFlood flood-color="rgb(15 15 15)" result="${key}"/>`)],
    [emit(key=>`<feFlood flood-color="rgb(7 7 7)" result="${key}"/>`)],
    [],
    [],
  ];
  for (const [i,c] of rgb.entries()) {
    const swizzle=rgb.map(k=>Number(k===c));
    const lo=matrix(sl,[swizzle,swizzle,swizzle]),hi=matrix(sh,[swizzle,swizzle,swizzle]);
    // The three row coefficients for this input channel fill one flood.
    const column=rows.map((row,j)=>rel(row,(_,k)=>j===k?c:'none')).reduce(mix);
    const flood=high=>{
      const color=rel(column,v=>{
        const code=`round(nearest,clamp(0,${v} * var(--gamut-gain,1),1) * 255,1)`;
        const nibble=high?`round(down,${code} / 16,1)`:`mod(${code},16)`;
        return `calc(${nibble} / 17)`;
      });
      return emit(key=>`<feFlood style="--gamut--grade-flood:${color};flood-color:var(--gamut--grade-flood)" result="${key}"/>`);
    };
    const l=flood(false),h=flood(true);
    // (17a)(15b)/255 = ab exactly for two nibbles in every engine.
    for(const [left,right,shift] of [[lo,l,0],[lo,h,1],[hi,l,1],[hi,h,2]]){
      const product=arith(left,right,'k1="1"'), ph=highOf(product);
      digits[shift].push(lowOf(product,ph));
      digits[shift+1].push(ph);
    }
  }
  const values=[], highs=[];
  for(let i=0;i<4;i++){
    if(i)digits[i].push(highs[i-1]);
    values.push(sum(digits[i]));
    if(i<3)highs.push(highOf(values[i]));
  }
  const low=sum([lowOf(values[0],highs[0]),scale(lowOf(values[1],highs[1]),16)]);
  const high=sum([lowOf(values[2],highs[2]),scale(values[3],16)]);
  // (256H+L)/255 = H + (H+L)/255. Adding saturates at 255.
  const out=sum([high,overflowOf(sum([high,low]))]);
  const svg=`<svg xmlns="http://www.w3.org/2000/svg" width="0" height="0" aria-hidden="true" style="position:absolute"><defs><filter id="${id}" x="0" y="0" width="100%" height="100%" color-interpolation-filters="sRGB">${ops.join('')}<feComposite in="${out}" in2="SourceGraphic" operator="in"/></filter></defs></svg>`;
  return {svg,filter:'url(#'+id+')'};
}

export function liveGradePart() {
  const {svg,filter}=compileLiveGrade();
  return {css:'.grade-live{filter:'+filter+'}',markup:'<div>'+svg+'<div class="gamut-grade-live" style="background:linear-gradient(90deg,#204060,#e0a040);height:2em"></div></div>'};
}

// 26-primitive, 2.7 KB signed +-2.0 + bias + alpha-preserving live 3x3 affine GPU matrix filter
// driven by CSS custom properties --gamut-m00..--gamut-m22 (default identity) and --gamut-b0..--gamut-b2 (default 0).
export function compileAffineLive({ id = 'gamut-affine-live-filter', space = 'sRGB' } = {}) {
  if (!/^[a-z][\w-]*$/i.test(id)) throw new TypeError('expected a filter id');
  if (space !== 'sRGB' && space !== 'linearRGB') throw new RangeError('expected sRGB or linearRGB');
  const pack = (sign, c) => {
    const ch = (r) => (sign > 0
      ? `calc(max(0,var(--gamut-m${r}${c},${r === c ? 1 : 0}))/2)`
      : `calc(max(0,-1*var(--gamut-m${r}${c},${r === c ? 1 : 0}))/2)`);
    return `color(srgb ${ch(0)} ${ch(1)} ${ch(2)})`;
  };
  const bp = 'color(srgb calc(max(0,var(--gamut-b0,0))/2) calc(max(0,var(--gamut-b1,0))/2) calc(max(0,var(--gamut-b2,0))/2))';
  const bn = 'color(srgb calc(max(0,-1*var(--gamut-b0,0))/2) calc(max(0,-1*var(--gamut-b1,0))/2) calc(max(0,-1*var(--gamut-b2,0))/2))';
  const filterXml = `<filter id="${id}" filterUnits="objectBoundingBox" x="0" y="0" width="100%" height="100%" color-interpolation-filters="${space}">`
    + '<feColorMatrix in="SourceGraphic" values="1 0 0 0 0 1 0 0 0 0 1 0 0 0 0 0 0 0 0 1" result="r"/>'
    + '<feColorMatrix in="SourceGraphic" values="0 1 0 0 0 0 1 0 0 0 0 1 0 0 0 0 0 0 0 1" result="g"/>'
    + '<feColorMatrix in="SourceGraphic" values="0 0 1 0 0 0 0 1 0 0 0 0 1 0 0 0 0 0 0 1" result="b"/>'
    + `<feFlood style="flood-color:${pack(1, 0)}" result="p0"/>`
    + `<feFlood style="flood-color:${pack(1, 1)}" result="p1"/>`
    + `<feFlood style="flood-color:${pack(1, 2)}" result="p2"/>`
    + '<feComposite in="r" in2="p0" operator="arithmetic" k1="1" result="mp0"/>'
    + '<feComposite in="g" in2="p1" operator="arithmetic" k1="1" result="mp1"/>'
    + '<feComposite in="b" in2="p2" operator="arithmetic" k1="1" result="mp2"/>'
    + '<feComposite in="mp0" in2="mp1" operator="arithmetic" k2="1" k3="1" result="sp1"/>'
    + '<feComposite in="sp1" in2="mp2" operator="arithmetic" k2="1" k3="1" result="sp2"/>'
    + `<feFlood style="flood-color:${bp}" result="fbp"/>`
    + '<feComposite in="sp2" in2="fbp" operator="arithmetic" k2="1" k3="1" result="sp"/>'
    + `<feFlood style="flood-color:${pack(-1, 0)}" result="n0"/>`
    + `<feFlood style="flood-color:${pack(-1, 1)}" result="n1"/>`
    + `<feFlood style="flood-color:${pack(-1, 2)}" result="n2"/>`
    + '<feComposite in="r" in2="n0" operator="arithmetic" k1="1" result="mn0"/>'
    + '<feComposite in="g" in2="n1" operator="arithmetic" k1="1" result="mn1"/>'
    + '<feComposite in="b" in2="n2" operator="arithmetic" k1="1" result="mn2"/>'
    + '<feComposite in="mn0" in2="mn1" operator="arithmetic" k2="1" k3="1" result="sn1"/>'
    + '<feComposite in="sn1" in2="mn2" operator="arithmetic" k2="1" k3="1" result="sn2"/>'
    + `<feFlood style="flood-color:${bn}" result="fbn"/>`
    + '<feComposite in="sn2" in2="fbn" operator="arithmetic" k2="1" k3="1" result="sn"/>'
    + '<feColorMatrix in="sn" values="-1 0 0 0 1 0 -1 0 0 1 0 0 -1 0 1 0 0 0 0 1" result="in"/>'
    + '<feComposite in="sp" in2="in" operator="arithmetic" k2="2" k3="2" k4="-2" result="o"/>'
    + '<feComposite in="o" in2="SourceGraphic" operator="in"/>'
    + '</filter>';
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="0" height="0" aria-hidden="true" style="position:absolute"><defs>${filterXml}</defs></svg>`;
  return { svg, filter: `url(#${id})` };
}

export function affineLivePart() {
  const { svg, filter } = compileAffineLive();
  return {
    css: `.affine-live{filter:${filter}}`,
    markup: `<div>${svg}<div class="gamut-affine-live" style="background:linear-gradient(90deg,#204060,#e0a040);height:2em"></div></div>`,
  };
}

// 19-primitive 360-degree live 3D hemisphere relighter with 2x HDR headroom (diffuseConstant=1 + k2=2 k3=2 k4=-2
// to avoid WebKit FEDiffuseLighting pre-clamping). Driven by inherited --gamut-light-az, --gamut-light-el, and
// --gamut-light-r / --gamut-light-g / --gamut-light-b (0..2 HDR) on :root or a wrapper containing the SVG sprite.
export function compileRelightLive({ id = 'gamut-relight-live-filter', surfaceScale = 15.9375, fromGray = true } = {}) {
  if (!/^[a-z][\w-]*$/i.test(id)) throw new TypeError('expected a filter id');
  const src = fromGray ? 'h' : 'SourceGraphic';
  const prep = fromGray ? '<feColorMatrix in="SourceGraphic" values="0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 1 0 0 0 0" result="h"/>' : '';
  const lx = 'cos(var(--gamut-light-az,180deg))*cos(var(--gamut-light-el,45deg))';
  const ly = 'sin(var(--gamut-light-az,180deg))*cos(var(--gamut-light-el,45deg))';
  const lz = 'sin(var(--gamut-light-el,45deg))';
  const axisExpr = { xp: `max(0,${lx})`, xn: `max(0,-1*${lx})`, yp: `max(0,${ly})`, yn: `max(0,-1*${ly})`, zp: `max(0,${lz})` };
  const lightCol = (k) => `color(srgb ${['r', 'g', 'b'].map((c) => `calc(${axisExpr[k]}*var(--gamut-light-${c},1)/2)`).join(' ')})`;
  const dl = (az, el, k, res) =>
    `<feDiffuseLighting in="${src}" surfaceScale="${surfaceScale}" diffuseConstant="1" style="lighting-color:${lightCol(k)}" result="${res}"><feDistantLight azimuth="${az}" elevation="${el}"/></feDiffuseLighting>`;
  const add = (a, b, res) => `<feComposite in="${a}" in2="${b}" operator="arithmetic" k2="1" k3="1" result="${res}"/>`;
  const filterXml = `<filter id="${id}" filterUnits="objectBoundingBox" x="0" y="0" width="100%" height="100%" color-interpolation-filters="sRGB">`
    + prep
    + dl(0, 0, 'xp', 'pxp') + dl(180, 0, 'xn', 'pxn') + dl(90, 0, 'yp', 'pyp') + dl(270, 0, 'yn', 'pyn') + dl(0, 90, 'zp', 'pzp')
    + add('pxp', 'pxn', 'ps1') + add('pyp', 'pyn', 'ps2') + add('ps1', 'ps2', 'ps3') + add('ps3', 'pzp', 'spos')
    + dl(0, 0, 'xn', 'nxp') + dl(180, 0, 'xp', 'nxn') + dl(90, 0, 'yn', 'nyp') + dl(270, 0, 'yp', 'nyn')
    + add('nxp', 'nxn', 'ns1') + add('nyp', 'nyn', 'ns2') + add('ns1', 'ns2', 'sneg')
    + '<feColorMatrix in="sneg" values="-1 0 0 0 1 0 -1 0 0 1 0 0 -1 0 1 0 0 0 0 1" result="invneg"/>'
    + '<feComposite in="spos" in2="invneg" operator="arithmetic" k2="2" k3="2" k4="-2"/>'
    + '</filter>';
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="0" height="0" aria-hidden="true" style="position:absolute"><defs>${filterXml}</defs></svg>`;
  const css = `.relight-live{filter:url(#${id})}`;
  return { svg, css, filter: `url(#${id})` };
}

export function relightLivePart() {
  const { svg, css } = compileRelightLive();
  return {
    css,
    markup: `<div>${svg}<div class="gamut-relight-live" style="background:linear-gradient(90deg,#202020,#e0e0e0);height:2em"></div></div>`,
  };
}
