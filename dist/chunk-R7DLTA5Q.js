import{a as o}from"./chunk-MWFIF2BN.js";var g=`
struct Params { count: u32, nodes: u32, limit: f32, stride: u32 }
`;function v(t){return g+`
@group(0) @binding(0) var<storage, read> xyz: array<u32>;
@group(0) @binding(1) var<storage, read_write> keys: array<u32>;
@group(0) @binding(2) var<uniform> p: Params;
fn spread(v: u32) -> u32 {
    var a = v & 1023u;
    a = (a | (a << 16u)) & 0x030000ffu;
    a = (a | (a << 8u)) & 0x0300f00fu;
    a = (a | (a << 4u)) & 0x030c30c3u;
    return (a | (a << 2u)) & 0x09249249u;
}
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) gid: vec3u) {
    let i = gid.x + gid.y * p.stride;
    if (i >= p.count) { return; }
    let x = xyz[3u*i]; let y = xyz[3u*i+1u]; let z = xyz[3u*i+2u];
    keys[i] = ${t?"spread(x) | (spread(y) << 1u) | (spread(z) << 2u)":"(x * 73856093u) ^ (y * 19349663u) ^ (z * 83492791u)"};
}`}var y=v(!0),x=v(!1),b=g+`
struct Node { lo: vec3f, item: u32, hi: vec3f, escape: u32 }
@group(0) @binding(0) var<storage, read> tree: array<Node>;
@group(0) @binding(1) var<storage, read> rays: array<f32>;
@group(0) @binding(2) var<storage, read_write> output: array<vec2u>;
@group(0) @binding(3) var<uniform> p: Params;
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) gid: vec3u) {
    let i = gid.x + gid.y * p.stride;
    if (i >= p.count) { return; }
    let r = 6u*i;
    let o = vec3f(rays[r], rays[r+1u], rays[r+2u]);
    var d = vec3f(rays[r+3u], rays[r+4u], rays[r+5u]);
    let scale = max(abs(d.x), max(abs(d.y), abs(d.z)));
    if (scale > 0.0) { d = normalize(d / scale); }
    // \u5E73\u884C\u8F74\u72EC\u7ACB\u5224\u65AD\uFF0C\u7981\u6B62 0/0\u3002\u907F\u514D\u6808\u6DF1\u9650\u5236\uFF0Cescape \u4E00\u6B21\u8DF3\u8FC7\u6574\u68F5\u672A\u547D\u4E2D\u5B50\u6811\u3002
    let parallel = d == vec3f(0.0);
    let safe = select(d, vec3f(1.0), parallel);
    var best = 0xffffffffu;
    var limit = p.limit;
    var cursor = 0u;
    while (cursor < p.nodes) {
        let node = tree[cursor];
        let outside = (o < node.lo) | (o > node.hi);
        let a = (node.lo - o) / safe;
        let b = (node.hi - o) / safe;
        let enter = select(min(a,b), vec3f(0.0), parallel);
        let leave = select(max(a,b), vec3f(limit), parallel);
        let t0 = max(0.0, max(enter.x, max(enter.y, enter.z)));
        let t1 = min(limit, min(leave.x, min(leave.y, leave.z)));
        if (any(parallel & outside) || t0 > t1) {
            cursor = max(cursor+1u, node.escape);
        } else {
            cursor += 1u;
            if (node.item != 0xffffffffu && (t0 < limit || node.item < best)) {
                best = node.item;
                limit = t0;
            }
        }
    }
    output[i] = vec2u(best, select(bitcast<u32>(limit), 0x7f800000u, best == 0xffffffffu));
}`;function f(t,s){if(!Number.isSafeInteger(t)||t<0||t*s>4294967295)throw new RangeError("\u7A7A\u95F4\u6279\u5904\u7406\u8BB0\u5F55\u6570\u65E0\u6548")}function h(t){function s(r,u,e,a,n=0,i=0){if(!a)return;if(e.indexOf(e[e.length-1])!==e.length-1)throw new RangeError("\u8F93\u51FA\u4E0D\u5F97\u4E0E\u8F93\u5165\u5171\u7528 GPUBuffer");let c=t.device.limits.maxComputeWorkgroupsPerDimension,l=Math.min(c,Math.ceil(a/64)),m=Math.ceil(a/(64*l));if(m>c)throw new RangeError("\u7A7A\u95F4\u6279\u5904\u7406\u8D85\u51FA\u8C03\u5EA6\u4E0A\u9650");let p=new Uint32Array([a,n,0,l*64]);new Float32Array(p.buffer)[2]=i,t.dispatch({key:r,code:u,bindings:e,params:p,groups:[l,m]})}function d(r,u,e,a){f(e,12),o(r,e*12),o(u,e*4),s(a?"spatial-morton3d":"spatial-hash3d",a?y:x,[r,u],e)}return{raycastBVH(r,u,e,a,n,i=1/0){if(f(u,32),f(n,24),typeof i!="number"||!(i>=0)||i!==1/0&&!Number.isFinite(Math.fround(i)))throw new RangeError("\u65E0\u6548\u5C04\u7EBF\u8DDD\u79BB");o(r,Math.max(32,u*32)),o(e,24*n),o(a,8*n),s("spatial-raycast",b,[r,e,a],n,u,i===1/0?34028234663852886e22:i)},morton3D(r,u,e){d(r,u,e,!0)},hash3D(r,u,e){d(r,u,e,!1)}}}export{h as a};
//# sourceMappingURL=chunk-R7DLTA5Q.js.map
