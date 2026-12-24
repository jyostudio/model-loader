import{a as l}from"./chunk-MWFIF2BN.js";var s=64;function E(a){let u=t=>`
        fn load${t}(k: u32, width: u32) -> vec4f {
            var v = vec4f(${t}[k], ${t}[k+1u], 0.0, 0.0);
            if (width >= 3u) { v.z = ${t}[k+2u]; }
            if (width == 4u) { v.w = ${t}[k+3u]; }
            return v;
        }`,r={add:"store(k, loadA(k, p.width) + loadB(k, p.width));",dot:"dst[i] = bitcast<u32>(dot(loadA(k, p.width), loadB(k, p.width)));",normalize:`
            let v = loadA(k, p.width);
            let a = abs(v);
            let scale = max(max(a.x, a.y), max(a.z, a.w));
            if (scale == 0.0) {
                // WGSL \u7981\u6B62\u4F7F\u7528 NaN \u5E38\u91CF\uFF0C\u76F4\u63A5\u5199\u5165\u9759\u9ED8 NaN \u7684\u4F4D\u6A21\u5F0F\u3002
                for (var j = 0u; j < p.width; j++) { dst[k+j] = 0x7fc00000u; }
            } else {
                // \u5148\u6309\u6700\u5927\u5206\u91CF\u5F52\u4E00\u5316\uFF0C\u907F\u514D\u5927/\u5C0F f32 \u5411\u91CF\u7684\u957F\u5EA6\u5E73\u65B9\u6EA2\u51FA\u6216\u4E0B\u6EA2\u3002
                store(k, normalize(v / scale));
            }`,cross:"store(k, vec4f(cross(loadA(k, 3u).xyz, loadB(k, 3u).xyz), 0.0));",rotate:`
            let v = loadA(k, 3u).xyz;
            let q = loadB(i * 4u, 4u);
            let t = 2.0 * cross(q.xyz, v);
            store(k, vec4f(v + q.w * t + cross(q.xyz, t), 0.0));`,quaternion:`
            let a = loadA(k, 4u);
            let b = loadB(k, 4u);
            store(k, vec4f(a.xyz * b.w + b.xyz * a.w + cross(a.xyz, b.xyz), a.w * b.w - dot(a.xyz, b.xyz)));`,matrix:`
            // \u884C\u4E3B\u5E8F A * B\uFF1A\u8F93\u51FA\u7684\u6BCF\u4E00\u884C\u90FD\u662F B \u7684\u8F6C\u7F6E\u4E58\u4EE5 A \u7684\u4E00\u884C\u3002
            let bt = mat4x4f(loadB(k, 4u), loadB(k+4u, 4u), loadB(k+8u, 4u), loadB(k+12u, 4u));
            for (var row = k; row < k+16u; row += 4u) {
                store(row, bt * loadA(row, 4u));
            }`};return`
        struct Params { matrix: mat4x4f, count: u32, width: u32 }
        @group(0) @binding(${a==="normalize"?2:3}) var<uniform> p: Params;
        @group(0) @binding(0) var<storage, read_write> dst: array<u32>;
        @group(0) @binding(1) var<storage, read> A: array<f32>;
        ${a==="normalize"?"":"@group(0) @binding(2) var<storage, read> B: array<f32>;"}
        ${u("A")}
        ${a==="normalize"?"":u("B")}
        fn store(k: u32, v: vec4f) {
            let bits = bitcast<vec4u>(v);
            dst[k] = bits.x;
            dst[k+1u] = bits.y;
            if (p.width >= 3u) { dst[k+2u] = bits.z; }
            if (p.width >= 4u) { dst[k+3u] = bits.w; }
        }
        @compute @workgroup_size(${s})
        fn main(@builtin(global_invocation_id) id: vec3u, @builtin(num_workgroups) groups: vec3u) {
            let i = id.y * groups.x * ${s}u + id.x;
            if (i >= p.count) { return; }
            let k = i * p.width;
            ${r[a]}
        }
    `}function g(a){let u=a?"dst":"src";return`
        struct Params { matrix: mat4x4f, count: u32, width: u32 }
        @group(0) @binding(${a?1:2}) var<uniform> p: Params;
        @group(0) @binding(0) var<storage, read_write> dst: array<f32>;
        ${a?"":"@group(0) @binding(1) var<storage, read> src: array<f32>;"}

        @compute @workgroup_size(${s})
        fn main(@builtin(global_invocation_id) id: vec3u, @builtin(num_workgroups) groups: vec3u) {
            let i = id.y * groups.x * ${s}u + id.x;
            if (i >= p.count) { return; }
            // \u4F7F\u7528\u6807\u91CF\u7D22\u5F15\u4EE5\u4FDD\u6301\u7D27\u5BC6 xyz \u8BB0\u5F55\u7684 12 \u5B57\u8282\u6B65\u957F\u3002
            let k = i * p.width;
            var v = vec4f(${u}[k], ${u}[k+1u], 0.0, 1.0);
            if (p.width >= 3u) { v.z = ${u}[k+2u]; }
            if (p.width == 4u) { v.w = ${u}[k+3u]; }
            // \u884C\u4E3B\u5E8F\u7684 Matrix \u6570\u636E\u5728 WGSL \u5217\u4E3B\u5E8F\u5E03\u5C40\u4E0B\u7B49\u4EF7\u4E8E\u8F6C\u7F6E\u540E\u7684\u77E9\u9635\u3002
            let q = p.matrix * v;
            dst[k] = q.x;
            dst[k+1u] = q.y;
            if (p.width >= 3u) { dst[k+2u] = q.z; }
            if (p.width == 4u) { dst[k+3u] = q.w; }
        }
    `}var m=new Map;function e(a,u,r,t,o,i,n,F){if(!Number.isSafeInteger(i)||i<0||![2,3,4,16].includes(n))throw new RangeError("\u65E0\u6548\u7684\u5411\u91CF\u6570\u91CF\u6216\u7EF4\u5EA6\u3002");if(!i)return;let c=i*n*4;if(l(r,c),l(o,u==="dot"?i*4:c),t&&l(t,u==="rotate"?i*16:c),u!=="transform"&&(o===r||o===t))throw new TypeError("\u8F93\u51FA\u7F13\u51B2\u533A\u5FC5\u987B\u72EC\u7ACB\u3002");let w=new Float32Array(20);F&&w.set(F),new Uint32Array(w.buffer,64,2).set([i,n]);let v="vector."+u+(o===r?".inPlace":""),d=m.get(v);d||(d=u==="transform"?g(o===r):E(u),m.set(v,d));let p=Math.ceil(i/s),k=Math.min(p,a.device.limits.maxComputeWorkgroupsPerDimension);a.dispatch({key:v,code:d,groups:[k,Math.ceil(p/k)],params:w,bindings:o===r?[o]:t?[o,r,t]:[o,r]})}function f(a){if(a!==2&&a!==3&&a!==4)throw new RangeError("\u9700\u8981 2\u30013 \u6216 4 \u4E2A\u5206\u91CF\u3002");return a}function b(a){return{transform(u,r,t,o,i=3){let n="length"in r?r:r.values;if(n.length!==16)throw new RangeError("\u9700\u8981 4\xD74 \u77E9\u9635\u3002");e(a,"transform",u,void 0,t,o,f(i),n)},add(u,r,t,o,i=3){e(a,"add",u,r,t,o,f(i))},dot(u,r,t,o,i=3){e(a,"dot",u,r,t,o,f(i))},normalize(u,r,t,o=3){e(a,"normalize",u,void 0,r,t,f(o))},cross(u,r,t,o){e(a,"cross",u,r,t,o,3)},rotate(u,r,t,o){e(a,"rotate",u,r,t,o,3)},multiplyMatrices(u,r,t,o){e(a,"matrix",u,r,t,o,16)},multiplyQuaternions(u,r,t,o){e(a,"quaternion",u,r,t,o,4)}}}export{e as a,b};
//# sourceMappingURL=chunk-4CH6WVUN.js.map
