import{a as l,b as p,c as v,d as y}from"./chunk-E3UPRZ5T.js";import{a as d}from"./chunk-MWFIF2BN.js";var s="@builtin(global_invocation_id) id: vec3u, @builtin(num_workgroups) dim: vec3u",f="let i = id.x + id.y * dim.x * 128u;";function t(r,a){let e=Math.ceil(a/128),i=r.device.limits.maxComputeWorkgroupsPerDimension;return[Math.min(e,i),Math.max(1,Math.ceil(e/i))]}function b(r,a,e,i){if(p(e),d(r,e*i*4),d(a,e*4),r===a)throw new TypeError("\u8BFB\u5199\u7F13\u51B2\u533A\u4E0D\u80FD\u76F8\u540C\u3002")}function w(r){return`struct Config { info: vec4u, planes: array<vec4f, 192> }
    @group(0) @binding(0) var<storage, read> bounds: array<f32>;
    @group(0) @binding(1) var<storage, read_write> visibility: array<u32>;
    @group(0) @binding(2) var<uniform> cfg: Config;
    @compute @workgroup_size(128) fn main(${s}) {
        ${f}
        if (i >= cfg.info.x) { return; }
        let b = i * ${r?6:4}u;
        let low = vec3f(bounds[b], bounds[b+1u], bounds[b+2u]);
        ${r?"let high = vec3f(bounds[b+3u], bounds[b+4u], bounds[b+5u]);":""}
        let radius = ${r?"0.0":"bounds[b+3u]"};
        var mask = 0u;
        for (var v = 0u; v < cfg.info.y; v++) {
            var bit = 1u << v;
            for (var j = 0u; j < 6u; j++) {
                let p = cfg.planes[v * 6u + j];
                let q = ${r?"select(low, high, p.xyz < vec3f(0.0))":"low"};
                if (p.x*q.x + p.y*q.y + p.z*q.z + p.w > radius) { bit = 0u; break; }
            }
            mask |= bit;
        }
        visibility[i] = mask;
    }`}var $={testBoxes:w(!0),testSpheres:w(!1)};function h(r,a,e,i,u,n){if(b(i,u,n,a==="testBoxes"?6:4),!n)return;let o=new Uint32Array(772);o[0]=n,o[1]=e.length/24,new Float32Array(o.buffer,16).set(e),r.dispatch({key:`culling.${a}`,code:$[a],bindings:[i,u],params:o,groups:t(r,n)})}var B=`
@group(0) @binding(0) var<storage, read> input: array<u32>;
@group(0) @binding(1) var<storage, read_write> offsets: array<u32>;
@group(0) @binding(2) var<storage, read_write> sums: array<u32>;
@group(0) @binding(3) var<uniform> cfg: vec4u;
var<workgroup> s: array<u32, 128>;
@compute @workgroup_size(128) fn main(${s}, @builtin(local_invocation_index) lane: u32) {
    ${f}
    var value = 0u;
    if (i < cfg.x) {
        value = input[i];
        if (cfg.z != 0u) { value = select(0u, 1u, (value & cfg.y) != 0u); }
    }
    s[lane] = value;
    workgroupBarrier();
    for (var step = 1u; step < 128u; step *= 2u) {
        var addend = 0u;
        if (lane >= step) { addend = s[lane - step]; }
        workgroupBarrier();
        s[lane] += addend;
        workgroupBarrier();
    }
    if (i < cfg.x) { offsets[i] = s[lane]; }
    if (lane == 0u && i < cfg.x) { sums[i/128u] = s[127]; }
}`,A=`
@group(0) @binding(0) var<storage, read> sums: array<u32>;
@group(0) @binding(1) var<storage, read_write> offsets: array<u32>;
@group(0) @binding(2) var<uniform> cfg: vec4u;
@compute @workgroup_size(128) fn main(${s}) {
    ${f}
    if (i >= 128u && i < cfg.x) { offsets[i] += sums[i/128u - 1u]; }
}`;function x(r,a,e,i){let u=Math.ceil(e/128),n=r.temporary(e*4),o=r.temporary(u*4),g=new Uint32Array([e,i??0,i===void 0?0:1,0]);if(r.dispatch({key:"culling.scan",code:B,bindings:[a,n,o],params:g,groups:t(r,e)}),u>1){let c=x(r,o,u);r.dispatch({key:"culling.add",code:A,bindings:[c,n],params:g,groups:t(r,e)})}return n}var C=`
struct Config { a: vec4u, b: vec4u }
@group(0) @binding(0) var<storage, read> offsets: array<u32>;
@group(0) @binding(1) var<storage, read_write> indices: array<u32>;
@group(0) @binding(2) var<storage, read_write> draw: array<u32>;
@group(0) @binding(3) var<uniform> cfg: Config;
@compute @workgroup_size(128) fn main(${s}) {
    ${f}
    if (i == 0u) {
        draw[0] = cfg.a.x; draw[1] = 0u; draw[2] = cfg.a.z; draw[3] = cfg.a.w; draw[4] = cfg.b.x;
        if (cfg.a.y != 0u) { draw[1] = offsets[cfg.a.y - 1u]; }
    }
    if (i >= cfg.a.y) { return; }
    let offset = offsets[i];
    if (offset > 0u && (i == 0u || offset != offsets[i - 1u])) { indices[offset - 1u] = i; }
}`,z=`
struct Config { info: vec4u, levels: array<vec4f, 64> }
@group(0) @binding(0) var<storage, read> distances: array<f32>;
@group(0) @binding(1) var<storage, read_write> lods: array<u32>;
@group(0) @binding(2) var<uniform> cfg: Config;
@compute @workgroup_size(128) fn main(${s}) {
    ${f}
    if (i >= cfg.info.x) { return; }
    var level = 0u;
    while (level < cfg.info.y && distances[i] >= cfg.levels[level/4u][level%4u]) { level++; }
    lods[i] = level;
}`;function F(r){return{testBoxes(a,e,i,u){h(r,"testBoxes",l(a,!0),e,i,u)},testSpheres(a,e,i,u){h(r,"testSpheres",l(a,!0),e,i,u)},visibleIndices(a,e,i,u,n=4294967295,o=0,g=0,c=0,k=0){if(b(a,e,u,1),p(n),d(i,20),!(i.usage&256)||i===a||i===e)throw new TypeError("\u9700\u8981\u72EC\u7ACB\u7684 INDIRECT | STORAGE \u7ED8\u5236\u7F13\u51B2\u533A\u3002");let m=new Uint32Array(8);m.set(y.indirectDraw(u,o,g,c,k));let _=u?x(r,a,u,n):a;r.dispatch({key:"culling.scatter",code:C,bindings:[_,e,i],params:m,groups:t(r,Math.max(1,u))})},selectLOD(a,e,i,u){b(a,e,i,1),v(u);let n=new Uint32Array(260);n[0]=i,n[1]=u.length;let o=new Float32Array(n.buffer,16,u.length);o.set(u),v(o),i&&r.dispatch({key:"culling.lod",code:z,bindings:[a,e],params:n,groups:t(r,i)})}}}export{h as a,F as b};
//# sourceMappingURL=chunk-WN2FFGR7.js.map
