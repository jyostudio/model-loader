import{a as y,b as d}from"./chunk-PJD3INL2.js";import{a as s}from"./chunk-MWFIF2BN.js";var z=`
struct Params {
    count: u32, width: u32, height: u32, seed: u32,
    octaves: u32, mode: u32, gain: f32, lacunarity: f32,
    offset: vec3f, scale: f32
}
fn hash(cell: vec3i) -> u32 {
    let c = bitcast<vec3u>(cell);
    var h = p.seed * 0x9e3779b1u + 0x165667b1u;
    h = (h ^ c.x) * 0x85ebca77u;
    h = (h ^ c.y) * 0xc2b2ae3du;
    h = (h ^ c.z) * 0x27d4eb2fu;
    h *= 0x165667b1u;
    h = (h ^ (h >> 16u)) * 0x7feb352du;
    h = (h ^ (h >> 15u)) * 0x846ca68bu;
    return h ^ (h >> 16u);
}
fn fade(t: f32) -> f32 { return t*t*t * (t*(t*6.0-15.0)+10.0); }
fn lerp(a: f32, b: f32, t: f32) -> f32 { return a + (b-a)*t; }
fn gradient2(c: vec2i, f: vec2f) -> f32 {
    let h = hash(vec3i(c, 0));
    let a = select(f.x, -f.x, (h & 1u) != 0u);
    let b = select(f.y, -f.y, (h & 2u) != 0u);
    return select(select(b, a, (h & 8u) != 0u), (a+b)*0.7071067811865476, (h & 4u) != 0u);
}
fn gradient3(c: vec3i, f: vec3f) -> f32 {
    let h = hash(c);
    let axis = (h >> 2u) % 3u;
    let a = select(f.x, f.y, axis == 0u);
    let b = select(f.z, f.y, axis == 2u);
    return select(a, -a, (h & 1u) != 0u) + select(b, -b, (h & 2u) != 0u);
}
fn perlin2(v: vec2f) -> f32 {
    let cell = floor(v);
    let c = vec2i(cell);
    let f = v - cell;
    let u = fade(f.x);
    let a = lerp(gradient2(c, f), gradient2(c+vec2i(1,0), f-vec2f(1,0)), u);
    let b = lerp(gradient2(c+vec2i(0,1), f-vec2f(0,1)), gradient2(c+vec2i(1,1), f-vec2f(1,1)), u);
    return lerp(a,b,fade(f.y)) * 0.70710678;
}
fn plane(c: vec3i, f: vec3f, u: f32, v: f32) -> f32 {
    let a = lerp(gradient3(c, f), gradient3(c+vec3i(1,0,0), f-vec3f(1,0,0)), u);
    let b = lerp(gradient3(c+vec3i(0,1,0), f-vec3f(0,1,0)), gradient3(c+vec3i(1,1,0), f-vec3f(1,1,0)), u);
    return lerp(a,b,v);
}
fn perlin3(v: vec3f) -> f32 {
    let cell = floor(v);
    let c = vec3i(cell);
    let f = v - cell;
    let u = fade(f.x);
    let t = fade(f.y);
    return lerp(plane(c,f,u,t), plane(c+vec3i(0,0,1),f-vec3f(0,0,1),u,t), fade(f.z)) * 0.57735027;
}`;function M(i,n){let a=n==="points",f=n==="texture",t=i===2?"xy":"xyz";return`${z}
${a?"@group(0) @binding(0) var<storage,read> src: array<f32>;":""}
@group(0) @binding(${a?1:0}) ${f?`var dst: texture_storage_${i}d<r32float,write>;`:"var<storage,read_write> dst: array<f32>;"}
@group(0) @binding(${a?2:1}) var<uniform> p: Params;
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id: vec3u, @builtin(num_workgroups) groups: vec3u) {
    let i = id.y * groups.x * 64u + id.x;
    if (i >= p.count) { return; }
    ${a?`let k = i * ${i}u;
    let pos = vec${i}f(src[k],src[k+1u]${i===3?",src[k+2u]":""});`:`let q = vec3u(i % p.width, (i / p.width) % p.height, i / (p.width * p.height));
    let pos = (vec${i}f(q.${t}) + p.offset.${t}) * p.scale;`}
    var total = 0.0;
    var weight = 0.0;
    var amplitude = 1.0;
    var frequency = 1.0;
    for (var octave = 0u; octave < p.octaves; octave++) {
        let v = perlin${i}(pos * frequency);
        var signal = v;
        if (p.mode == 1u) { let ridge = 1.0 - abs(v); signal = ridge * ridge; }
        if (p.mode == 2u) { signal = abs(v); }
        total += signal * amplitude;
        weight += amplitude;
        amplitude *= p.gain;
        frequency *= p.lacunarity;
    }
    let result = total / weight;
    ${f?`textureStore(dst, vec${i}i(q.${t}), vec4f(result,0,0,1));`:"dst[i] = result;"}
}`}function P(i){function n(t,e,u,r,l,w,F,$){let{mode:c,seed:E,octaves:A,gain:C,lacunarity:k,offsetX:D,offsetY:_,offsetZ:B,scale:q}=y(F,$);if(c==="simplex"||c==="worley")throw new RangeError("GPU \u566A\u58F0\u4EC5\u652F\u6301\u57FA\u4E8E Perlin \u7684\u6A21\u5F0F\u3002");let m=d(r,l,w),v=c==="perlin"?1:A,p=new Uint32Array(12);p.set([m,r,l,E,v,c==="ridged"?1:c==="turbulence"?2:0]);let o=new Float32Array(p.buffer,24);if(o.set([C,k,D,_,B,q]),!o.every(Number.isFinite)||!o[1]||!Number.isFinite(Math.fround(Math.max(1,o[0],o[1])**(v-1)*v)))throw new RangeError("\u566A\u58F0\u53C2\u6570\u8D85\u51FA f32 \u8303\u56F4\u3002");let b=Math.ceil(m/64),x=i.device.limits.maxComputeWorkgroupsPerDimension,h=Math.min(b,x),g=Math.ceil(b/h);if(g>x||h*g*64>2**32)throw new RangeError("\u566A\u58F0\u8C03\u5EA6\u89C4\u6A21\u8FC7\u5927\u3002");i.dispatch({key:`noise.${e}${t}`,code:M(t,e),bindings:u,params:p,groups:[h,g]})}function a(t,e,u,r,l={}){if(r!==2&&r!==3||!Number.isSafeInteger(u)||u<0||u*r>4294967295)throw new RangeError("\u65E0\u6548\u7684\u566A\u58F0\u70B9\u5E03\u5C40\u3002");if(t===e)throw new TypeError("\u566A\u58F0\u8F93\u5165\u4E0E\u8F93\u51FA\u5FC5\u987B\u4F7F\u7528\u4E0D\u540C\u7684\u7F13\u51B2\u533A\u3002");s(t,u*r*4),s(e,u*4),u&&n(r,"points",[t,e],u,1,1,l,"perlin")}function f(t,e,u){if(e.format!=="r32float"||e.dimension!==`${t}d`||!(e.usage&8)||e.sampleCount!==1||t===2&&e.depthOrArrayLayers!==1)throw new TypeError(`\u671F\u671B ${t}D r32float STORAGE_BINDING \u7EB9\u7406\u3002`);n(t,"texture",[e.createView({mipLevelCount:1})],e.width,e.height,e.depthOrArrayLayers,u,"perlin")}return{sample:a,perlin2(t,e,u,r=0){a(t,e,u,2,{seed:r})},perlin3(t,e,u,r=0){a(t,e,u,3,{seed:r})},fbm(t,e,u,r={}){a(t,e,u,r.dimension??2,{...r,mode:"fbm"})},ridged(t,e,u,r={}){a(t,e,u,r.dimension??2,{...r,mode:"ridged"})},turbulence(t,e,u,r={}){a(t,e,u,r.dimension??2,{...r,mode:"turbulence"})},generateTexture2D(t,e={}){f(2,t,e)},generateTexture3D(t,e={}){f(3,t,e)},generateHeightMap(t,e,u,r={}){s(t,d(e,u,1)*4),n(2,"grid",[t],e,u,1,r,"fbm")},generateDensityField(t,e,u,r,l={}){s(t,d(e,u,r)*4),n(3,"grid",[t],e,u,r,l,"fbm")}}}export{P as a};
//# sourceMappingURL=chunk-6YATJRRK.js.map
