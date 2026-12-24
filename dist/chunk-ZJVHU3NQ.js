import{a as o}from"./chunk-MWFIF2BN.js";var v={rayTriangle:[6,9,1],raySphere:[6,4,1],rayBox:[6,6,1],rayCapsule:[6,7,1],sphereSphere:[4,4,1],sphereBox:[4,6,1],boxBox:[6,6,1],pointTriangleDistance:[3,9,1],closestPointOnTriangle:[3,9,3]},m=`
@group(0) @binding(0) var<storage,read> a: array<u32>;
@group(0) @binding(1) var<storage,read> b: array<u32>;
@group(0) @binding(2) var<storage,read_write> dst: array<u32>;
@group(0) @binding(3) var<uniform> params: vec4u;
const miss = 3.402823466e38f;
fn left3(i: u32) -> vec3f { return bitcast<vec3f>(vec3u(a[i], a[i+1], a[i+2])); }
fn right3(i: u32) -> vec3f { return bitcast<vec3f>(vec3u(b[i], b[i+1], b[i+2])); }
fn direction(x: vec3f) -> vec3f {
    let scale = max(max(abs(x.x),abs(x.y)),abs(x.z));
    if (scale == 0) { return vec3f(0); }
    let v = x / scale;
    return v / length(v);
}
`,k=`
fn ball(p: vec3f, d: vec3f, r: f32) -> f32 {
    if (r < 0) { return miss; }
    if (length(p) <= r) { return 0; }
    let s = -dot(p, d);
    if (s < 0 || all(d == vec3f(0))) { return miss; }
    let h = length(cross(p, d));
    if (h > r) { return miss; }
    return max(0., s - sqrt((r-h)*(r+h)));
}
`,B={raySphere:"return ball(origin - lo, d, bitcast<f32>(b[j+3]));",rayBox:`
    let hi = right3(j+3);
    if (any(lo > hi)) { return miss; }
    var near = 0.; var far = miss;
    for (var k = 0u; k < 3; k++) {
        if (d[k] == 0.) {
            if (origin[k] < lo[k] || origin[k] > hi[k]) { return miss; }
        } else {
            let t0 = (lo[k] - origin[k]) / d[k];
            let t1 = (hi[k] - origin[k]) / d[k];
            near = max(near, min(t0, t1)); far = min(far, max(t0, t1));
        }
    }
    return select(miss, near, near <= far);`,rayTriangle:`
    let ab = right3(j+3) - lo; let ac = right3(j+6) - lo;
    let p = cross(d, ac); let det = dot(ab, p);
    if (det == 0.) { return miss; }
    let offset = origin - lo; let q = cross(offset, ab);
    let v = dot(offset, p) * sign(det); let w = dot(d, q) * sign(det);
    if (v < 0 || w < 0 || v + w > abs(det)) { return miss; }
    let t = dot(ac, q) / det;
    return select(miss, max(0.,t), t >= 0.);`,rayCapsule:`
    let hi = right3(j+3); let r = bitcast<f32>(b[j+6]);
    if (r < 0) { return miss; }
    let p = origin - lo; let ab = hi - lo; let height = length(ab);
    var best = ball(p, d, r);
    if (height == 0 || best == 0) { return best; }
    best = min(best, ball(origin - hi, d, r));
    let axis = ab / height; let h = dot(p, axis); let rate = dot(d, axis);
    let radial = p - h * axis; let velocity = d - rate * axis; let speed = length(velocity);
    if (h >= 0 && h <= height && length(radial) <= r) { return 0; }
    if (speed > 0) {
        let distance = ball(radial, velocity / speed, r);
        if (distance < miss) {
            let t = distance / speed; let level = h + rate * t;
            if (level >= 0 && level <= height) { best = min(best, t); }
        }
    }
    return best;`},w={sphereSphere:`let r = bitcast<f32>(a[i+3]); let s = bitcast<f32>(b[j+3]);
    let hit = r >= 0 && s >= 0 && length(x-y) <= r+s;`,sphereBox:`let hi = right3(j+3);
    let hit = all(y <= hi) && length(max(max(y-x,x-hi),vec3f(0))) <= bitcast<f32>(a[i+3]);`,boxBox:`let hi = left3(i+3); let top = right3(j+3);
    let hit = all(x <= hi) && all(y <= top) && all(x <= top) && all(y <= hi);`},j=`
fn edge(p: vec3f, u: vec3f, v: vec3f) -> vec3f {
    let axis = v - u; let d = dot(axis, axis); let s = dot(p-u, axis);
    if (d == 0 || s <= 0) { return u; }
    if (s >= d) { return v; }
    return u + axis * (s / d);
}
fn closest(p: vec3f, x: vec3f, y: vec3f, z: vec3f) -> vec3f {
    let ab = y-x; let ac = z-x; let ap = p-x; let n = cross(ab, ac); let nn = dot(n,n);
    let v = dot(cross(ap, ac), n); let w = dot(cross(ab, ap), n);
    if (nn > 0 && v >= 0 && w >= 0 && v+w <= nn) { return p - n * (dot(ap,n) / nn); }
    let s = edge(p,x,y); let t = edge(p,y,z); let u = edge(p,z,x);
    let ds = dot(s-p,s-p); let dt = dot(t-p,t-p); let du = dot(u-p,u-p);
    if (ds <= dt && ds <= du) { return s; }
    return select(u,t,dt <= du);
}
`;function E(t){let[r,a,s]=v[t],n="",i,e;return t==="pointTriangleDistance"||t==="closestPointOnTriangle"?(e="0x7fc00000u",n=j,i=`let q = closest(x, y, right3(j+3), right3(j+6));
    `+(s===1?"dst[k] = bitcast<u32>(length(x-q));":"dst[k] = bitcast<u32>(q.x); dst[k+1] = bitcast<u32>(q.y); dst[k+2] = bitcast<u32>(q.z);")):t==="sphereSphere"||t==="sphereBox"||t==="boxBox"?(e="0u",i=`${w[t]}
    dst[k] = select(0u, 1u, hit);`):(e="0x7f800000u",n=(t==="raySphere"||t==="rayCapsule"?k:"")+`
fn ray(origin: vec3f, d: vec3f, lo: vec3f, j: u32) -> f32 {
    ${B[t]}
}`,i=`let t = ray(x, direction(left3(i+3)), y, j);
    dst[k] = select(0x7f800000u, bitcast<u32>(t), t < miss);`),`${m}${n}
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id: vec3u) {
    let tid = id.x + id.y * params.w;
    if (tid >= params.x) { return; }
    let i = tid * params.y; let j = tid * params.z; let k = tid * ${s}u;
    var bits = 0u;
    for (var index = 0u; index < ${r}; index++) { bits = max(bits, a[i+index] & 0x7fffffffu); }
    for (var index = 0u; index < ${a}; index++) { bits = max(bits, b[j+index] & 0x7fffffffu); }
    if (bits >= 0x7f800000u) {
        ${Array.from({length:s},(l,u)=>`dst[k+${u}] = ${e};`).join(" ")} return;
    }
    let x = left3(i); let y = right3(j);
    ${i}
}`}var b=new Map;function $(t){function r(a){return(s,n,i,e,l="none")=>{if(!Number.isSafeInteger(e)||e<0||e>4294967295)throw new RangeError("\u78B0\u649E\u8BB0\u5F55\u6570\u65E0\u6548\u3002");if(l!=="none"&&l!=="left"&&l!=="right")throw new TypeError("\u65E0\u6548\u7684\u5E7F\u64AD\u6A21\u5F0F\u3002");if(s===i||n===i)throw new TypeError("\u78B0\u649E\u8F93\u51FA\u4E0D\u5F97\u4E0E\u8F93\u5165\u5171\u7528\u7F13\u51B2\u533A\u3002");if(!e)return;let[u,c,y]=v[a],h=l==="left"?0:u,p=l==="right"?0:c;o(s,((e-1)*h+u)*4),o(n,((e-1)*p+c)*4),o(i,e*y*4);let x=t.device.limits.maxComputeWorkgroupsPerDimension,f=Math.min(Math.ceil(e/64),x),g=Math.ceil(e/(64*f));if(g>x)throw new RangeError("\u78B0\u649E\u8C03\u5EA6\u8D85\u51FA\u8BBE\u5907\u9650\u5236\u3002");let d=b.get(a);d||b.set(a,d=E(a)),t.dispatch({key:`collision.${a}`,code:d,bindings:[s,n,i],groups:[f,g],params:new Uint32Array([e,h,p,f*64])})}}return{rayTriangle:r("rayTriangle"),raySphere:r("raySphere"),rayBox:r("rayBox"),rayCapsule:r("rayCapsule"),sphereSphere:r("sphereSphere"),sphereBox:r("sphereBox"),boxBox:r("boxBox"),pointTriangleDistance:r("pointTriangleDistance"),closestPointOnTriangle:r("closestPointOnTriangle")}}export{$ as a};
//# sourceMappingURL=chunk-ZJVHU3NQ.js.map
