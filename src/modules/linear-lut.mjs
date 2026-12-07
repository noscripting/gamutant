// Compile table samples into three paused additive animations. A one-dimensional
// address is a negative time in seconds. Two-dimensional addresses are row-major.
const channels = [0, 1, 2];
const vector = (space, axis, value) => space + '(' + channels.map(i => i === axis ? value : 0).join(' ') + ')';
const branches = (names) => names.slice(0, -1).map((n, i) => 'style(--bank: '+i+'): '+n+'; ').join('') + 'else: '+names.at(-1);

export function compileLinearLut(rows, { name = 'gamut-linear-lut', space = 'rgb', width, positions } = {}) {
  if (!/^[a-z][a-z0-9-]*$/.test(name)) throw new TypeError('expected a lowercase CSS name');
  if (!['rgb', 'oklab'].includes(space)) throw new RangeError('expected rgb or oklab');
  if (!Array.isArray(rows) || rows.length < 2 || rows.some(row => !Array.isArray(row) || row.length !== 3 ||
    row.some((v, i) => !Number.isFinite(v) || (space === 'rgb' ? !Number.isInteger(v) || v < 0 || v > 255 : i === 0 && (v < 0 || v > 1))))) {
    throw new RangeError('expected at least two RGB byte triples or finite OkLab triples with L in [0,1]');
  }
  if (width !== undefined && (!Number.isInteger(width) || width < 1 || rows.length % width || positions)) {
    throw new RangeError('expected a rectangular, uniformly sampled 2D table');
  }
  if (positions && (!Array.isArray(positions) || positions.length !== rows.length || positions[0] !== 0 || positions.at(-1) !== 100 ||
      positions.some((v,i) => !Number.isFinite(v) || Math.round(v * 1000) / 1000 !== v || i && v <= positions[i-1]))) {
    throw new RangeError('expected strictly increasing percentages from 0 to 100 with at most three decimal places');
  }
  const last = rows.length - 1, duration = positions ? 100 : last;
  const plane = space === 'rgb' ? 'background-color' : 'color';
  const extents = channels.map(axis => space === 'rgb' ? [0, 255] : rows.reduce(([lo, hi], row) =>
    [Math.min(lo, row[axis]), Math.max(hi, row[axis])], [Infinity, -Infinity]));
  const nameOf = (axis, bank = '') => name + '-' + ['x','y','z'][axis] + bank;
  const frames = (samples, stops, bank = '') => channels.map(axis => {
    const [lo, hi] = extents[axis];
    const knots = samples.map((row,i) => (hi === lo ? 0 : (row[axis] - lo) / (hi - lo)) + (stops ? ' '+stops[i]+'%' : ''));
    return '@keyframes '+nameOf(axis,bank)+'{0%{'+plane+':'+vector(space,axis,lo)+';animation-timing-function:linear('+knots.join(',')+')}to{'+plane+':'+vector(space,axis,hi)+'}}';
  }).join('\n');
  const address = width === undefined ? 'var(--gamut-lut-delay,0s)' :
    'calc(-1s * (clamp(0,var(--gamut-lut-y,0),'+(rows.length/width-1)+') * '+width+' + clamp(0,var(--gamut-lut-x,0),'+(width-1)+')))';
  let css = frames(rows, positions) + '\n.'+name+'{'+plane+':'+space+'(0 0 0);'+
    (space === 'oklab' ? 'background-color:currentcolor;' : '')+
    'animation-name:'+channels.map(c=>nameOf(c)).join(',')+';animation-duration:'+duration+'s;animation-play-state:paused;animation-fill-mode:both;animation-composition:add;animation-delay:'+address+'}';
  if (rows.length >= 4096) {
    const stride = positions ? 100 / 16 : Math.ceil(last / 16), banks = [];
    let first = 0;
    const at = pos => {
      while (first+1 < last && positions[first+1] <= pos) first++;
      const t = (pos-positions[first]) / (positions[first+1]-positions[first]);
      return channels.map(c => rows[first][c]+t*(rows[first+1][c]-rows[first][c]));
    };
    for (let b=0;b<16;b++) {
      const start = b*stride, end = start+stride;
      if (positions) {
        const samples = [at(start)], stops = [0];
        for (let j=first+1;j<=last && positions[j]<end;j++) {
          samples.push(rows[j]);
          stops.push(Math.round((positions[j]-start)*16000)/1000);
        }
        samples.push(at(end)); stops.push(100);
        banks.push(frames(samples,stops,'-'+b));
      } else {
        const samples = Array.from({length:stride+1}, (_,i)=>rows[Math.min(last,start+i)]);
        banks.push(frames(samples,null,'-'+b));
      }
    }
    const ix = 'clamp(0,'+address+' / -1s,'+duration+')';
    const bank = 'min(15,round(down,'+ix+' / '+stride+',1))';
    const defs = channels.map(c => '@function --'+nameOf(c)+'-name(--bank <integer>) returns <custom-ident>{result:if('+
      branches(banks.map((_,b)=>nameOf(c,'-'+b)))+')}');
    css += '\n@supports (color:if(style(--a: b):red)){'+banks.join('\n')+'\n'+defs.join('\n')+'\n.'+name+
      '{animation-name:'+channels.map(c=>'--'+nameOf(c)+'-name('+bank+')').join(',')+';animation-duration:'+stride+
      's;animation-delay:calc(-1s * ('+ix+' - '+stride+' * '+bank+'))}}';
  }
  return css;
}

// A five-stop OkLab ramp. Custom tables use the same compiler at build time.
export const linearLutRows = [[0,0,0],[0.25,0.125,-0.125],[0.5,0,0],[0.75,-0.125,0.125],[1,0,0]];
export const linearLutPart = () => compileLinearLut(linearLutRows, {name:'gamut-linear-lut',space:'oklab'}).replace('.gamut-linear-lut{','.linear-lut{');
