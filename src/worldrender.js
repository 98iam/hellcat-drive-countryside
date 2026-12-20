/* Hellcat Drive — world rendering: streamed LOD terrain chunks (roads drawn per-pixel in the terrain shader),
   instanced vegetation / rocks, farm buildings, power lines, signs, water, sky and lighting presets. */
(function (root) {
  'use strict';

  const GLSL_NOISE = `
float hash12(vec2 p){ vec3 p3 = fract(vec3(p.xyx) * .1031); p3 += dot(p3, p3.yzx + 33.33); return fract((p3.x + p3.y) * p3.z); }
float vnoise(vec2 p){ vec2 i = floor(p), f = fract(p); vec2 u = f*f*(3.0-2.0*f);
  return mix(mix(hash12(i), hash12(i+vec2(1.0,0.0)), u.x), mix(hash12(i+vec2(0.0,1.0)), hash12(i+vec2(1.0,1.0)), u.x), u.y); }
float fbm3(vec2 p){ return vnoise(p)*0.55 + vnoise(p*2.03)*0.28 + vnoise(p*4.1)*0.17; }
`;
  // All Road helpers: a painted line of half-width hw at distance d (metres), anti-aliased for a pixel footprint px and
  // fading out (not shimmering) once it's thinner than a pixel; street-light pools along an avenue (heads 6.2 m either
  // side of its centre line, every 48 m, 8.9 m up)
  const GLSL_TARMAC = `
float tline(float d, float hw, float px){ return clamp((hw - abs(d)) / px + 0.5, 0.0, 1.0) * min(1.0, 2.0 * hw / px); }
float lampLight(float lat, float al){
  float a = mod(al, 48.0) - 24.0, b = a - sign(a) * 48.0, l1 = lat - 6.2, l2 = lat + 6.2;
  return pow(79.0 / (79.0 + l1*l1 + a*a), 1.3) + pow(79.0 / (79.0 + l1*l1 + b*b), 1.3) + pow(79.0 / (79.0 + l2*l2 + a*a), 1.3) + pow(79.0 / (79.0 + l2*l2 + b*b), 1.3);
}
`;

  function create(THREE, scene, W, opts) {
    const C = W.C, CH = C.CHUNK;
    const q = Object.assign({ viewDist: 1700, propDist: 650, treeDensity: 1, shadows: true }, opts || {});
    const group = new THREE.Group(); group.name = 'world'; scene.add(group);

    // ---------------------------------------------------------------- terrain material
    const rns = [], rew = [];
    for (let i = 0; i < 15; i++) { rns.push(new THREE.Vector4()); rew.push(new THREE.Vector4()); }
    const fNS = new Float32Array(60), fEW = new Float32Array(60);
    // the tracks (rally stages, the windy mower course, an offroad race's course): the distance from the centre line, baked
    // once into a texture from worldgen's own line (0.1 m steps to 25.5 m) - the shader paints the road, its edges and
    // verges from it - and in its second channel the zone of the course there (an offroad course's mud holes, washes...)
    const TRK = W.track, trkBox = new THREE.Vector4(0, 0, 1, 1);
    let trkTex = null;
    if (TRK) {
      const M = 26, res = TRK.kind === 'mow' ? 0.5 : 1, bx0 = TRK.box[0] - M, bz0 = TRK.box[1] - M;
      const w = Math.ceil((TRK.box[2] - TRK.box[0] + 2 * M) / res), h = Math.ceil((TRK.box[3] - TRK.box[1] + 2 * M) / res);
      const df = new Float32Array(w * h).fill(25.5), zf = new Uint8Array(w * h);
      for (let i = 0; i < TRK.n; i++) {
        const j = (i + 1) % TRK.n, ax = TRK.x[i], az = TRK.z[i], dx = TRK.x[j] - ax, dz = TRK.z[j] - az, l2 = dx * dx + dz * dz || 1;
        const ia = Math.max(0, Math.floor((Math.min(ax, ax + dx) - 25.5 - bx0) / res)), ib = Math.min(w - 1, Math.ceil((Math.max(ax, ax + dx) + 25.5 - bx0) / res));
        const ja = Math.max(0, Math.floor((Math.min(az, az + dz) - 25.5 - bz0) / res)), jb = Math.min(h - 1, Math.ceil((Math.max(az, az + dz) + 25.5 - bz0) / res));
        for (let b = ja; b <= jb; b++) {
          const pz = bz0 + (b + 0.5) * res - az;
          for (let a = ia; a <= ib; a++) {
            const px = bx0 + (a + 0.5) * res - ax;
            let t = (px * dx + pz * dz) / l2; t = t < 0 ? 0 : t > 1 ? 1 : t;
            const ex = px - dx * t, ez = pz - dz * t, d = Math.sqrt(ex * ex + ez * ez), k = b * w + a;
            if (d < df[k]) { df[k] = d; zf[k] = TRK.zone ? TRK.zone[i] : 0; }
          }
        }
      }
      const u8 = new Uint8Array(w * h * 2);
      for (let k = 0; k < w * h; k++) { u8[k * 2] = Math.round(Math.min(25.5, df[k]) * 10); u8[k * 2 + 1] = zf[k]; }
      trkTex = new THREE.DataTexture(u8, w, h, THREE.RGFormat, THREE.UnsignedByteType);
      trkTex.unpackAlignment = 1; trkTex.magFilter = THREE.LinearFilter; trkTex.minFilter = THREE.LinearMipmapLinearFilter; trkTex.generateMipmaps = true;
      trkTex.needsUpdate = true;
      trkBox.set(bx0, bz0, 1 / (w * res), 1 / (h * res));
    }
    const DUNEMAP = W.map === 'dunes';
    const terrUniforms = { uRNS: { value: rns }, uREW: { value: rew }, uWater: { value: TRK || DUNEMAP ? -1e4 : C.WATER_LEVEL },   // (no lakes by the tracks, none in the desert)
      uMap: { value: DUNEMAP ? 8 : TRK ? (TRK.kind === 'uni' ? 10 : TRK.kind === 'offroad' ? 9 : TRK.kind === 'mow' ? 7 : 6) : W.map === 'drag' || W.map === 'dirtdrag' ? 2 : W.map === 'tarmac' ? 3 : W.map === 'arena' || W.map === 'ramps' ? 4 : W.map === 'mowtrack' ? 5 : 0 }, uLamp: { value: 0 }, uDirt: { value: W.map === 'dirtdrag' ? 1 : 0 }, uPrep: { value: W.prep ? 1 : 0 }, uRamps: { value: W.map === 'ramps' ? 1 : 0 },
      uTrk: { value: trkTex }, uTrkBox: { value: trkBox }, uTrkW: { value: TRK ? TRK.W / 2 : 0 },
      uBiome: { value: TRK && TRK.kind === 'offroad' ? ['dunes', 'forest', 'desert', 'mud', 'mountain'].indexOf(TRK.biome) : 0 } };
    const terrainMat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 1, metalness: 0 });
    terrainMat.onBeforeCompile = (sh) => {
      Object.assign(sh.uniforms, terrUniforms);
      sh.vertexShader = 'attribute vec2 aData;\nvarying vec3 vWPos;\nvarying vec2 vData;\nvarying vec3 vWN;\n' +
        sh.vertexShader.replace('#include <worldpos_vertex>', `#include <worldpos_vertex>
  vWPos = (modelMatrix * vec4(transformed, 1.0)).xyz; vData = aData; vWN = normalize(mat3(modelMatrix) * objectNormal);`);
      sh.fragmentShader = `uniform vec4 uRNS[15];\nuniform vec4 uREW[15];\nuniform float uWater;\nuniform float uMap;\nuniform float uLamp;\nuniform float uDirt;\nuniform float uPrep;\nuniform float uRamps;\nuniform sampler2D uTrk;\nuniform vec4 uTrkBox;\nuniform float uTrkW;\nuniform float uBiome;\nuniform float uTime;\nvarying vec3 vWPos;\nvarying vec2 vData;\nvarying vec3 vWN;\nfloat terrRough;\nvec3 terrGlow;\nfloat terrBump;\n` + GLSL_NOISE + GLSL_TARMAC +
        sh.fragmentShader
          .replace('#include <color_fragment>', `
  {
    vec2 P = vWPos.xz;
    float dist = length(vWPos - cameraPosition);
    float slope = 1.0 - vWN.y;
    float H = vWPos.y;
    float n1 = vnoise(P * 0.045), n2 = fbm3(P * 0.011 + 7.0), n3 = vnoise(P * 0.45), n4 = vnoise(P * 0.17 + 3.0), n5 = fbm3(P * 0.004 + 21.0);
    // ---- meadow: sunlit greens broken by dry golden sweeps and deeper clover-green hollows
    vec3 col = mix(vec3(0.072, 0.165, 0.032), vec3(0.15, 0.235, 0.052), smoothstep(0.22, 0.78, n1));
    col = mix(col, vec3(0.29, 0.26, 0.082), smoothstep(0.52, 0.88, n2) * 0.7);
    col = mix(col, vec3(0.040, 0.095, 0.026), smoothstep(0.58, 0.92, n4) * 0.42);
    col *= 0.92 + 0.16 * n5;
    // (fine grass grain close up from two rotated noise fields, so it never reads as a square grid; fades before it shimmers)
    float nearG = 1.0 - smoothstep(18.0, 95.0, dist);
    vec2 Pr = vec2(P.x * 0.82 - P.y * 0.57, P.x * 0.57 + P.y * 0.82);
    float g1 = vnoise(P * 1.35), g2 = vnoise(Pr * 3.6 + 4.0), g3 = vnoise(Pr * 7.9 - P * 1.9);
    col *= 1.0 + ((g1 - 0.5) * 0.20 + (g2 - 0.5) * 0.12 + (g3 - 0.5) * 0.055) * nearG;
    float forest = vData.x;
    col = mix(col, vec3(0.055, 0.095, 0.032), forest * 0.55);
    col = mix(col, vec3(0.03, 0.06, 0.028), forest * smoothstep(300.0, 800.0, dist) * 0.85);
    // ---- rock: banded strata (tilted by a slow warp), warm ochre seams, dark cracks, mossy ledges
    float rw = vnoise(P * 0.085) * 2.2 + vnoise(P * 0.31) * 0.7;
    float strata = sin(H * 0.36 + rw * 3.2 + n2 * 4.0);
    float beds = sin(H * 1.25 + rw * 7.0 + n4 * 3.0);
    vec3 rock = mix(vec3(0.085, 0.078, 0.072), vec3(0.34, 0.305, 0.26), smoothstep(-0.55, 0.75, strata * 0.62 + (vnoise(P * 0.2) - 0.5) * 1.1));
    rock = mix(rock, vec3(0.23, 0.15, 0.085), smoothstep(0.25, 0.92, beds) * smoothstep(0.45, 0.8, vnoise(P * 0.12 + 9.0)) * 0.6);
    rock *= 0.82 + 0.36 * vnoise(P * 0.75);
    // alpine tundra on the shoulders: dull olive/heather before the rock takes over
    float alpine = smoothstep(62.0, 118.0, H + n2 * 22.0);
    col = mix(col, mix(vec3(0.11, 0.135, 0.055), vec3(0.21, 0.19, 0.095), smoothstep(0.3, 0.75, n1)), alpine * 0.8);
    // rock takes over on steep faces (break the line up with noise so it isn't a contour stripe)
    float rk = smoothstep(0.15, 0.40, slope + (vnoise(P * 0.11) - 0.5) * 0.13);
    col = mix(col, rock, rk);
    // ---- water's edge
    col = mix(col, vec3(0.46, 0.415, 0.31), 1.0 - smoothstep(uWater + 0.5, uWater + 2.8, H));
    col = mix(col, vec3(0.13, 0.125, 0.11), 1.0 - smoothstep(uWater - 2.5, uWater + 0.15, H));
    // ---- snow: only the high country, filling the gentler benches and couloirs, rock still breaking through the faces
    float sline = 132.0 + n2 * 26.0 + (vnoise(P * 0.028) - 0.5) * 22.0;
    float snow = smoothstep(sline, sline + 22.0, H + n5 * 14.0) * (1.0 - smoothstep(0.34, 0.62, slope + (vnoise(P * 0.5) - 0.5) * 0.22));
    snow = clamp(snow + smoothstep(0.66, 0.9, rk) * smoothstep(sline + 10.0, sline + 36.0, H) * 0.75, 0.0, 1.0);
    vec3 snowC = mix(vec3(0.66, 0.75, 0.90), vec3(0.92, 0.94, 0.98), smoothstep(0.2, 0.85, vWN.y + (n3 - 0.5) * 0.3));
    col = mix(col, snowC, snow);
    // ---- micro relief for the normal (grass tussocks, rock ledges, snow drifts: metres, faded with distance)
    float fineFade = 1.0 - smoothstep(16.0, 110.0, dist);
    float rockFade = 1.0 - smoothstep(220.0, 900.0, dist);
    float hb = ((vnoise(P * 1.45) - 0.5) * 0.085 + (vnoise(Pr * 3.7 + 4.0) - 0.5) * 0.030) * (1.0 - snow) * fineFade;
    hb += ((strata * 0.5 + (vnoise(P * 0.55) - 0.5) * 0.9 + (vnoise(Pr * 2.3 + 7.0) - 0.5) * 0.28 * fineFade) * 0.65 + (vnoise(P * 0.16) - 0.5) * 1.3) * rk * rockFade;
    hb += (vnoise(P * 0.28) - 0.5) * 0.35 * snow * rockFade;
    terrBump = hb;
    float rough = mix(1.0, 0.93, snow * 0.5);
    terrGlow = vec3(0.0);
    // ---- road network (mirrors worldgen.roadInfo)
    float sdNS = 1e5, sdEW = 1e5;
    if (uMap < 2.5) for (int i = 0; i < 5; i++) {
      vec4 a = uRNS[i*3], b = uRNS[i*3+1], c = uRNS[i*3+2];
      float t = vWPos.z;
      float s1 = a.z*t + a.w, s2 = b.y*t + b.z, s3 = c.x*t + c.y;
      float ctr = a.x + a.y*sin(s1) + b.x*sin(s2) + b.w*sin(s3);
      float sl = a.y*a.z*cos(s1) + b.x*b.y*cos(s2) + b.w*c.x*cos(s3);
      float sd = (vWPos.x - ctr) * inversesqrt(1.0 + sl*sl);
      if (abs(sd) < abs(sdNS)) sdNS = sd;
      a = uREW[i*3]; b = uREW[i*3+1]; c = uREW[i*3+2];
      t = vWPos.x;
      s1 = a.z*t + a.w; s2 = b.y*t + b.z; s3 = c.x*t + c.y;
      ctr = a.x + a.y*sin(s1) + b.x*sin(s2) + b.w*sin(s3);
      sl = a.y*a.z*cos(s1) + b.x*b.y*cos(s2) + b.w*c.x*cos(s3);
      sd = (vWPos.z - ctr) * inversesqrt(1.0 + sl*sl);
      if (abs(sd) < abs(sdEW)) sdEW = sd;
    }
    float dNS = abs(sdNS), dEW = abs(sdEW);
    bool isNS = dNS < dEW;
    float d = min(dNS, dEW), sdr = isNS ? sdNS : sdEW, dOther = isNS ? dEW : dNS;
    float along = isNS ? vWPos.z : vWPos.x;
    float aa = max(fwidth(d), 0.003);
    if (uMap > 9.5) {
      // ---- the BMX track's venue: a mown field (light and dark stripes) round red clay mounds - the start hill's sides,
      // the backs of the berms, the jumps' wings - the track itself its own mesh on top
      vec2 tuv = (P - uTrkBox.xy) * uTrkBox.zw;
      float td = tuv.x > 0.0 && tuv.x < 1.0 && tuv.y > 0.0 && tuv.y < 1.0 ? texture2D(uTrk, tuv).r * 25.5 : 25.5;
      float m1 = vnoise(P * 0.35), m2 = vnoise(P * 2.2), m3 = vnoise(P * 9.0);
      float sf = fract(P.x / 8.0 + 0.25), stripe = smoothstep(0.47, 0.53, sf) * (1.0 - smoothstep(0.97, 1.0, sf)) + (1.0 - smoothstep(0.0, 0.03, sf));
      vec3 g = mix(vec3(0.15, 0.26, 0.065), vec3(0.19, 0.31, 0.085), m1) * (0.9 + 0.1 * m2 + 0.08 * m3) * mix(0.92, 1.06, stripe);
      g = mix(g, col, smoothstep(24.0, 25.4, td) * 0.35);
      vec3 clay = mix(vec3(0.42, 0.15, 0.06), vec3(0.5, 0.21, 0.09), m1) * (0.88 + 0.1 * m2 + 0.06 * m3);
      float mound = max(1.0 - smoothstep(uTrkW + 0.6, uTrkW + 1.6, td), smoothstep(0.06, 0.3, vWPos.y) * (1.0 - smoothstep(14.0, 18.0, td)));
      float edge = (vnoise(P * 1.3) - 0.5) * 0.25;
      col = mix(g, clay, clamp(mound + edge * mound, 0.0, 1.0));
      rough = 0.97;
    } else if (uMap > 8.5) {
      // ---- an offroad race: the terrain painted its own way, the course worn into it. td: metres from the centre line;
      // zone: the course's mud holes (forest, 1), sandy washes (desert, 2), firm dry stretches (the bog, 3)
      vec2 tuv = (P - uTrkBox.xy) * uTrkBox.zw;
      vec4 tt = tuv.x > 0.0 && tuv.x < 1.0 && tuv.y > 0.0 && tuv.y < 1.0 ? texture2D(uTrk, tuv) : vec4(1.0, 0.0, 0.0, 0.0);
      float td = tt.r * 25.5, zn = tt.g * 255.0;
      float m1 = vnoise(P * 0.35), m2 = vnoise(P * 2.2), m3 = vnoise(P * 9.0);
      float edge = uTrkW + (vnoise(P * 0.9) - 0.5) * 0.9 + (m3 - 0.5) * 0.3;
      float onT = 1.0 - smoothstep(edge - 0.45, edge + 0.45, td);
      float verge = 1.0 - smoothstep(uTrkW + 0.5, uTrkW + 3.2, td);
      // (the lines everyone takes: packed darker, wandering a little)
      float ruts = (exp(-pow((td - 1.0) / 0.5, 2.0)) + 0.6 * exp(-pow((td - uTrkW * 0.6) / 0.55, 2.0))) * (0.55 + 0.45 * vnoise(P * 0.5));
      float slope = 1.0 - vWN.y;
      vec3 base = col, trk = col, vg = col; float rT = 0.95;
      if (uBiome < 0.5) {
        // dunes: golden sand, wind ripples across it (none on the slip faces or far off); the course churned up -
        // darker, rutted, no ripples left on it
        vec2 U = vec2(0.96, 0.28);
        float s1 = vnoise(P * 0.06), s2 = fbm3(P * 0.004 + 3.0), s4 = vnoise(P * 9.0);
        vec3 c = mix(vec3(0.42, 0.24, 0.085), vec3(0.5, 0.3, 0.115), s1) * (0.94 + 0.05 * m2 + 0.03 * s4);
        c = mix(c, vec3(0.46, 0.21, 0.065), smoothstep(0.55, 0.85, s2) * 0.4);
        float slip = smoothstep(0.18, 0.4, dot(vWN.xz, U));
        float rq = dot(P, U) / 0.3 + vnoise(P * 0.45) * 3.0 + vnoise(P * 2.1) * 0.6, rf = fract(rq);
        float rip = rf < 0.78 ? rf / 0.78 : (1.0 - rf) / 0.22;
        float rfade = (1.0 - smoothstep(6.0, 40.0, dist)) * (1.0 - smoothstep(0.2, 0.45, fwidth(rq))) * (1.0 - slip) * (1.0 - onT);
        base = c * (1.0 + 0.05 * slip) * (1.0 + 0.1 * (rip - 0.5) * rfade);
        trk = c * (0.86 + 0.08 * m2) * (1.0 - 0.18 * ruts);
        vg = mix(base, trk, 0.5);
      } else if (uBiome < 1.5) {
        // forest: the woodland floor as it is; a brown dirt track, the mud holes black and wet
        vec3 dirt = mix(vec3(0.2, 0.13, 0.075), vec3(0.27, 0.18, 0.1), m1) * (0.85 + 0.12 * m2 + 0.06 * m3) * (1.0 - 0.25 * ruts);
        float mud = clamp(zn, 0.0, 1.0);
        trk = mix(dirt, vec3(0.06, 0.045, 0.03) * (0.85 + 0.3 * m2), mud);
        rT = mix(0.95, 0.32, mud * (0.6 + 0.4 * m1));
        vg = mix(col, vec3(0.19, 0.14, 0.08) * (0.8 + 0.3 * m2), 0.65);
      } else if (uBiome < 2.5) {
        // desert: pale khaki hardpan with reddish streaks and gravel patches, banded red rock up the mesas; the course a
        // lighter packed track, its washes pale loose sand, gravel thrown up along its edges
        float s1 = vnoise(P * 0.05), s2 = fbm3(P * 0.006 + 2.0);
        vec3 c = mix(vec3(0.27, 0.19, 0.11), vec3(0.33, 0.24, 0.14), s1) * (0.92 + 0.08 * m2 + 0.05 * m3);
        c = mix(c, vec3(0.3, 0.15, 0.075), smoothstep(0.55, 0.85, s2) * 0.45);
        c = mix(c, vec3(0.19, 0.17, 0.14) * (0.8 + 0.3 * m3), smoothstep(0.62, 0.8, vnoise(P * 0.12)) * 0.5);
        vec3 band = mix(vec3(0.27, 0.13, 0.07), vec3(0.37, 0.2, 0.11), vnoise(vec2(P.x * 0.03 + P.y * 0.03, vWPos.y * 0.7)));
        base = mix(c, band, smoothstep(0.25, 0.45, slope));
        vec3 hard = mix(vec3(0.34, 0.26, 0.17), vec3(0.39, 0.3, 0.2), m1) * (0.9 + 0.08 * m2 + 0.05 * m3) * (1.0 - 0.2 * ruts);
        trk = mix(hard, vec3(0.42, 0.3, 0.16) * (0.92 + 0.1 * m3), clamp(zn / 2.0, 0.0, 1.0));
        vg = mix(base, vec3(0.23, 0.2, 0.17) * (0.85 + 0.3 * m3), 0.7);
      } else if (uBiome < 3.5) {
        // the bog: lush grass with soggy dark patches; the course dark glistening mud, water lying in the ruts, firmer
        // lighter dirt over the rises
        vec3 g = mix(vec3(0.12, 0.2, 0.05), vec3(0.17, 0.25, 0.07), m1) * (0.9 + 0.1 * m2 + 0.06 * m3);
        base = mix(g, vec3(0.07, 0.09, 0.045), smoothstep(0.55, 0.8, vnoise(P * 0.08)) * 0.6);
        float wet = smoothstep(0.5, 0.72, vnoise(P * 0.22)) * clamp(ruts * 1.4, 0.0, 1.0);
        vec3 mud = mix(vec3(0.085, 0.06, 0.04), vec3(0.13, 0.095, 0.06), m2) * (0.9 + 0.1 * m3);
        mud = mix(mud, vec3(0.035, 0.04, 0.035), wet);
        float dry = clamp(zn / 3.0, 0.0, 1.0);
        trk = mix(mud, vec3(0.22, 0.15, 0.09) * (0.85 + 0.15 * m2) * (1.0 - 0.2 * ruts), dry);
        rT = mix(mix(0.5, 0.12, wet), 0.93, dry);
        vg = mix(base, mud, 0.6);
      } else {
        // the mountain: alpine grass with the grey rock out on the slopes (and snow up top); the course grey gravel
        vec3 grav = mix(vec3(0.26, 0.25, 0.23), vec3(0.34, 0.33, 0.3), m1) * (0.85 + 0.13 * m2 + 0.08 * m3) * (1.0 - 0.22 * ruts);
        trk = grav;
        vg = mix(col, vec3(0.31, 0.3, 0.28) * (0.8 + 0.3 * m3), 0.7);
      }
      col = mix(mix(base, vg, verge), trk, onT);
      rough = mix(1.0, rT, onT);
    } else if (uMap > 7.5) {
      // ---- Sand Dunes: warm golden sand - redder and paler patches, the slip faces (facing downwind) fresh, smooth and
      // a touch lighter, wind ripples across everything else (sharp crests, fading out with distance), old tyre tracks
      // wandering over it all; the packed hardpan at the start greyer and firmer, rutted where everyone's parked
      vec2 U = vec2(0.96, 0.28);
      float s1 = vnoise(P * 0.06), s2 = fbm3(P * 0.004 + 3.0), s3 = vnoise(P * 1.7), s4 = vnoise(P * 9.0);
      vec3 c = mix(vec3(0.42, 0.24, 0.085), vec3(0.5, 0.3, 0.115), s1) * (0.94 + 0.05 * s3 + 0.03 * s4);
      c = mix(c, vec3(0.46, 0.21, 0.065), smoothstep(0.55, 0.85, s2) * 0.4);
      c = mix(c, vec3(0.5, 0.34, 0.16), smoothstep(0.3, 0.05, s2) * 0.3);
      float lee = dot(vWN.xz, U);
      float slip = smoothstep(0.18, 0.4, lee);
      c *= 1.0 + 0.05 * slip;
      // ripples: ~30 cm apart across the wind, a sharp crest and its shadow; none on the slip faces or far off
      float rq = dot(P, U) / 0.3 + vnoise(P * 0.45) * 3.0 + vnoise(P * 2.1) * 0.6;
      float fwR = fwidth(rq), rf = fract(rq);
      float rip = rf < 0.78 ? rf / 0.78 : (1.0 - rf) / 0.22;
      float rfade = (1.0 - smoothstep(6.0, 40.0, dist)) * (1.0 - smoothstep(0.2, 0.45, fwR)) * (1.0 - slip) * (0.55 + 0.45 * vnoise(P * 0.08));
      c *= 1.0 + 0.1 * (rip - 0.5) * rfade;
      // old tyre tracks
      float px = max(length(fwidth(P)), 1e-4), trk = 0.0;
      for (int k = 0; k < 3; k++) {
        float fk = float(k);
        float v = vnoise(P * (0.008 + 0.004 * fk) + vec2(fk * 5.1, fk * 2.3)) - 0.5;
        float gv = max(length(vec2(dFdx(v), dFdy(v))) / px, 1e-4);
        float dd = abs(v) / gv;
        trk += exp(-pow((dd - 0.8) / 0.22, 2.0)) * (0.5 + 0.5 * vnoise(P * 0.7 + fk)) * step(0.45, vnoise(P * 0.006 + fk * 9.0));
      }
      c *= 1.0 - 0.16 * clamp(trk, 0.0, 1.0) * (1.0 - smoothstep(60.0, 300.0, dist));
      // the hardpan
      float cd = length(P) - ${W.DUNES.CAMP_R.toFixed(1)} - (vnoise(P * 0.2) - 0.5) * 3.0;
      float hard = 1.0 - smoothstep(-1.0, 4.0, cd);
      vec3 hp = mix(vec3(0.3, 0.19, 0.09), vec3(0.36, 0.24, 0.12), s3) * (0.92 + 0.08 * s4);
      hp *= 1.0 - 0.22 * clamp(trk * 1.6, 0.0, 1.0);
      col = mix(c, hp, hard);
      rough = 0.96;
    } else if (uMap > 5.5) {
      // ---- the tracks: td = metres from the centre line (outside the baked area: far)
      vec2 tuv = (P - uTrkBox.xy) * uTrkBox.zw;
      float td = tuv.x > 0.0 && tuv.x < 1.0 && tuv.y > 0.0 && tuv.y < 1.0 ? texture2D(uTrk, tuv).r * 25.5 : 25.5;
      float n1 = vnoise(P * 0.35), n2 = vnoise(P * 2.2), n3 = vnoise(P * 9.0);
      if (uMap > 6.5) {
        // windy mower course: the oval's mown field (light and dark stripes), its dirt worn darker down the middle where
        // everyone runs, lighter and looser towards the bales, ragged grassy edges
        float sf = fract(P.x / 10.0 + 0.25), stripe = smoothstep(0.47, 0.53, sf) * (1.0 - smoothstep(0.97, 1.0, sf)) + (1.0 - smoothstep(0.0, 0.03, sf));
        vec3 g = mix(vec3(0.15, 0.26, 0.065), vec3(0.19, 0.31, 0.085), n1) * (0.9 + 0.1 * n2 + 0.08 * n3) * mix(0.92, 1.06, stripe);
        vec3 dc = mix(vec3(0.26, 0.155, 0.08), vec3(0.34, 0.21, 0.11), n1) * (0.85 + 0.12 * n2 + 0.06 * n3);
        dc *= 1.0 - 0.28 * exp(-pow(td / 2.4, 2.0)) * (0.7 + 0.3 * vnoise(P * 0.5));
        dc = mix(dc, vec3(0.4, 0.27, 0.15) * (0.9 + 0.1 * n3), 0.35 * smoothstep(uTrkW - 2.5, uTrkW - 0.5, td));
        float edge = uTrkW + (vnoise(P * 1.3) - 0.5) * 0.9 + (n3 - 0.5) * 0.3;
        col = mix(g, dc, 1.0 - smoothstep(edge - 0.25, edge + 0.25, td));
        rough = 0.97;
      } else {
        // rally gravel: pale crushed stone, two packed darker wheel tracks where the cars run and loose stones thrown up in
        // ridges along the middle and the edges; a worn verge of dirt and flattened grass, then the land as it is
        vec3 gv = mix(vec3(0.21, 0.18, 0.14), vec3(0.28, 0.245, 0.195), n1) * (0.84 + 0.13 * n2 + 0.09 * n3);
        float wt = exp(-pow((td - 0.9) / 0.42, 2.0)) * (0.55 + 0.45 * vnoise(P * 0.6));
        gv *= 1.0 - 0.3 * wt;
        float loose = smoothstep(uTrkW - 1.4, uTrkW - 0.2, td) + 0.5 * (1.0 - smoothstep(0.0, 0.4, td));
        gv = mix(gv, vec3(0.3, 0.275, 0.235) * (0.82 + 0.3 * n3), clamp(loose, 0.0, 1.0) * 0.55);
        float edge = uTrkW + (vnoise(P * 0.9) - 0.5) * 0.7 + (n3 - 0.5) * 0.25;
        float onRoad = 1.0 - smoothstep(edge - 0.3, edge + 0.3, td);
        vec3 verge = mix(col, vec3(0.29, 0.25, 0.18) * (0.8 + 0.3 * n2), (1.0 - smoothstep(uTrkW + 0.2, uTrkW + 2.4, td)) * 0.6);
        col = mix(verge, gv, onRoad);
        rough = mix(1.0, 0.94, onRoad);
      }
    } else if (uMap > 4.5) {
      // ---- mower track: a mown field (the mower's passes leave light and dark stripes), a dirt oval worn darker along
      // the racing line just inside its centre, looser lighter dirt up the outside, ragged grassy edges, and a chalk
      // start / finish line across the front straight
      float aaz = max(fwidth(P.y), 0.003);
      float zc = clamp(P.y, -${W.MOWT.SL.toFixed(1)}, ${W.MOWT.SL.toFixed(1)});
      float td = length(vec2(P.x, P.y - zc)) - ${W.MOWT.R.toFixed(1)};
      float n1 = vnoise(P * 0.35), n2 = vnoise(P * 2.2), n3 = vnoise(P * 9.0);
      float sf = fract(P.x / 10.0 + 0.25), stripe = smoothstep(0.47, 0.53, sf) * (1.0 - smoothstep(0.97, 1.0, sf)) + (1.0 - smoothstep(0.0, 0.03, sf));
      vec3 g = mix(vec3(0.15, 0.26, 0.065), vec3(0.19, 0.31, 0.085), n1) * (0.9 + 0.1 * n2 + 0.08 * n3) * mix(0.92, 1.06, stripe);
      vec3 d = mix(vec3(0.26, 0.155, 0.08), vec3(0.34, 0.21, 0.11), n1) * (0.85 + 0.12 * n2 + 0.06 * n3);
      d *= 1.0 - 0.3 * exp(-pow((td + 1.8) / 2.2, 2.0));
      d = mix(d, vec3(0.4, 0.27, 0.15) * (0.9 + 0.1 * n3), 0.35 * smoothstep(2.0, 5.0, td));
      float edge = ${(W.MOWT.W / 2).toFixed(1)} + (vnoise(P * 1.3) - 0.5) * 0.9 + (n3 - 0.5) * 0.3;
      float onTrack = 1.0 - smoothstep(edge - 0.25, edge + 0.25, abs(td));
      vec3 c = mix(g, d, onTrack);
      float line = (1.0 - smoothstep(0.18 - aaz, 0.18 + aaz, abs(P.y))) * step(0.0, P.x) * onTrack;
      c = mix(c, vec3(0.88, 0.87, 0.82) * (0.8 + 0.2 * n3), line * step(0.25, n2 + 0.2));
      col = c;
      rough = 0.97;
    } else if (uMap > 3.5) {
      // ---- monster truck arena: packed, watered clay (the jumps are meshed from the same ground and painted by this
      // too), wetter patches, tyre tracks wandering all over it and donut rings in the middle; concrete outside the wall
      float px = max(length(fwidth(P)), 1e-4);
      vec2 aq = abs(P) - vec2(${(W.ARENA.HW - W.ARENA.CR).toFixed(2)}, ${(W.ARENA.HL - W.ARENA.CR).toFixed(2)});
      float asd = length(max(aq, 0.0)) + min(max(aq.x, aq.y), 0.0) - ${W.ARENA.CR.toFixed(2)};          // < 0 on the floor
      if (uRamps > 0.5) asd = -1.0;                              // (All Ramps: the clay goes on for ever)
      float n1 = vnoise(P * 0.18), n2 = vnoise(P * 1.3), n3 = vnoise(P * 7.0);
      vec3 c = mix(vec3(0.17, 0.095, 0.052), vec3(0.26, 0.155, 0.088), n1) * (0.82 + 0.16 * n2 + 0.08 * n3);
      c *= 1.0 - 0.22 * smoothstep(0.45, 0.8, fbm3(P * 0.035 + 3.0));
      float trk = 0.0;
      for (int k = 0; k < 3; k++) {
        float fk = float(k);
        float v = vnoise(P * (0.02 + 0.007 * fk) + vec2(fk * 3.1, fk * 7.7)) - 0.5;
        float gv = max(length(vec2(dFdx(v), dFdy(v))) / px, 1e-4);
        float dd = abs(v) / gv;                                  // metres from the track's centre line
        trk += (exp(-pow((dd - 1.35) / 0.42, 2.0)) * (0.55 + 0.45 * vnoise(P * 0.9 + fk))) * (0.5 + 0.5 * step(0.35, vnoise(P * 0.01 + fk * 5.0)));
      }
      for (int k = 0; k < 4; k++) {
        float fk = float(k);
        vec2 cc = vec2(-6.0 + 5.0 * sin(fk * 2.1), -8.0 + 22.0 * fract(fk * 0.37) - 3.0 * fk + 10.0);
        float rr = length(P - cc), r0 = 3.4 + 1.3 * fract(fk * 0.61);
        trk += exp(-pow((rr - r0 + 1.35) / 0.4, 2.0)) + exp(-pow((rr - r0 - 1.35) / 0.45, 2.0));
      }
      c *= 1.0 - 0.38 * clamp(trk, 0.0, 1.0);
      // jump faces: packed hard and darker, lighter loose dirt on the tops
      float asl = 1.0 - vWN.y;
      c *= 1.0 - 0.3 * smoothstep(0.06, 0.4, asl);
      vec3 conc = vec3(0.4, 0.39, 0.37) * (0.9 + 0.1 * n2 + 0.05 * n3);
      col = mix(c, conc, smoothstep(-0.05, 0.05, asd));
      rough = mix(0.96, 0.9, smoothstep(-0.05, 0.05, asd));
    } else if (uMap > 2.5) {
      // ---- All Road: pavement to the horizon. 4-lane avenues every 240 m; every block between them is its own lot:
      // a parking lot, a skid pad, a concrete apron, a rubbered-in drift pad or open asphalt
      float px = max(length(fwidth(P)), 1e-4);                // metres per pixel (derivatives kept out of the branches below)
      vec2 ic = floor(P / 240.0 + 0.5), lp = P - ic * 240.0;  // from the nearest crossing
      vec2 bk = floor(P / 240.0), bp = P - bk * 240.0;        // block index / position in the block (0..240)
      vec2 ab = abs(lp), q = bp - 120.0;
      float an = vnoise(P * 1.7) * 0.5 + vnoise(P * 11.0) * 0.5;
      float age = fbm3(P * 0.0045 + 3.0);                     // big patches of older, greyer paving
      vec3 c = mix(vec3(0.058, 0.058, 0.06), vec3(0.112, 0.108, 0.1), smoothstep(0.3, 0.85, age));
      c *= 0.84 + 0.32 * an;
      // sealed cracks ("tar snakes") wandering through the old stuff, ~6 cm wide (measured in pixels via the derivative)
      float sv = vnoise(P * 0.05 + 9.0 + vec2(vnoise(P * 0.4), vnoise(P * 0.4 + 5.0)) * 0.5) - 0.5;
      float snake = clamp(0.03 / px - abs(sv) / max(fwidth(sv), 1e-6) + 0.5, 0.0, 1.0) * min(1.0, 0.06 / px);
      c = mix(c, vec3(0.025, 0.025, 0.027), snake * smoothstep(0.35, 0.7, age) * 0.85);
      float wear = 0.62 + 0.38 * vnoise(P * 2.3);
      vec3 white = vec3(0.86, 0.86, 0.84) * wear, yellow = vec3(0.80, 0.56, 0.06) * wear;
      float r2 = 0.86, paint = 0.0, ypaint = 0.0;
      float kind = floor(hash12(bk * 1.37 + 17.0) * 5.0);
      if (kind < 0.5) {
        // parking lot: double-loaded rows of 2.75 m stalls, 19 m a row pair with its aisle
        float zz = mod(bp.y - 26.0, 19.0), row = step(26.0, bp.y) * step(bp.y, 208.0) * step(zz, 11.0);
        float inX = step(26.0, bp.x) * step(bp.x, 214.0);
        float xs = mod(bp.x - 26.0, 2.75), xd = min(xs, 2.75 - xs);
        paint = (tline(xd, 0.055, px) + tline(zz - 5.5, 0.055, px)) * row * inX;
        float oil = 1.0 - smoothstep(0.15, 0.85, length(vec2(xs - 1.375, (mod(zz, 5.5) - 2.75) * 0.7)));
        c *= 1.0 - 0.4 * oil * row * inX * step(0.45, hash12(floor(vec2((bp.x - 26.0) / 2.75, (bp.y - 26.0) / 5.5)) + bk * 9.0));
      } else if (kind < 1.5) {
        // skid pad: smooth fresh paving, a polished ring of rubber between the 30 m and 45 m circles
        float r = length(q);
        c = mix(c, vec3(0.058, 0.058, 0.062) * (0.85 + 0.3 * an), 1.0 - smoothstep(60.0, 64.0, r));
        float rub = exp(-pow((r - 37.5) / 3.4, 2.0)) * (0.6 + 0.4 * vnoise(P * 0.7));
        c *= 1.0 - 0.6 * rub;
        paint = tline(r - 30.0, 0.08, px) + tline(r - 45.0, 0.08, px) + (tline(q.x, 0.06, px) * step(abs(q.y), 2.0) + tline(q.y, 0.06, px) * step(abs(q.x), 2.0));
        r2 = 0.8 - 0.12 * rub;
      } else if (kind < 2.5) {
        // concrete apron: 7.5 m slabs, sawn joints, a yellow guide line and turn circle
        float apron = step(abs(q.x), 104.0) * step(abs(q.y), 104.0);
        vec3 conc = vec3(0.3, 0.29, 0.272) * (0.88 + 0.16 * vnoise(P * 2.1) + 0.06 * vnoise(P * 0.2));
        conc *= 0.93 + 0.14 * hash12(floor(bp / 7.5) + bk * 31.0);
        vec2 sj = mod(bp, 7.5), jd = min(sj, 7.5 - sj);
        conc *= 1.0 - 0.35 * max(tline(jd.x, 0.02, px), tline(jd.y, 0.02, px));
        conc *= 1.0 - 0.45 * exp(-pow((abs(q.x) - 1.6) / 0.5, 2.0)) * step(abs(q.y), 100.0) * (0.5 + 0.5 * vnoise(P * 0.4));   // tyre wear either side of the line
        c = mix(c, conc, apron);
        ypaint = (tline(q.x, 0.08, px) * step(abs(q.y), 90.0) + tline(length(q) - 22.0, 0.08, px)) * apron;
        r2 = mix(r2, 0.92, apron);
      } else if (kind < 3.5) {
        // drift pad: rubbered in, and covered in donuts (two tyre tracks each)
        c *= 0.92 - 0.3 * vnoise(P * 0.05);
        float don = 0.0;
        for (int k = 0; k < 2; k++) {
          float cs = k == 0 ? 24.0 : 31.0;
          vec2 bq = bp + float(k) * 11.0, cell = floor(bq / cs) + bk * 5.0;
          vec2 cc = (floor(bq / cs) + 0.3 + 0.4 * vec2(hash12(cell), hash12(cell + 5.3))) * cs;
          float dd = length(bq - cc), rad = 2.6 + 2.2 * hash12(cell * 1.7 + 0.4);
          don += (exp(-pow((dd - rad) / 0.3, 2.0)) + exp(-pow((dd - rad - 1.6) / 0.34, 2.0))) * step(0.55, hash12(cell + 0.7));
        }
        don *= step(abs(q.x), 100.0) * step(abs(q.y), 100.0);
        c = mix(c, vec3(0.018, 0.018, 0.02), clamp(don, 0.0, 1.0) * 0.8);
        r2 = 0.86 - 0.12 * clamp(don, 0.0, 1.0);
      }
      // avenues: fresh dark paving with lane wear, a joint where it meets the lot, double yellow, dashed lanes, edge lines,
      // stop bars on the approaches and zebra crossings
      float onNS = step(ab.x, 8.4), onEW = step(ab.y, 8.4), onAv = max(onNS, onEW);
      float trk = onNS * (1.0 - onEW) * (exp(-pow((abs(ab.x - 1.8) - 0.8) / 0.32, 2.0)) + exp(-pow((abs(ab.x - 5.4) - 0.8) / 0.32, 2.0)))
                + onEW * (1.0 - onNS) * (exp(-pow((abs(ab.y - 1.8) - 0.8) / 0.32, 2.0)) + exp(-pow((abs(ab.y - 5.4) - 0.8) / 0.32, 2.0)));
      c = mix(c, vec3(0.062, 0.062, 0.065) * (0.82 + 0.34 * an) * (1.0 - 0.13 * trk), onAv);
      r2 = mix(r2, 0.86, onAv);
      c *= 1.0 - 0.35 * (tline(ab.x - 8.4, 0.03, px) * step(8.4, ab.y) + tline(ab.y - 8.4, 0.03, px) * step(8.4, ab.x));
      paint *= 1.0 - onAv; ypaint *= 1.0 - onAv;
      float ns = step(13.5, ab.y), ew = step(13.5, ab.x);      // clear of the crossing
      ypaint += tline(ab.x - 0.13, 0.055, px) * ns + tline(ab.y - 0.13, 0.055, px) * ew;
      paint += (tline(ab.x - 3.6, 0.06, px) * step(fract(P.y / 12.2), 0.25) + tline(ab.x - 7.2, 0.08, px)) * ns
             + (tline(ab.y - 3.6, 0.06, px) * step(fract(P.x / 12.2), 0.25) + tline(ab.y - 7.2, 0.08, px)) * ew;
      paint += tline(ab.y - 14.2, 0.25, px) * step(ab.x, 7.2) * step(0.0, lp.x * lp.y) + tline(ab.x - 14.2, 0.25, px) * step(ab.y, 7.2) * step(lp.x * lp.y, 0.0);
      paint += step(9.4, ab.y) * step(ab.y, 13.0) * step(ab.x, 7.2) * tline(fract(lp.x / 1.2 + 0.25) - 0.5, 0.25, px / 1.2)
             + step(9.4, ab.x) * step(ab.x, 13.0) * step(ab.y, 7.2) * tline(fract(lp.y / 1.2 + 0.25) - 0.5, 0.25, px / 1.2);
      if (uPrep > 0.5) {
        // prepped: the whole lot sprayed with traction compound and laid with rubber - near black, blacker in long
        // streaks where launches have gone down it (and in the avenues' wheel tracks), with a tacky sheen
        float st = vnoise(vec2(P.x * 0.9, P.y * 0.018)) * 0.5 + vnoise(vec2(P.x * 0.018, P.y * 0.9)) * 0.5;
        float rb = clamp(0.2 + 0.55 * smoothstep(0.45, 0.8, st) + 0.7 * trk * onAv, 0.0, 0.95);
        c = mix(c * 0.8, vec3(0.014, 0.014, 0.016), rb);
        r2 -= 0.12 * rb;
      }
      c = mix(c, yellow, clamp(ypaint, 0.0, 1.0));
      c = mix(c, white, clamp(paint, 0.0, 1.0));
      col = c;
      rough = mix(r2, 0.7, clamp(paint + ypaint, 0.0, 1.0));
      // street-light pools at night (emissive, so they show whatever the moon's doing)
      terrGlow = c * (lampLight(lp.x, P.y) + lampLight(lp.y, P.x)) * vec3(1.0, 0.9, 0.78) * 2.6 * uLamp;
    } else if (uMap > 1.5) {
      // ---- prepped drag strip: concrete launch pad, rubbered-in grooves, lane lines, start / 1/8 / checkered finish
      float ax = abs(vWPos.x), zz = vWPos.z;
      float aaX = max(fwidth(vWPos.x), 0.003), aaZ = max(fwidth(zz), 0.003);
      if (ax < 8.8 && uDirt > 0.5) {
        // ---- dirt drag strip: raked, watered and packed clay, darker grooves where the tyres run, chalk lines
        float n1 = vnoise(P * 0.9), n2 = vnoise(P * 6.0), n3 = vnoise(P * 23.0);
        float rake = 0.5 + 0.5 * sin(vWPos.x * 26.0 + vnoise(P * 0.35) * 5.0);          // drag-harrow lines along the lanes
        vec3 c = mix(vec3(0.24, 0.145, 0.08), vec3(0.33, 0.21, 0.12), n1) * (0.86 + 0.12 * n2 + 0.06 * n3) * (0.94 + 0.08 * rake);
        float lx = abs(ax - 3.1);
        float fade = mix(0.45, 1.0, smoothstep(-420.0, -30.0, zz));
        float track = exp(-pow((lx - 0.8) / 0.42, 2.0)) * step(ax, 6.1) * fade;
        c = mix(c, vec3(0.13, 0.08, 0.045), clamp(track * (0.5 + 0.35 * vnoise(vec2(zz * 0.3, vWPos.x * 2.0))), 0.0, 0.85));   // packed, damp
        c = mix(c, vec3(0.16, 0.1, 0.055), 0.55 * step(-12.0, zz) * step(zz, 14.0) * step(ax, 6.1) * vnoise(P * 0.9 + 2.0));  // dug-out launch area
        float chalk = 0.75 + 0.25 * vnoise(P * 14.0);
        float lines = (1.0 - smoothstep(0.08 - aaX, 0.08 + aaX, ax))
          + (1.0 - smoothstep(0.09 - aaX, 0.09 + aaX, abs(ax - 6.2)))
          + ((1.0 - smoothstep(0.12 - aaZ, 0.12 + aaZ, abs(zz))) + (1.0 - smoothstep(0.12 - aaZ, 0.12 + aaZ, abs(zz + 201.168)))) * step(ax, 6.2);
        c = mix(c, vec3(0.86, 0.85, 0.8) * chalk, clamp(lines, 0.0, 1.0) * step(0.35, vnoise(P * 3.0) + 0.3));
        float band = step(abs(zz + 402.336 + 0.6), 0.6) * step(ax, 6.2);
        float par = mod(floor(vWPos.x / 0.6) + floor((zz + 402.336) / 0.6), 2.0);
        c = mix(c, mix(vec3(0.08, 0.06, 0.04), vec3(0.86, 0.85, 0.8) * chalk, par), band);
        c = mix(c, mix(vec3(0.16, 0.24, 0.08), vec3(0.24, 0.3, 0.11), n2), smoothstep(8.2, 8.7, ax));   // grass edge by the wall
        col = c;
        rough = 0.97;
      } else if (ax < 8.8) {
        float an = vnoise(P * 1.7) * 0.5 + vnoise(P * 9.0) * 0.5;
        vec3 c = vec3(0.072, 0.072, 0.075) * (0.85 + 0.3 * an);
        float pad = step(-110.0, zz) * step(zz, 40.0);
        vec3 conc = vec3(0.47, 0.46, 0.44) * (0.9 + 0.2 * vnoise(P * 2.3));
        float jz = 1.0 - smoothstep(0.012, 0.03, abs(fract(zz / 4.8 + 0.5) - 0.5) * 4.8);
        float jx = 1.0 - smoothstep(0.012, 0.03, abs(ax - 6.2));
        conc *= 1.0 - 0.3 * max(jz, jx);
        c = mix(c, conc, pad);
        float lx = abs(ax - 3.1);
        float track = exp(-pow((lx - 0.8) / 0.34, 2.0)) * step(ax, 6.1);
        float fade = mix(0.35, 1.0, smoothstep(-420.0, -30.0, zz));
        float box = step(0.4, zz) * step(zz, 32.0);
        float rub = clamp(track * (0.55 + 0.45 * vnoise(vec2(zz * 0.25, vWPos.x * 2.5))) * fade * 1.15 + box * 0.45 * step(ax, 6.1) * vnoise(P * 0.8 + 3.0), 0.0, 0.95);
        c = mix(c, vec3(0.02, 0.02, 0.022), rub);
        c = mix(c, vec3(0.03, 0.035, 0.04), 0.35 * step(22.0, zz) * step(zz, 31.0) * step(ax, 6.1));   // water box
        float lines = (1.0 - smoothstep(0.07 - aaX, 0.07 + aaX, ax)) * (1.0 - pad * 0.0)
          + (1.0 - smoothstep(0.08 - aaX, 0.08 + aaX, abs(ax - 6.2)))
          + ((1.0 - smoothstep(0.1 - aaZ, 0.1 + aaZ, abs(zz))) + (1.0 - smoothstep(0.1 - aaZ, 0.1 + aaZ, abs(zz + 201.168)))) * step(ax, 6.2);
        c = mix(c, vec3(0.88), clamp(lines, 0.0, 1.0));
        float band = step(abs(zz + 402.336 + 0.6), 0.6) * step(ax, 6.2);
        float par = mod(floor(vWPos.x / 0.6) + floor((zz + 402.336) / 0.6), 2.0);
        c = mix(c, mix(vec3(0.02), vec3(0.92), par), band);
        c = mix(c, vec3(0.4, 0.39, 0.37), smoothstep(8.25, 8.35, ax));
        col = c;
        rough = mix(0.8, 0.92, pad) - 0.12 * rub;
      }
    } else if (d < 8.0) {
      float grav = 1.0 - smoothstep(6.3, 6.9, d);
      vec3 gravelC = mix(vec3(0.295, 0.28, 0.255), vec3(0.375, 0.355, 0.33), vnoise(P * 3.0));
      col = mix(col, gravelC, grav);
      float asph = 1.0 - smoothstep(4.7 - aa, 4.7 + aa, d);
      float an = vnoise(P * 1.7) * 0.5 + vnoise(P * 11.0) * 0.5;
      vec3 asphC = vec3(0.078, 0.078, 0.082) * (0.82 + 0.34 * an);
      float trk = exp(-pow((abs(sdr) - 0.95) / 0.38, 2.0)) + exp(-pow((abs(sdr) - 2.65) / 0.38, 2.0));
      asphC *= 1.0 - 0.14 * trk * smoothstep(5.0, 7.0, dOther);
      asphC = mix(asphC, vec3(0.05, 0.05, 0.053), step(0.8, vnoise(vec2(along * 0.045, sdr * 0.35))) * 0.55);
      float prepRub = 0.0;
      if (uPrep > 0.5) {
        // prepped: traction compound sprayed lane to lane and laid with rubber - two black grooves down each lane where
        // the tyres run, darker all over, a tacky sheen
        float g2 = exp(-pow((abs(sdr) - 0.9) / 0.36, 2.0)) + exp(-pow((abs(sdr) - 2.6) / 0.36, 2.0));
        prepRub = clamp(0.12 + g2 * (0.75 + 0.3 * vnoise(vec2(along * 0.25, sdr * 2.5))) * (0.35 + 0.65 * smoothstep(4.5, 6.5, dOther)), 0.0, 0.95);
        asphC = mix(asphC * 0.8, vec3(0.014, 0.014, 0.016), prepRub);
      }
      col = mix(col, asphC, asph);
      rough = mix(rough, 0.86 - 0.12 * prepRub, asph);
      float inter = smoothstep(5.2, 7.2, dOther);
      float fwS = max(fwidth(sdr), 0.003);
      float edge = 1.0 - smoothstep(0.075 - fwS, 0.075 + fwS, abs(d - 3.55));
      float segH = hash12(vec2(floor(along / 190.0), isNS ? 3.0 : 5.0));
      float y1 = 1.0 - smoothstep(0.055 - fwS, 0.055 + fwS, abs(abs(sdr) - 0.11));
      float y2 = (1.0 - smoothstep(0.06 - fwS, 0.06 + fwS, abs(sdr))) * step(fract(along / 12.2), 0.25);
      float yellow = segH > 0.55 ? y2 : y1;
      float wear = 0.7 + 0.3 * vnoise(P * 2.3);
      col = mix(col, vec3(0.86, 0.86, 0.84) * wear, edge * inter * asph);
      col = mix(col, vec3(0.80, 0.56, 0.06) * wear, yellow * inter * asph);
      // stop bars before intersections
      float stopBar = (1.0 - smoothstep(0.25 - aa, 0.25 + aa, abs(dOther - 7.6))) * step(0.0, -sdr * sign(sdr + 1e-5)) ;
      col = mix(col, vec3(0.86) * wear, stopBar * asph * step(abs(sdr), 3.5) * 0.0);
    }
    // drifting cloud shadows: broad soft patches sweeping downwind, cooling what they cross
    float csh = smoothstep(0.47, 0.68, fbm3(P * 0.00115 + vec2(uTime * 0.011, uTime * 0.0042) + 5.0)) * smoothstep(12.0, 60.0, dist);
    col *= mix(vec3(1.0), vec3(0.80, 0.85, 0.94), csh);
    diffuseColor.rgb = col;
    terrRough = rough;
  }`)
          .replace('#include <roughnessmap_fragment>', 'float roughnessFactor = terrRough;')
          .replace('#include <emissivemap_fragment>', '#include <emissivemap_fragment>\n  totalEmissiveRadiance += terrGlow;')
          .replace('#include <normal_fragment_maps>', `#include <normal_fragment_maps>
  {
    // procedural bump (Mikkelsen): the screen-space gradient of the height field perturbs the view-space normal.
    // (computed unconditionally: derivatives inside a non-uniform branch are undefined and sparkle)
    vec3 bdpdx = dFdx(vViewPosition), bdpdy = dFdy(vViewPosition);
    vec3 br1 = cross(bdpdy, normal), br2 = cross(normal, bdpdx);
    float bdet = dot(bdpdx, br1);
    vec3 bgrad = sign(bdet) * (dFdx(terrBump) * br1 + dFdy(terrBump) * br2);
    vec3 pn = abs(bdet) * normal - bgrad * 2.0;
    normal = dot(pn, pn) > 1e-12 ? normalize(pn) : normal;
  }`);
    };

    // shared index buffers per LOD
    const lodIndex = [];
    function indexFor(lod) {
      if (lodIndex[lod]) return lodIndex[lod];
      const n = CH / (C.GRID << lod), N = n + 1;
      const idx = [];
      for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
        const a = j * N + i, b = a + 1, c = a + N, d = c + 1;
        idx.push(a, c, b, b, c, d);
      }
      // skirts: 4 edges, each edge vertex has a skirt twin
      const base = N * N;
      const edges = [];
      for (let i = 0; i < N; i++) edges.push([i, 0]);          // z0 edge
      for (let i = 0; i < N; i++) edges.push([i, n]);          // z1 edge
      for (let j = 0; j < N; j++) edges.push([0, j]);          // x0 edge
      for (let j = 0; j < N; j++) edges.push([n, j]);          // x1 edge
      for (let e = 0; e < 4; e++) for (let k = 0; k < n; k++) {
        const e0 = e * N + k, e1 = e0 + 1;
        const [i0, j0] = edges[e0], [i1, j1] = edges[e1];
        const a = j0 * N + i0, b = j1 * N + i1, sa = base + e0, sb = base + e1;
        idx.push(a, sa, b, b, sa, sb, a, b, sa, b, sb, sa);
      }
      lodIndex[lod] = { idx: new THREE.Uint32BufferAttribute(idx, 1), edges, N, n };
      return lodIndex[lod];
    }

    function* buildTerrain(cx, cz, lod, out) {
      const step = C.GRID << lod, n = CH / step, N = n + 1, x0 = cx * CH, z0 = cz * CH;
      const B = N + 2, HB = new Float32Array(B * B);
      for (let j = -1; j <= N; j++) {
        for (let i = -1; i <= N; i++) HB[(j + 1) * B + (i + 1)] = W.terrainHeight(x0 + i * step, z0 + j * step);
        yield;
      }
      const L = indexFor(lod);
      const vcount = N * N + L.edges.length;
      const pos = new Float32Array(vcount * 3), nor = new Float32Array(vcount * 3), dat = new Float32Array(vcount * 2);
      let minY = 1e9, maxY = -1e9;
      for (let j = 0; j < N; j++) {
        for (let i = 0; i < N; i++) {
          const v = j * N + i, hh = HB[(j + 1) * B + (i + 1)];
          pos[v * 3] = i * step; pos[v * 3 + 1] = hh; pos[v * 3 + 2] = j * step;
          const nx = HB[(j + 1) * B + i] - HB[(j + 1) * B + i + 2], nz = HB[j * B + i + 1] - HB[(j + 2) * B + i + 1], ny = 2 * step;
          const il = 1 / Math.sqrt(nx * nx + ny * ny + nz * nz);
          nor[v * 3] = nx * il; nor[v * 3 + 1] = ny * il; nor[v * 3 + 2] = nz * il;
          dat[v * 2] = W.forestDensity(x0 + i * step, z0 + j * step) * q.treeDensity;
          if (hh < minY) minY = hh; if (hh > maxY) maxY = hh;
        }
        if ((j & 7) === 7) yield;
      }
      const skirt = 1.5 + step * 0.6;
      L.edges.forEach(([i, j], e) => {
        const v = N * N + e, s = j * N + i;
        pos[v * 3] = pos[s * 3]; pos[v * 3 + 1] = pos[s * 3 + 1] - skirt; pos[v * 3 + 2] = pos[s * 3 + 2];
        nor[v * 3] = nor[s * 3]; nor[v * 3 + 1] = nor[s * 3 + 1]; nor[v * 3 + 2] = nor[s * 3 + 2];
        dat[v * 2] = dat[s * 2];
      });
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
      g.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
      g.setAttribute('aData', new THREE.BufferAttribute(dat, 2));
      g.setIndex(L.idx);
      g.boundingBox = new THREE.Box3(new THREE.Vector3(0, minY - skirt, 0), new THREE.Vector3(CH, maxY, CH));
      g.boundingSphere = new THREE.Sphere(new THREE.Vector3(CH / 2, (minY + maxY) / 2, CH / 2), Math.sqrt(2 * (CH / 2) ** 2 + ((maxY - minY) / 2 + skirt) ** 2));
      out.geo = g;
    }

    // ---------------------------------------------------------------- vegetation / prop geometry
    function jitterGeo(g, amt, seed) {
      const p = g.attributes.position; let s = seed || 1;
      const rnd = () => { s = (s * 16807) % 2147483647; return s / 2147483647 - 0.5; };
      const map = new Map();
      for (let i = 0; i < p.count; i++) {
        const k = p.getX(i).toFixed(3) + ',' + p.getY(i).toFixed(3) + ',' + p.getZ(i).toFixed(3);
        let d = map.get(k); if (!d) { d = [rnd() * amt, rnd() * amt, rnd() * amt]; map.set(k, d); }
        p.setXYZ(i, p.getX(i) + d[0], p.getY(i) + d[1], p.getZ(i) + d[2]);
      }
      return g;
    }
    function blob(r, det, cx, cy, cz, sy, amt, seed) {
      const g = new THREE.IcosahedronGeometry(r, det);
      jitterGeo(g, amt, seed);
      g.scale(1, sy, 1);
      g.translate(cx, cy, cz);
      // soft outward normals
      const p = g.attributes.position, nrm = new Float32Array(p.count * 3);
      for (let i = 0; i < p.count; i++) {
        let x = p.getX(i) - cx, y = (p.getY(i) - cy) * 0.8, z = p.getZ(i) - cz;
        const l = Math.hypot(x, y, z) || 1; nrm[i * 3] = x / l; nrm[i * 3 + 1] = y / l + 0.25; nrm[i * 3 + 2] = z / l;
      }
      g.setAttribute('normal', new THREE.BufferAttribute(nrm, 3));
      g.deleteAttribute('uv');
      return g;
    }
    function merge(list) {
      const parts = list.map((g) => { let x = g.index ? g.toNonIndexed() : g; if (!x.attributes.normal) x.computeVertexNormals(); return x; });
      let n = 0; for (const g of parts) n += g.attributes.position.count;
      const pos = new Float32Array(n * 3), nor = new Float32Array(n * 3); let o = 0;
      for (const g of parts) { pos.set(g.attributes.position.array, o * 3); nor.set(g.attributes.normal.array, o * 3); o += g.attributes.position.count; }
      const out = new THREE.BufferGeometry();
      out.setAttribute('position', new THREE.BufferAttribute(pos, 3)); out.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
      out.computeBoundingSphere();
      return out;
    }
    const cone = (r, h, y, seg, seed) => { const g = new THREE.ConeGeometry(r, h, seg || 9, 2); jitterGeo(g, r * 0.18, seed); g.translate(0, y, 0); return g; };
    const cyl = (r0, r1, h, seg) => { const g = new THREE.CylinderGeometry(r0, r1, h, seg || 6); g.translate(0, h / 2 - 0.3, 0); return g; };
    const GEO = {
      trunk: [cyl(0.12, 0.26, 3.2), cyl(0.18, 0.34, 3.6, 7), cyl(0.09, 0.15, 5.2)],
      leaves: [
        merge([cone(1.9, 3.4, 3.0, 9, 3), cone(1.55, 2.9, 4.5, 9, 5), cone(1.1, 2.4, 5.9, 8, 7), cone(0.62, 1.7, 7.1, 7, 9)]),
        merge([blob(1.9, 1, 0, 4.7, 0, 0.85, 0.5, 11), blob(1.5, 1, 1.25, 4.1, 0.5, 0.8, 0.45, 12), blob(1.5, 1, -1.1, 4.3, -0.6, 0.8, 0.45, 13), blob(1.3, 1, 0.2, 5.6, -0.3, 0.8, 0.4, 14)]),
        merge([blob(1.2, 1, 0, 5.4, 0, 1.3, 0.35, 21), blob(0.9, 1, 0.6, 4.6, 0.3, 1.2, 0.3, 22), blob(0.9, 1, -0.5, 4.9, -0.4, 1.2, 0.3, 23)]),
      ],
      bush: merge([blob(0.9, 1, 0, 0.45, 0, 0.75, 0.35, 31), blob(0.7, 1, 0.55, 0.35, 0.2, 0.7, 0.3, 32)]),
      // (a saguaro: the column, a domed top; its two arms out and up)
      cactusBody: merge([cyl(0.24, 0.27, 4.6, 10), (() => { const g = new THREE.SphereGeometry(0.24, 10, 6, 0, Math.PI * 2, 0, Math.PI / 2); g.translate(0, 4.3, 0); return g; })()]),
      cactusArms: merge([(() => { const g = new THREE.CylinderGeometry(0.15, 0.15, 0.55, 8); g.rotateZ(Math.PI / 2); g.translate(0.4, 1.9, 0); return g; })(),
        (() => { const g = new THREE.CylinderGeometry(0.15, 0.16, 1.5, 8); g.translate(0.62, 2.6, 0); return g; })(), (() => { const g = new THREE.SphereGeometry(0.15, 8, 5, 0, Math.PI * 2, 0, Math.PI / 2); g.translate(0.62, 3.35, 0); return g; })(),
        (() => { const g = new THREE.CylinderGeometry(0.13, 0.13, 0.45, 8); g.rotateZ(Math.PI / 2); g.translate(-0.34, 2.5, 0); return g; })(),
        (() => { const g = new THREE.CylinderGeometry(0.13, 0.14, 1.1, 8); g.translate(-0.53, 3.0, 0); return g; })(), (() => { const g = new THREE.SphereGeometry(0.13, 8, 5, 0, Math.PI * 2, 0, Math.PI / 2); g.translate(-0.53, 3.55, 0); return g; })()]),
      rock: (() => { const g = new THREE.IcosahedronGeometry(1, 1); jitterGeo(g, 0.55, 41); g.scale(1.2, 0.75, 1); g.translate(0, 0.2, 0); g.computeVertexNormals(); return g; })(),
    };
    const MAT = {
      trunk: [new THREE.MeshStandardMaterial({ color: 0x4a3526, roughness: 0.95 }), new THREE.MeshStandardMaterial({ color: 0x3f3024, roughness: 0.95 }), new THREE.MeshStandardMaterial({ color: 0xd9d4c7, roughness: 0.8 })],
      leaves: [new THREE.MeshStandardMaterial({ color: 0x24401f, roughness: 0.95 }), new THREE.MeshStandardMaterial({ color: 0x35521f, roughness: 0.92 }), new THREE.MeshStandardMaterial({ color: 0x5d7d2b, roughness: 0.9 })],
      bush: new THREE.MeshStandardMaterial({ color: 0x2e4a1a, roughness: 0.95 }),
      cactus: new THREE.MeshStandardMaterial({ color: 0x46612f, roughness: 0.85 }),
      rock: new THREE.MeshStandardMaterial({ color: 0x77726b, roughness: 0.92, flatShading: true }),
      pole: new THREE.MeshStandardMaterial({ color: 0x5b4633, roughness: 0.9 }),
      wire: new THREE.LineBasicMaterial({ color: 0x151515 }),
    };
    GEO.trunk.push(GEO.cactusBody); GEO.leaves.push(GEO.cactusArms); MAT.trunk.push(MAT.cactus); MAT.leaves.push(MAT.cactus);
    // (an offroad course's scrub and stone: dry sage in the desert, bleached tufts on the dunes; red sandstone in the
    // desert, grey granite up the mountain)
    if (TRK && TRK.kind === 'offroad') {
      const BC = { desert: 0x5e6040, dunes: 0x7a6a40, mountain: 0x34462a }[TRK.biome], RC = { desert: 0x94634a, mountain: 0x7a7874 }[TRK.biome];
      if (BC) MAT.bush.color.setHex(BC);
      if (RC) MAT.rock.color.setHex(RC);
    }
    // buildings
    const winTex = (() => {
      const c = document.createElement('canvas'); c.width = 256; c.height = 128; const g = c.getContext('2d');
      g.fillStyle = '#ffffff'; g.fillRect(0, 0, 256, 128);
      g.fillStyle = '#e8e2d6'; for (let y = 0; y < 128; y += 8) g.fillRect(0, y, 256, 1);
      for (const x of [30, 110, 190]) { g.fillStyle = '#33404a'; g.fillRect(x, 38, 36, 44); g.strokeStyle = '#fff'; g.lineWidth = 4; g.strokeRect(x, 38, 36, 44); g.beginPath(); g.moveTo(x + 18, 38); g.lineTo(x + 18, 82); g.moveTo(x, 60); g.lineTo(x + 36, 60); g.stroke(); }
      const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace; t.wrapS = THREE.RepeatWrapping; return t;
    })();
    const HOUSE_COLORS = [0xe9e4d8, 0xc9d3d6, 0xe3d5b8, 0xa9b7a0, 0xd8c9a9, 0x9fb3c8, 0xd9c2b8, 0xbec9b6];
    const bMat = {
      roof: new THREE.MeshStandardMaterial({ color: 0x3b3b3e, roughness: 0.85 }),
      barnRoof: new THREE.MeshStandardMaterial({ color: 0x6d7073, roughness: 0.55, metalness: 0.6 }),
      barn: new THREE.MeshStandardMaterial({ color: 0x8e2016, roughness: 0.85 }),
      trim: new THREE.MeshStandardMaterial({ color: 0xf0f0ea, roughness: 0.8 }),
      door: new THREE.MeshStandardMaterial({ color: 0x3a2a1e, roughness: 0.8 }),
      found: new THREE.MeshStandardMaterial({ color: 0x77736c, roughness: 0.95 }),
      silo: new THREE.MeshStandardMaterial({ color: 0xb7bcc0, roughness: 0.45, metalness: 0.65 }),
      fence: new THREE.MeshStandardMaterial({ color: 0x8b6c4a, roughness: 0.9 }),
      lamp: new THREE.MeshStandardMaterial({ color: 0xffe4a8, emissive: 0xffc864, emissiveIntensity: 0.9, roughness: 0.3 }),
      garage: new THREE.MeshStandardMaterial({ color: 0xe6e4de, roughness: 0.7 }),
      driveway: new THREE.MeshStandardMaterial({ color: 0x9b968d, roughness: 0.95 }),
      hay: new THREE.MeshStandardMaterial({ color: 0xd4b25e, roughness: 0.95 }),
      bushG: new THREE.MeshStandardMaterial({ color: 0x3b6a2f, roughness: 0.9 }),
      pumpRed: new THREE.MeshStandardMaterial({ color: 0xc9262b, roughness: 0.45, metalness: 0.2 }),
      signGlow: new THREE.MeshStandardMaterial({ color: 0xffdf7a, emissive: 0xff9b2f, emissiveIntensity: 0.8, roughness: 0.3 }),
      shopWall: new THREE.MeshStandardMaterial({ color: 0xe4dfd5, roughness: 0.8 }),
    };
    const houseMats = HOUSE_COLORS.map((c) => new THREE.MeshStandardMaterial({ color: c, map: winTex, roughness: 0.85 }));
    function prism(w, h, d) {
      const s = new THREE.Shape(); s.moveTo(-w / 2, 0); s.lineTo(w / 2, 0); s.lineTo(0, h); s.lineTo(-w / 2, 0);
      const g = new THREE.ExtrudeGeometry(s, { depth: d, bevelEnabled: false }); g.translate(0, 0, -d / 2); return g;
    }
    function buildBuilding(b, x0, z0) {
      const g = new THREE.Group();
      g.position.set(b.x - x0, b.y, b.z - z0); g.rotation.y = b.rot;
      const m = (geo, mat, x, y, z) => { const o = new THREE.Mesh(geo, mat); o.position.set(x, y, z); o.castShadow = true; o.receiveShadow = true; g.add(o); return o; };
      const sideSign = b.color < 0.5 ? -1 : 1;
      m(new THREE.BoxGeometry(b.w + 0.3, 3, b.d + 0.3), bMat.found, 0, -1.3, 0);
      if (b.kind === 1) {
        // Main barn body & metal roof
        m(new THREE.BoxGeometry(b.w, 5.5, b.d), bMat.barn, 0, 2.75, 0);
        m(prism(b.w + 1.0, 3.6, b.d + 0.8), bMat.barnRoof, 0, 5.5, 0);
        // Main sliding doors with white X-trim
        m(new THREE.BoxGeometry(4, 4, 0.1), bMat.barn, 0, 2.0, b.d / 2 + 0.03);
        const tr = (w, h, x, y, rz) => { const o = m(new THREE.BoxGeometry(w, h, 0.12), bMat.trim, x, y, b.d / 2 + 0.1); o.rotation.z = rz || 0; };
        tr(4.2, 0.18, 0, 4.05); tr(4.2, 0.18, 0, 0.05); tr(0.18, 4.1, -2.05, 2.0); tr(0.18, 4.1, 2.05, 2.0); tr(5.6, 0.16, 0, 2.0, 0.78); tr(5.6, 0.16, 0, 2.0, -0.78);
        // Upper hayloft door + trim
        m(new THREE.BoxGeometry(2.0, 1.8, 0.1), bMat.door, 0, 6.2, b.d / 2 + 0.04);
        tr(2.15, 0.12, 0, 7.12); tr(2.15, 0.12, 0, 5.28); tr(0.12, 1.9, -1.02, 6.2); tr(0.12, 1.9, 1.02, 6.2);
        // Roof cupola ventilator
        m(new THREE.BoxGeometry(1.5, 1.1, 1.5), bMat.barn, 0, 9.2, 0);
        m(prism(1.9, 0.8, 1.9), bMat.barnRoof, 0, 9.75, 0);
        // Side silo with domed roof cap
        const sx = sideSign * (b.w / 2 + 2.4), sz = -b.d * 0.25;
        m(new THREE.CylinderGeometry(2.1, 2.1, 11.5, 12), bMat.silo, sx, 5.75, sz);
        m(new THREE.SphereGeometry(2.1, 12, 8, 0, Math.PI * 2, 0, Math.PI / 2), bMat.barnRoof, sx, 11.5, sz);
        // Side lean-to shed overhang
        const lx = -sideSign * (b.w / 2 + 1.8);
        m(new THREE.BoxGeometry(3.6, 0.18, b.d * 0.6), bMat.barnRoof, lx, 3.2, 0).rotation.z = sideSign * 0.18;
        for (const pz of [-b.d * 0.26, 0, b.d * 0.26]) m(new THREE.BoxGeometry(0.18, 3.0, 0.18), bMat.fence, lx - sideSign * 1.55, 1.5, pz);
        // Stacked hay bales beside the barn
        for (let i = 0; i < 3; i++) m(new THREE.BoxGeometry(1.3, 0.85, 0.9), bMat.hay, lx, 0.42, b.d * 0.42 + (i - 1) * 1.05);
        m(new THREE.BoxGeometry(1.3, 0.85, 0.9), bMat.hay, lx, 1.27, b.d * 0.42 - 0.3);
        // Wooden corral fence rails beside the barn
        for (const fx of [b.w / 2 + 1.2, b.w / 2 + 3.8, b.w / 2 + 6.4]) m(new THREE.BoxGeometry(0.16, 1.2, 0.16), bMat.fence, fx * sideSign, 0.6, b.d / 2 + 1.2);
        m(new THREE.BoxGeometry(5.5, 0.12, 0.08), bMat.fence, (b.w / 2 + 3.8) * sideSign, 0.95, b.d / 2 + 1.2);
        m(new THREE.BoxGeometry(5.5, 0.12, 0.08), bMat.fence, (b.w / 2 + 3.8) * sideSign, 0.45, b.d / 2 + 1.2);
      } else if (b.kind === 3) {
        // Roadside gas station & shop
        m(new THREE.BoxGeometry(b.w, 3.8, b.d), bMat.shopWall, 0, 1.9, -1.2);
        m(new THREE.BoxGeometry(b.w + 0.5, 0.35, b.d + 0.5), bMat.roof, 0, 3.95, -1.2);
        m(new THREE.BoxGeometry(b.w * 0.86, 0.55, 0.14), bMat.signGlow, 0, 3.45, -1.2 + b.d / 2 + 0.1);
        m(new THREE.BoxGeometry(1.8, 2.2, 0.1), bMat.door, 0, 1.1, -1.2 + b.d / 2 + 0.04);
        // Concrete apron / pad
        m(new THREE.BoxGeometry(b.w + 4.5, 0.14, 14.5), bMat.driveway, 0, 0.05, 4.0);
        // Fuel canopy + glowing fascia trim + columns
        m(new THREE.BoxGeometry(b.w + 2.0, 0.5, 6.2), bMat.trim, 0, 4.85, 6.4);
        m(new THREE.BoxGeometry(b.w + 2.08, 0.22, 6.28), bMat.pumpRed, 0, 4.72, 6.4);
        for (const cx of [-b.w * 0.42, b.w * 0.42]) m(new THREE.BoxGeometry(0.45, 4.6, 0.45), bMat.silo, cx, 2.3, 6.4);
        // Two fuel pump islands
        for (const px of [-2.4, 2.4]) {
          m(new THREE.BoxGeometry(1.1, 0.2, 2.2), bMat.found, px, 0.16, 6.4);
          m(new THREE.BoxGeometry(0.65, 1.75, 0.55), bMat.pumpRed, px, 1.1, 6.4);
          m(new THREE.BoxGeometry(0.55, 0.45, 0.6), bMat.trim, px, 1.55, 6.4);
        }
      } else {
        const twoStory = b.kind === 2;
        const wallH = twoStory ? 5.6 : 3.1;
        const wm = houseMats[Math.floor(b.color * houseMats.length) % houseMats.length];
        const walls = m(new THREE.BoxGeometry(b.w, wallH, b.d), wm, 0, wallH / 2, 0);
        walls.material = wm;
        m(prism(b.w + 0.9, twoStory ? 2.5 : 2.3, b.d + 0.9), bMat.roof, 0, wallH, 0);
        // Optional front belt trim on 2-story homes
        if (twoStory) m(new THREE.BoxGeometry(b.w + 0.18, 0.16, b.d + 0.18), bMat.trim, 0, 2.95, 0);
        // Front door + porch deck, roof overhang, columns, and warm porch lamp
        const dx = b.w * 0.16;
        m(new THREE.BoxGeometry(1.0, 2.1, 0.1), bMat.door, dx, 1.05, b.d / 2 + 0.03);
        m(new THREE.BoxGeometry(3.8, 0.24, 2.2), bMat.found, dx, 0.12, b.d / 2 + 1.1);
        m(new THREE.BoxGeometry(4.0, 0.18, 2.4), bMat.roof, dx, 2.75, b.d / 2 + 1.15).rotation.x = 0.08;
        m(new THREE.BoxGeometry(0.14, 2.55, 0.14), bMat.trim, dx - 1.75, 1.4, b.d / 2 + 2.1);
        m(new THREE.BoxGeometry(0.14, 2.55, 0.14), bMat.trim, dx + 1.75, 1.4, b.d / 2 + 2.1);
        const lamp = new THREE.Mesh(new THREE.BoxGeometry(0.16, 0.22, 0.16), bMat.lamp);
        lamp.position.set(dx - 0.72, 1.95, b.d / 2 + 0.12);
        g.add(lamp);
        // Front yard bushes flanking the porch
        m(new THREE.BoxGeometry(0.85, 0.65, 0.85), bMat.bushG, dx - 2.3, 0.32, b.d / 2 + 0.85);
        m(new THREE.BoxGeometry(0.85, 0.65, 0.85), bMat.bushG, dx + 2.3, 0.32, b.d / 2 + 0.85);
        // Attached side garage + white garage door + driveway apron
        const gw = 4.2, gd = b.d * 0.78, gx = sideSign * (b.w / 2 + gw / 2 - 0.15);
        m(new THREE.BoxGeometry(gw + 0.2, 2.6, gd + 0.2), bMat.found, gx, -1.1, 0.3);
        m(new THREE.BoxGeometry(gw, 2.65, gd), wm, gx, 1.325, 0.3);
        m(new THREE.BoxGeometry(gw + 0.4, 0.25, gd + 0.5), bMat.roof, gx, 2.72, 0.3);
        m(new THREE.BoxGeometry(3.0, 2.15, 0.1), bMat.garage, gx, 1.08, 0.3 + gd / 2 + 0.04);
        m(new THREE.BoxGeometry(3.6, 0.08, 5.2), bMat.driveway, gx, 0.04, 0.3 + gd / 2 + 2.6);
        // Chimney + cap
        m(new THREE.BoxGeometry(0.7, 2.3, 0.7), bMat.found, -b.w * 0.3, wallH + 1.25, 0);
        m(new THREE.BoxGeometry(0.9, 0.14, 0.9), bMat.trim, -b.w * 0.3, wallH + 2.42, 0);
        // Yard fence along opposite front corner
        const fz = b.d / 2 + 2.8, fDir = -sideSign;
        for (let i = 0; i < 4; i++) m(new THREE.BoxGeometry(0.14, 1.05, 0.14), bMat.fence, fDir * (b.w * 0.05 + i * 2.0), 0.52, fz);
        m(new THREE.BoxGeometry(6.2, 0.1, 0.08), bMat.fence, fDir * (b.w * 0.05 + 3.0), 0.85, fz);
        m(new THREE.BoxGeometry(6.2, 0.1, 0.08), bMat.fence, fDir * (b.w * 0.05 + 3.0), 0.42, fz);
        // Roadside mailbox post
        m(new THREE.BoxGeometry(0.1, 1.15, 0.1), bMat.fence, dx + 2.3, 0.575, b.d / 2 + 3.4);
        m(new THREE.BoxGeometry(0.28, 0.24, 0.5), bMat.silo, dx + 2.3, 1.22, b.d / 2 + 3.4);
      }
      return g;
    }
    // signs
    const signTex = [0, 1, 2].map((k) => {
      const c = document.createElement('canvas'); c.width = 128; c.height = 160; const g = c.getContext('2d');
      if (k === 0) {
        g.fillStyle = '#fff'; g.fillRect(0, 0, 128, 160); g.strokeStyle = '#111'; g.lineWidth = 6; g.strokeRect(6, 6, 116, 148);
        g.fillStyle = '#111'; g.font = 'bold 22px Arial'; g.textAlign = 'center'; g.fillText('SPEED', 64, 38); g.fillText('LIMIT', 64, 64);
        g.font = 'bold 64px Arial'; g.fillText('55', 64, 130);
      } else if (k === 2) {
        // JUMP AHEAD: yellow diamond, a car flying off a ramp
        g.clearRect(0, 0, 128, 160);
        g.save(); g.translate(64, 80); g.rotate(Math.PI / 4); g.fillStyle = '#f2c200'; g.fillRect(-52, -52, 104, 104); g.strokeStyle = '#111'; g.lineWidth = 5; g.strokeRect(-48, -48, 96, 96); g.restore();
        g.fillStyle = '#111'; g.beginPath(); g.moveTo(26, 104); g.lineTo(62, 104); g.lineTo(62, 86); g.closePath(); g.fill();
        g.save(); g.translate(82, 66); g.rotate(-0.35); g.fillRect(-17, -6, 34, 11); g.fillRect(-9, -13, 17, 8);
        g.beginPath(); g.arc(-9, 6, 5, 0, 7); g.arc(10, 6, 5, 0, 7); g.fill(); g.restore();
        g.font = 'bold 19px Arial'; g.textAlign = 'center'; g.fillText('JUMP', 64, 128);
      } else {
        g.fillStyle = 'rgba(0,0,0,0)'; g.clearRect(0, 0, 128, 160);
        g.save(); g.translate(64, 80); g.rotate(Math.PI / 4); g.fillStyle = '#f2c200'; g.fillRect(-52, -52, 104, 104); g.strokeStyle = '#111'; g.lineWidth = 5; g.strokeRect(-48, -48, 96, 96); g.restore();
        g.strokeStyle = '#111'; g.lineWidth = 9; g.beginPath(); g.moveTo(50, 118); g.bezierCurveTo(50, 80, 82, 88, 80, 50); g.stroke();
        g.fillStyle = '#111'; g.beginPath(); g.moveTo(66, 52); g.lineTo(94, 52); g.lineTo(80, 30); g.fill();
      }
      const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace; return t;
    });
    const signMats = signTex.map((t) => new THREE.MeshStandardMaterial({ map: t, transparent: true, alphaTest: 0.5, roughness: 0.5, side: THREE.DoubleSide }));
    // rally corner boards: red chevrons on white, pointing the way the road goes (0: left, 1: right), on two short posts
    const chevMats = [-1, 1].map((dir) => {
      const c = document.createElement('canvas'); c.width = 256; c.height = 128; const g = c.getContext('2d');
      g.fillStyle = '#f2f2ee'; g.fillRect(0, 0, 256, 128); g.fillStyle = '#d0141b';
      for (let k = 0; k < 3; k++) {
        const x = 52 + k * 72;
        g.beginPath();
        if (dir > 0) { g.moveTo(x - 30, 14); g.lineTo(x + 2, 14); g.lineTo(x + 40, 64); g.lineTo(x + 2, 114); g.lineTo(x - 30, 114); g.lineTo(x + 8, 64); }
        else { g.moveTo(x + 30, 14); g.lineTo(x - 2, 14); g.lineTo(x - 40, 64); g.lineTo(x - 2, 114); g.lineTo(x + 30, 114); g.lineTo(x - 8, 64); }
        g.closePath(); g.fill();
      }
      g.strokeStyle = '#222'; g.lineWidth = 6; g.strokeRect(3, 3, 250, 122);
      const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace;
      return new THREE.MeshStandardMaterial({ map: t, roughness: 0.55, side: THREE.DoubleSide });
    });
    const chevPlateGeo = new THREE.PlaneGeometry(1.3, 0.62); chevPlateGeo.translate(0, 1.05, 0.05);
    const chevPostGeo = new THREE.BoxGeometry(0.07, 1.4, 0.07); chevPostGeo.translate(0, 0.7, 0);
    const chevPostMat = new THREE.MeshStandardMaterial({ color: 0x5a4632, roughness: 0.9 });
    const signPostGeo = new THREE.CylinderGeometry(0.04, 0.04, 2.6, 6); signPostGeo.translate(0, 1.3, 0);
    const signPlateGeo = new THREE.PlaneGeometry(0.75, 0.94); signPlateGeo.translate(0, 2.35, 0.03);
    const boardPostGeo = new THREE.CylinderGeometry(0.1, 0.1, 3.4, 8); boardPostGeo.translate(0, 1.7, 0);
    const boardGeo = new THREE.BoxGeometry(2.6, 0.9, 0.08);
    const boardCache = new Map();
    function boardMat(text) {
      if (boardCache.has(text)) return boardCache.get(text);
      const c = document.createElement('canvas'); c.width = 512; c.height = 176; const g2 = c.getContext('2d');
      g2.fillStyle = '#111'; g2.fillRect(0, 0, 512, 176); g2.strokeStyle = '#d4161c'; g2.lineWidth = 10; g2.strokeRect(5, 5, 502, 166);
      g2.fillStyle = '#fff'; g2.font = 'bold 84px Arial'; g2.textAlign = 'center'; g2.textBaseline = 'middle'; g2.fillText(text, 256, 92);
      const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace;
      const m = new THREE.MeshStandardMaterial({ map: t, roughness: 0.6 });
      boardCache.set(text, m); return m;
    }
    const lineMat = new THREE.MeshStandardMaterial({ color: 0xe8e8e8, roughness: 0.8, polygonOffset: true, polygonOffsetFactor: -2 });
    const lineMatStart = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.7, polygonOffset: true, polygonOffsetFactor: -2 });
    const wallMat = new THREE.MeshStandardMaterial({ color: 0xa9a7a2, roughness: 0.9 });
    const wallStripe = new THREE.MeshStandardMaterial({ color: 0xc81d1d, roughness: 0.7 });
    const poleGeo = new THREE.CylinderGeometry(0.12, 0.16, 10.5, 7); poleGeo.translate(0, 5.0, 0);
    // All Road street lights: galvanised pole on a footing, an arm rising out over the outer lane, LED head
    const lampPoleGeo = (() => {
      const pole = new THREE.CylinderGeometry(0.07, 0.12, 9.0, 8); pole.translate(0, 4.5, 0);
      const arm = new THREE.CylinderGeometry(0.045, 0.055, 3.3, 6); arm.rotateZ(-(Math.PI / 2 - 0.08)); arm.translate(1.62, 8.95, 0);
      const foot = new THREE.CylinderGeometry(0.28, 0.32, 0.4, 10); foot.translate(0, 0.1, 0);
      return merge([pole, arm, foot]);
    })();
    const lampHeadGeo = new THREE.BoxGeometry(0.8, 0.13, 0.34); lampHeadGeo.translate(3.35, 9.1, 0);
    const lampLensGeo = new THREE.PlaneGeometry(0.66, 0.24); lampLensGeo.rotateX(Math.PI / 2); lampLensGeo.translate(3.35, 9.03, 0);
    const lampMat = new THREE.MeshStandardMaterial({ color: 0x9a9da1, roughness: 0.45, metalness: 0.7 });
    const lampHeadMat = new THREE.MeshStandardMaterial({ color: 0x3a3c40, roughness: 0.5, metalness: 0.4 });
    const lampLensMat = new THREE.MeshStandardMaterial({ color: 0xdddddd, emissive: 0xfff0d8, emissiveIntensity: 0, roughness: 0.3 });
    const armGeo = new THREE.BoxGeometry(2.3, 0.12, 0.12); armGeo.translate(0, 9.4, 0);

    // ---- jump ramps: steel deck (diamond plate, yellow chevrons, hazard-striped lip and edges) on the physics ground
    const rampTex = (() => {
      const c = document.createElement('canvas'); c.width = 256; c.height = 1024; const g2 = c.getContext('2d');
      g2.fillStyle = '#7d8084'; g2.fillRect(0, 0, 256, 1024);
      g2.fillStyle = '#8f9296';
      for (let y = 0; y < 1024; y += 16) for (let x = (y / 16) % 2 ? 8 : 0; x < 256; x += 16) { g2.save(); g2.translate(x + 4, y + 4); g2.rotate(0.7); g2.fillRect(-4, -1.2, 8, 2.4); g2.restore(); }
      const haz = (x, y, w, h) => { g2.save(); g2.beginPath(); g2.rect(x, y, w, h); g2.clip(); g2.fillStyle = '#f2c200'; g2.fillRect(x, y, w, h); g2.fillStyle = '#111';
        for (let k = -h - w; k < w + h; k += 28) { g2.beginPath(); g2.moveTo(x + k, y); g2.lineTo(x + k + 14, y); g2.lineTo(x + k + 14 + h, y + h); g2.lineTo(x + k + h, y + h); g2.fill(); } g2.restore(); };
      const lipV = 1024 * W.RAMP.LUP / (W.RAMP.LUP + W.RAMP.LDN);    // canvas y grows along the travel direction
      const eb = Math.round(256 * W.RAMP.BEVEL / W.RAMP.W);
      haz(0, 0, eb, 1024); haz(256 - eb, 0, eb, 1024); haz(eb, lipV - 22, 256 - 2 * eb, 40);
      g2.fillStyle = '#f2c200';
      // chevrons up the ramp face, pointing the way you're going
      for (let k = 0; k < 3; k++) { const y = 70 + k * 115; g2.beginPath(); g2.moveTo(84, y); g2.lineTo(128, y + 44); g2.lineTo(172, y); g2.lineTo(172, y + 24); g2.lineTo(128, y + 68); g2.lineTo(84, y + 24); g2.fill(); }
      const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace; t.anisotropy = 4; return t;
    })();
    const rampMat = new THREE.MeshStandardMaterial({ map: rampTex, roughness: 0.55, metalness: 0.5, polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -2 });
    // All Ramps: a dirt jump meshed from worldgen's own height function (what the tyres feel) and painted by the terrain
    // shader, so it's the same clay as the ground it rises out of
    let jumpMat = null;
    const _jg = { x: 0, z: 0 };
    function buildJump(o, x0, z0) {
      if (!jumpMat) { jumpMat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 1, metalness: 0, polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -4 }); jumpMat.onBeforeCompile = terrainMat.onBeforeCompile; }
      const ax = o.minX - 0.5, bx = o.maxX + 0.5, az = o.minZ - 0.5, bz = o.maxZ + 0.5, step = 0.45;
      const nx = Math.max(2, Math.ceil((bx - ax) / step)), nz = Math.max(2, Math.ceil((bz - az) / step)), N = (nx + 1) * (nz + 1);
      const pos = new Float32Array(N * 3), nor = new Float32Array(N * 3), idx = [];
      for (let j = 0; j <= nz; j++) for (let i = 0; i <= nx; i++) {
        const k = j * (nx + 1) + i, x = ax + (bx - ax) * i / nx, z = az + (bz - az) * j / nz;
        const h = W.jumpHeight(x, z, _jg), il = 1 / Math.sqrt(_jg.x * _jg.x + 1 + _jg.z * _jg.z);
        pos[k * 3] = x - x0; pos[k * 3 + 1] = h + 0.004; pos[k * 3 + 2] = z - z0;
        nor[k * 3] = -_jg.x * il; nor[k * 3 + 1] = il; nor[k * 3 + 2] = -_jg.z * il;
      }
      for (let j = 0; j < nz; j++) for (let i = 0; i < nx; i++) { const a = j * (nx + 1) + i, b = a + 1, c = a + nx + 1, d = c + 1; idx.push(a, c, b, b, c, d); }
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.BufferAttribute(pos, 3)); g.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
      g.setAttribute('aData', new THREE.BufferAttribute(new Float32Array(N * 2), 2)); g.setIndex(idx);
      g.computeBoundingSphere();
      const m = new THREE.Mesh(g, jumpMat); m.receiveShadow = true; m.castShadow = true;
      return m;
    }
    function buildRamp(r, x0, z0) {
      const R = W.RAMP, hw = R.W / 2, us = [], vs = [];
      for (let k = 0; k <= 6; k++) vs.push(-hw + R.BEVEL * k / 6);
      vs.push(-hw / 3, hw / 3);
      for (let k = 6; k >= 0; k--) vs.push(hw - R.BEVEL * k / 6);
      for (let k = 0; k <= 14; k++) us.push(R.LUP * Math.pow(k / 14, 0.8));
      for (let k = 1; k <= 5; k++) us.push(R.LUP + R.LDN * k / 5);
      us[0] = 0.02; us[us.length - 1] = r.len - 0.02;
      const pos = [], uv = [], idx = [], gq = {};
      for (let i = 0; i < us.length; i++) for (let j = 0; j < vs.length; j++) {
        const u = us[i], v = vs[j] * 0.999, x = r.x + r.fx * u + r.rx * v, z = r.z + r.fz * u + r.rz * v;
        W.ground(x, z, gq);
        pos.push(x - x0, gq.h + 0.012, z - z0); uv.push((vs[j] + hw) / R.W, 1 - u / r.len);
      }
      const nv = vs.length;
      for (let i = 0; i < us.length - 1; i++) for (let j = 0; j < nv - 1; j++) {
        const a = i * nv + j, b = a + 1, c = a + nv, d = c + 1;
        idx.push(a, b, c, b, d, c);
      }
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3)); geo.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
      geo.setIndex(idx); geo.computeVertexNormals();
      if (geo.attributes.normal.getY(Math.floor(us.length / 2) * nv + 2) < 0) {
        for (let k = 0; k < idx.length; k += 3) { const t = idx[k + 1]; idx[k + 1] = idx[k + 2]; idx[k + 2] = t; }
        geo.setIndex(idx); geo.computeVertexNormals();
      }
      const m = new THREE.Mesh(geo, rampMat); m.castShadow = true; m.receiveShadow = true;
      return m;
    }
    const _m4 = new THREE.Matrix4(), _q = new THREE.Quaternion(), _v = new THREE.Vector3(), _s = new THREE.Vector3(), _c = new THREE.Color(), _up = new THREE.Vector3(0, 1, 0);
    function instanced(geo, mat, arr, stride, x0, z0, fn) {
      const count = arr.length / stride;
      if (!count) return null;
      const im = new THREE.InstancedMesh(geo, mat, count);
      for (let k = 0; k < count; k++) fn(arr, k * stride, _m4, _c, x0, z0), im.setMatrixAt(k, _m4), im.setColorAt(k, _c);
      im.instanceMatrix.needsUpdate = true; if (im.instanceColor) im.instanceColor.needsUpdate = true;
      im.castShadow = true; im.receiveShadow = true;
      im.computeBoundingSphere();
      return im;
    }
    function* buildProps(cx, cz, out) {
      const cp = W.chunkProps(cx, cz);
      yield;
      const x0 = cx * CH, z0 = cz * CH;
      const g = new THREE.Group(); g.position.set(x0, 0, z0);
      const td = q.treeDensity;
      for (let kind = 0; kind < GEO.trunk.length; kind++) {
        const sel = [];
        for (let i = 0; i < cp.trees.length; i += 6) {
          if (cp.trees[i + 5] !== kind) continue;
          if (td < 1 && ((i / 6) * 0.618) % 1 > td) continue;
          for (let k = 0; k < 6; k++) sel.push(cp.trees[i + k]);
        }
        const place = (a, o, m, c) => {
          _q.setFromAxisAngle(_up, a[o + 4]); const s = a[o + 3];
          m.compose(_v.set(a[o] - x0, a[o + 1], a[o + 2] - z0), _q, _s.set(s, s * (0.9 + 0.25 * ((a[o + 4] * 7.3) % 1)), s));
          // (every tree a little different: some yellower and sun-warmed, some cooler blue-green)
          const v = 0.82 + 0.34 * ((a[o + 4] * 3.7) % 1), h = (a[o + 4] * 5.93) % 1;
          c.setRGB(v * (0.86 + 0.26 * h), v * (0.97 + 0.08 * h), v * (0.74 + 0.30 * (1 - h)));
        };
        const t = instanced(GEO.trunk[kind], MAT.trunk[kind], sel, 6, x0, z0, place); if (t) g.add(t);
        const l = instanced(GEO.leaves[kind], MAT.leaves[kind], sel, 6, x0, z0, place); if (l) g.add(l);
        yield;
      }
      const placeSimple = (a, o, m, c) => {
        _q.setFromAxisAngle(_up, a[o + 4]); const s = a[o + 3];
        m.compose(_v.set(a[o] - x0, a[o + 1] - 0.15 * s, a[o + 2] - z0), _q, _s.set(s, s, s));
        const v = 0.78 + 0.44 * ((a[o + 4] * 5.1) % 1), h = (a[o + 4] * 4.7) % 1;
        c.setRGB(v * (0.88 + 0.22 * h), v, v * (0.78 + 0.22 * (1 - h)));
      };
      const bu = instanced(GEO.bush, MAT.bush, cp.bushes, 6, x0, z0, placeSimple); if (bu) { bu.castShadow = false; g.add(bu); }
      const ro = instanced(GEO.rock, MAT.rock, cp.rocks, 6, x0, z0, placeSimple); if (ro) g.add(ro);
      for (const b of cp.buildings) g.add(buildBuilding(b, x0, z0));
      yield;
      if (cp.poles.length) {
        const pa = [];
        for (const p of cp.poles) pa.push(p.x, p.y, p.z, 1, p.rot, 0);
        const placePole = (a, o, m, c) => { _q.setFromAxisAngle(_up, a[o + 4]); m.compose(_v.set(a[o] - x0, a[o + 1] - 0.3, a[o + 2] - z0), _q, _s.set(1, 1, 1)); c.setRGB(1, 1, 1); };
        const pm = instanced(poleGeo, MAT.pole, pa, 6, x0, z0, placePole); if (pm) g.add(pm);
        const am = instanced(armGeo, MAT.pole, pa, 6, x0, z0, placePole); if (am) g.add(am);
        const wp = [];
        for (const p of cp.poles) {
          if (!p.wire) continue;
          const c = Math.cos(p.rot), s = Math.sin(p.rot);
          for (const ox of [-1.0, 0, 1.0]) {
            const ax = p.x + ox * c - x0, az = p.z - ox * s - z0, ay = p.y - 0.3 + 9.46 + (ox === 0 ? 0.25 : 0);
            const bx = p.xn + ox * c - x0, bz = p.zn - ox * s - z0, by = p.yn - 0.3 + 9.46 + (ox === 0 ? 0.25 : 0);
            let px = ax, py = ay, pz = az;
            for (let k = 1; k <= 8; k++) {
              const t = k / 8, sag = 4 * t * (1 - t) * 0.9;
              const nx = ax + (bx - ax) * t, ny = ay + (by - ay) * t - sag, nz = az + (bz - az) * t;
              wp.push(px, py, pz, nx, ny, nz); px = nx; py = ny; pz = nz;
            }
          }
        }
        if (wp.length) {
          const wg = new THREE.BufferGeometry(); wg.setAttribute('position', new THREE.Float32BufferAttribute(wp, 3));
          g.add(new THREE.LineSegments(wg, MAT.wire));
        }
      }
      if (cp.lamps && cp.lamps.length) {
        const la = [];
        for (const p of cp.lamps) la.push(p.x, p.y, p.z, 1, p.rot, 0);
        const placeLamp = (a, o, m, c) => { _q.setFromAxisAngle(_up, a[o + 4]); m.compose(_v.set(a[o] - x0, a[o + 1], a[o + 2] - z0), _q, _s.set(1, 1, 1)); c.setRGB(1, 1, 1); };
        for (const [geo, mat] of [[lampPoleGeo, lampMat], [lampHeadGeo, lampHeadMat], [lampLensGeo, lampLensMat]]) {
          const im = instanced(geo, mat, la, 6, x0, z0, placeLamp);
          if (im) { if (mat === lampLensMat) im.castShadow = false; g.add(im); }
        }
      }
      for (const lb of cp.labels || []) {
        const post = new THREE.Mesh(boardPostGeo, MAT.rock); post.position.set(lb.x - x0, lb.y, lb.z - z0);
        const board = new THREE.Mesh(boardGeo, boardMat(lb.text)); board.position.set(0, 3.1, 0); board.rotation.y = 0;
        post.add(board); post.castShadow = true; g.add(post);
        if (!lb.single) { const post2 = post.clone(); post2.position.x = -lb.x - x0; g.add(post2); }
      }
      for (const wl of cp.walls || []) {
        const wm = new THREE.Mesh(new THREE.BoxGeometry(0.5, 1.05, wl.len), wallMat); wm.position.set(wl.x - x0, 0.52, wl.z - z0);
        wm.castShadow = true; wm.receiveShadow = true; g.add(wm);
        const st = new THREE.Mesh(new THREE.BoxGeometry(0.51, 0.12, wl.len), wallStripe); st.position.set(wl.x - x0, 0.85, wl.z - z0); g.add(st);
      }
      for (const ln of cp.lines || []) {
        const m = new THREE.Mesh(new THREE.PlaneGeometry(ln.w, ln.start ? 0.45 : 0.2), ln.start ? lineMatStart : lineMat);
        m.rotation.x = -Math.PI / 2; m.position.set(0 - x0, 0.02, ln.z - z0); m.receiveShadow = true; g.add(m);
      }
      for (const r of (W.rampsInChunk ? W.rampsInChunk(cx, cz) : [])) g.add(buildRamp(r, x0, z0));
      for (const o of (W.jumpsInChunk ? W.jumpsInChunk(cx, cz) : [])) g.add(buildJump(o, x0, z0));
      for (const cv of cp.chevrons || []) {
        const b = new THREE.Group(); b.position.set(cv.x - x0, W.terrainHeight(cv.x, cv.z) - 0.05, cv.z - z0); b.rotation.y = cv.rot;
        for (const px of [-0.45, 0.45]) { const post = new THREE.Mesh(chevPostGeo, chevPostMat); post.position.x = px; b.add(post); }
        const plate = new THREE.Mesh(chevPlateGeo, chevMats[cv.dir > 0 ? 1 : 0]); b.add(plate);
        b.traverse((o) => { o.castShadow = true; }); g.add(b);
      }
      for (const sgn of cp.signs) {
        const post = new THREE.Mesh(signPostGeo, MAT.rock); post.position.set(sgn.x - x0, sgn.y - 0.1, sgn.z - z0); post.rotation.y = sgn.rot;
        const plate = new THREE.Mesh(signPlateGeo, signMats[sgn.kind]); post.add(plate);
        post.castShadow = true; g.add(post);
      }
      out.group = g;
    }

    // ---------------------------------------------------------------- chunk manager
    const chunks = new Map();
    const jobs = [];
    let camX = 0, camZ = 0;
    function lodFor(d) { return d < 330 ? 0 : d < 700 ? 1 : d < 1150 ? 2 : 3; }
    function chunkDist(cx, cz) {
      const x0 = cx * CH, z0 = cz * CH;
      const dx = Math.max(x0 - camX, 0, camX - (x0 + CH)), dz = Math.max(z0 - camZ, 0, camZ - (z0 + CH));
      return Math.hypot(dx, dz);
    }
    function update(cam) {
      camX = cam.x; camZ = cam.z;
      W.roadUniforms(camX, camZ, fNS, fEW);
      for (let i = 0; i < 15; i++) { rns[i].fromArray(fNS, i * 4); rew[i].fromArray(fEW, i * 4); }
      const R = q.viewDist, r = Math.ceil(R / CH);
      const ccx = Math.floor(camX / CH), ccz = Math.floor(camZ / CH);
      const want = new Set();
      for (let dz = -r; dz <= r; dz++) for (let dx = -r; dx <= r; dx++) {
        const cx = ccx + dx, cz = ccz + dz;
        const d = chunkDist(cx, cz);
        if (d > R) continue;
        const key = cx + ',' + cz; want.add(key);
        let ch = chunks.get(key);
        if (!ch) { ch = { cx, cz, mesh: null, lod: -1, wantLod: -1, job: null, props: null, propJob: null }; chunks.set(key, ch); }
        const lod = lodFor(d);
        if (lod !== ch.lod && lod !== ch.wantLod) {
          ch.wantLod = lod;
          const o = {};
          ch.job = { gen: buildTerrain(cx, cz, lod, o), out: o, ch, lod, pri: d, type: 't' };
          jobs.push(ch.job);
        }
        const wantProps = d < q.propDist;
        if (wantProps && !ch.props && !ch.propJob) {
          const o = {};
          ch.propJob = { gen: buildProps(cx, cz, o), out: o, ch, pri: d + 60, type: 'p' };
          jobs.push(ch.propJob);
        } else if (!wantProps && d > q.propDist + 120 && ch.props) {
          group.remove(ch.props); disposeGroup(ch.props); ch.props = null;
        }
      }
      for (const [key, ch] of chunks) {
        if (!want.has(key)) {
          if (ch.mesh) { group.remove(ch.mesh); ch.mesh.geometry.dispose(); }
          if (ch.props) { group.remove(ch.props); disposeGroup(ch.props); }
          if (ch.job) ch.job.dead = true;
          if (ch.propJob) ch.propJob.dead = true;
          chunks.delete(key);
        } else if (ch.job) ch.job.pri = chunkDist(ch.cx, ch.cz) - (ch.lod < 0 ? 200 : 0);
      }
    }
    function disposeGroup(g) {
      g.traverse((o) => {
        if (o.isInstancedMesh) o.dispose();
        if ((o.isLineSegments) && o.geometry) o.geometry.dispose();
        if (o.isMesh && !o.isInstancedMesh && o.geometry && o.geometry !== signPostGeo && o.geometry !== signPlateGeo) o.geometry.dispose();
      });
    }
    function processJobs(budgetMs) {
      const t0 = performance.now();
      jobs.sort((a, b) => a.pri - b.pri);
      let did = 0;
      while (jobs.length && performance.now() - t0 < budgetMs) {
        const j = jobs[0];
        if (j.dead) { jobs.shift(); continue; }
        const r = j.gen.next();
        if (r.done) {
          jobs.shift(); did++;
          const ch = j.ch;
          if (j.type === 't') {
            if (ch.job !== j) continue;
            const mesh = new THREE.Mesh(j.out.geo, terrainMat);
            mesh.position.set(ch.cx * CH, 0, ch.cz * CH);
            mesh.receiveShadow = true; mesh.castShadow = false;
            mesh.matrixAutoUpdate = false; mesh.updateMatrix();
            if (ch.mesh) { group.remove(ch.mesh); ch.mesh.geometry.dispose(); }
            ch.mesh = mesh; ch.lod = j.lod; ch.job = null; ch.wantLod = -1;
            group.add(mesh);
          } else {
            if (ch.propJob !== j) continue;
            ch.props = j.out.group; ch.propJob = null;
            group.add(ch.props);
          }
        }
      }
      return jobs.length;
    }
    function pending() { return jobs.filter((j) => !j.dead).length; }
    function readyAround(x, z, r) {
      for (const ch of chunks.values()) if (chunkDist(ch.cx, ch.cz) < r && (!ch.mesh || (ch.propJob && chunkDist(ch.cx, ch.cz) < r * 0.6))) return false;
      return true;
    }
    function rebuildAll() {
      for (const ch of chunks.values()) {
        if (ch.props) { group.remove(ch.props); disposeGroup(ch.props); ch.props = null; }
        if (ch.propJob) { ch.propJob.dead = true; ch.propJob = null; }
        ch.wantLod = -1; ch.lod = -1;
      }
    }

    // ---------------------------------------------------------------- water
    const waterNormal = (() => {
      const S = 256, c = document.createElement('canvas'); c.width = c.height = S; const g = c.getContext('2d');
      const img = g.createImageData(S, S);
      const hgt = new Float32Array(S * S);
      for (let y = 0; y < S; y++) for (let x = 0; x < S; x++) {
        let v = 0;
        for (let o = 1; o <= 4; o++) { const f = o * 2 * Math.PI / S; v += Math.sin(x * f * (o % 2 ? 2 : 3) + y * f * (o % 3 ? 1 : 2) + o) / o; }
        hgt[y * S + x] = v;
      }
      for (let y = 0; y < S; y++) for (let x = 0; x < S; x++) {
        const dx = hgt[y * S + (x + 1) % S] - hgt[y * S + (x - 1 + S) % S], dy = hgt[((y + 1) % S) * S + x] - hgt[((y - 1 + S) % S) * S + x];
        const i = (y * S + x) * 4; img.data[i] = 128 - dx * 40; img.data[i + 1] = 128 - dy * 40; img.data[i + 2] = 255; img.data[i + 3] = 255;
      }
      g.putImageData(img, 0, 0);
      const t = new THREE.CanvasTexture(c); t.wrapS = t.wrapT = THREE.RepeatWrapping; t.repeat.set(420, 420); t.anisotropy = 8; return t;
    })();
    const water = new THREE.Mesh(new THREE.PlaneGeometry(6000, 6000), new THREE.MeshStandardMaterial({
      color: 0x16323c, roughness: 0.045, metalness: 0.0, envMapIntensity: 1.25, normalMap: waterNormal, normalScale: new THREE.Vector2(0.55, 0.55), transparent: true, opacity: 0.94,
    }));
    water.rotation.x = -Math.PI / 2; water.position.y = C.WATER_LEVEL; water.receiveShadow = true;
    water.visible = W.hasWater;
    scene.add(water);

    // ---------------------------------------------------------------- sky & lighting
    const skyUniforms = {
      uSunDir: { value: new THREE.Vector3(0.4, 0.6, 0.3).normalize() }, uTime: { value: 0 },
      uZenith: { value: new THREE.Color() }, uHorizon: { value: new THREE.Color() }, uGround: { value: new THREE.Color() },
      uSunCol: { value: new THREE.Color() }, uCloud: { value: 0.6 }, uNight: { value: 0 },
    };
    terrUniforms.uTime = skyUniforms.uTime;          // (terrain cloud shadows drift on the same clock)
    // richer noise for the sky: value-noise fbm with rotation between octaves (breaks up axis-aligned banding)
    const GLSL_SKY = `
float shash(vec2 p){ p = fract(p * vec2(123.34, 456.21)); p += dot(p, p + 45.32); return fract(p.x * p.y); }
float snoise(vec2 p){ vec2 i = floor(p), f = fract(p); vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(mix(shash(i), shash(i + vec2(1.0, 0.0)), u.x), mix(shash(i + vec2(0.0, 1.0)), shash(i + vec2(1.0, 1.0)), u.x), u.y); }
const mat2 SROT = mat2(1.6, 1.2, -1.2, 1.6);
float sfbm4(vec2 p){ float a = 0.5, s = 0.0; for (int i = 0; i < 4; i++) { s += a * snoise(p); p = SROT * p + 7.3; a *= 0.5; } return s; }
float sfbm5(vec2 p){ float a = 0.5, s = 0.0; for (int i = 0; i < 5; i++) { s += a * snoise(p); p = SROT * p + 7.3; a *= 0.5; } return s; }
`;
    const skyMat = new THREE.ShaderMaterial({
      uniforms: skyUniforms, side: THREE.BackSide, depthWrite: false, fog: false,
      vertexShader: 'varying vec3 vDir; void main(){ vDir = position; vec4 p = projectionMatrix * modelViewMatrix * vec4(position,1.0); gl_Position = p.xyww; }',
      fragmentShader: `uniform vec3 uSunDir, uZenith, uHorizon, uGround, uSunCol; uniform float uTime, uCloud, uNight; varying vec3 vDir;
${GLSL_SKY}
void main(){
  vec3 d = normalize(vDir); float h = d.y;
  float sd = max(dot(d, uSunDir), 0.0);
  float sunVis = 1.0 - uNight;
  // clear-sky gradient: richer zenith, luminous horizon, soft warm scattering towards the sun
  vec3 col = mix(uHorizon, uZenith, pow(max(h, 0.0), 0.42));
  float az = dot(normalize(d.xz + vec2(1e-5)), normalize(uSunDir.xz + vec2(1e-5)));
  float azWarm = pow(max(az * 0.5 + 0.5, 0.0), 3.0);
  float band = exp(-max(h, 0.0) * 5.0);
  col += uSunCol * band * (0.05 + 0.30 * azWarm) * sunVis;
  col += uSunCol * (pow(sd, 5.0) * 0.10 + pow(sd, 48.0) * 0.22 + pow(sd, 620.0) * 0.55) * sunVis;
  // sun disc (HDR so ACES rolls it off to white)
  col += uSunCol * smoothstep(0.99965, 0.99986, sd) * 26.0 * sunVis;
  // night: moon, stars, milky way
  if (uNight > 0.005) {
    float md = smoothstep(0.99955, 0.99984, sd);
    col += mix(vec3(0.82, 0.88, 1.0), uSunCol, 0.35) * (md * 2.4 + pow(sd, 240.0) * 0.30 + pow(sd, 18.0) * 0.05) * uNight;
    if (h > 0.0) {
      vec2 sp = d.xz / (h + 0.34) * 235.0;
      vec2 ci = floor(sp), cf = fract(sp) - 0.5;
      float r = shash(ci + 3.7);
      float br = fract(r * 37.13);
      float star = step(0.9945, r) * smoothstep(0.09 + 0.09 * br, 0.0, length(cf));
      float tw = 0.75 + 0.25 * sin(uTime * (1.5 + br * 3.0) + r * 51.0);
      col += vec3(0.82, 0.88, 1.0) * star * (0.5 + 1.8 * br) * tw * uNight * smoothstep(0.0, 0.16, h);
      float mw = smoothstep(0.52, 0.88, sfbm4(vec2(d.x * 2.3 + d.y * 2.0, d.z * 2.3 - d.y * 1.4) + 4.7));
      col += vec3(0.10, 0.13, 0.22) * mw * 0.55 * uNight * smoothstep(0.03, 0.35, h);
    }
  }
  // cloud decks: a high streaky cirrus veil above a domain-warped cumulus layer, lit from the sun
  if (h > 0.004) {
    float fade = smoothstep(0.004, 0.15, h);
    vec2 p = d.xz / (h + 0.16);
    vec2 q1 = p * 0.62 + vec2(uTime * 0.0042, uTime * 0.0016);
    float w1 = sfbm4(q1 * 0.8 + 3.1);
    float c1 = sfbm4(vec2(q1.x * 1.7 + w1 * 2.2, q1.y * 0.5 + w1 * 1.1) + 12.0);
    c1 = smoothstep(0.48, 0.86, c1) * (0.25 + 0.40 * uCloud);
    vec2 q2 = p * 1.05 + vec2(uTime * 0.0085, uTime * 0.0032);
    vec2 w2 = vec2(sfbm4(q2 * 1.05 + 1.7), sfbm4(q2 * 1.05 + 8.3)) - 0.5;
    float base = sfbm5(q2 + w2 * 0.9);
    float cover = mix(0.66, 0.40, clamp(uCloud, 0.0, 1.0));
    float dens = smoothstep(cover, cover + 0.20, base);
    vec2 sdir = normalize(uSunDir.xz + vec2(1e-4)) * 0.16;
    float baseL = sfbm4(q2 + w2 * 0.9 + sdir);
    float lit = clamp(0.55 + (base - baseL) * 3.5 + (base - cover) * 1.4, 0.0, 1.0);
    lit = mix(lit, 1.0, smoothstep(0.55, 0.95, sd) * 0.5);
    float silver = pow(sd, 12.0) * (1.0 - dens * 0.35);
    vec3 cloudShade = mix(uHorizon * 0.60, uZenith * 0.85, 0.25);
    vec3 cloudLit = mix(vec3(1.0), uSunCol, 0.45) * 1.22;
    vec3 cc = mix(cloudShade, cloudLit, lit);
    cc = mix(cc, uSunCol * 1.25, silver * 0.55 * sunVis);
    cc *= 1.0 - uNight * 0.88;
    cc += uSunCol * (pow(sd, 9.0) * 0.30) * sunVis;
    float aC = clamp(dens * 0.88 * fade, 0.0, 1.0);
    col = mix(col, cc, aC);
    // high wispy streaks (soft, lit edges)
    vec3 wc = mix(uHorizon, vec3(1.05), 0.62) * (1.0 - uNight * 0.92) + uSunCol * pow(sd, 5.0) * 0.34 * sunVis;
    col = mix(col, wc, c1 * fade * 0.62);
  }
  col = mix(col, uGround, smoothstep(0.0, -0.11, h));
  // tiny dither to kill 8-bit banding in the gradient
  col += (shash(gl_FragCoord.xy) - 0.5) / 255.0;
  gl_FragColor = vec4(max(col, 0.0), 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}`,
    });
    const sky = new THREE.Mesh(new THREE.SphereGeometry(4500, 48, 24), skyMat);
    sky.frustumCulled = false; sky.renderOrder = -1;
    scene.add(sky);

    // ---------------------------------------------------------------- distant ranges: two rings of real ridged peaks that
    // follow the camera at ~2.4 km and ~3.5 km (well past the streamed terrain), so every horizon has an alpine backdrop.
    // Shaded with the preset's sun and mixed into the fog colour by height - fully hazed at the foot, clearing towards
    // the summits with snow caps above each range's snow line.
    const bdShared = {
      uSunDir: skyUniforms.uSunDir, uHaze: { value: new THREE.Color(0.55, 0.69, 0.88) }, uSunCol: { value: new THREE.Color(1, 0.93, 0.8) },
      uAmb: { value: new THREE.Color(0.30, 0.38, 0.52) }, uSunI: { value: 1.15 }, uNight: { value: 0 },
    };
    const ranges = [];
    function makeRange(o) {
      const NA = 240, NR = 16, cols = NA + 1, rows = NR + 1, pos = new Float32Array(cols * rows * 3), idx = [];
      const h2 = (x, y) => { let h = Math.imul(x | 0, 374761393) + Math.imul(y | 0, 668265263); h = Math.imul(h ^ (h >>> 13), 1274126177); return ((h ^ (h >>> 16)) >>> 0) / 4294967296; };
      const vn = (x, y) => { const ix = Math.floor(x), iy = Math.floor(y), fx = x - ix, fy = y - iy, ux = fx * fx * (3 - 2 * fx), uy = fy * fy * (3 - 2 * fy);
        return h2(ix, iy) * (1 - ux) * (1 - uy) + h2(ix + 1, iy) * ux * (1 - uy) + h2(ix, iy + 1) * (1 - ux) * uy + h2(ix + 1, iy + 1) * ux * uy; };
      const ridge = (x, y, oct) => { let s = 0, a = 1, f = 1, nn = 0; for (let k = 0; k < oct; k++) { let v = 1 - Math.abs(vn(x * f, y * f) * 2 - 1); v *= v; s += v * a; nn += a; a *= 0.5; f *= 2.07; x += 13.7; y -= 7.3; } return s / nn; };
      for (let i = 0; i < cols; i++) {
        const a = i / NA * Math.PI * 2, cx = Math.cos(a), sx = Math.sin(a);
        // regional massifs: some arcs carry big ranges, others dip to low passes
        const massif = 0.52 + 0.48 * ridge(cx * 1.15 + o.seed + 4.2, sx * 1.15 - o.seed, 3);
        for (let j = 0; j < rows; j++) {
          const t = j / NR, k = (i * rows + j) * 3;
          // profile across the range: steep face rising to a crest about 45% back, long tail behind
          const prof = t < 0.45 ? Math.pow(Math.sin(Math.PI * 0.5 * t / 0.45), 0.85) : Math.pow(Math.cos(Math.PI * 0.5 * (t - 0.45) / 0.55), 1.35);
          // sample noise on an annulus of growing radius across the range: seamless round the ring, spurs winding inwards
          const rad = o.rad + t * 1.5, F = o.freq || 1.85;
          let r1 = ridge(cx * rad * F + o.seed, sx * rad * F - o.seed * 1.7, 5);
          const crag = ridge(cx * (rad * 2.6 + 9) - o.seed, sx * (rad * 2.6 + 9) + o.seed, 3);
          const hgt = (0.20 + 0.80 * r1) * (0.84 + 0.30 * crag) * prof * massif * o.h;
          pos[k] = cx * (o.R + (t - 0.5) * o.W); pos[k + 1] = o.base + hgt; pos[k + 2] = sx * (o.R + (t - 0.5) * o.W);
        }
      }
      for (let i = 0; i < NA; i++) for (let j = 0; j < NR; j++) { const a = i * rows + j, b = a + 1, c = a + rows, d = c + 1; idx.push(a, c, b, b, c, d); }
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.BufferAttribute(pos, 3)); geo.setIndex(idx); geo.computeVertexNormals();
      const mat = new THREE.ShaderMaterial({
        uniforms: Object.assign({}, bdShared, {
          uHazeAmt: { value: o.hazeAmt }, uHazeH: { value: o.hazeH }, uSnowLine: { value: o.snowLine },
          uRock: { value: new THREE.Color(0.30, 0.295, 0.31) }, uSnow: { value: new THREE.Color(0.92, 0.94, 0.98) },
        }),
        side: THREE.DoubleSide, fog: false,
        vertexShader: `varying vec3 vWorld; varying vec3 vN;
void main(){ vWorld = (modelMatrix * vec4(position, 1.0)).xyz; vN = mat3(modelMatrix) * normal; gl_Position = projectionMatrix * viewMatrix * vec4(vWorld, 1.0); }`,
        fragmentShader: `uniform vec3 uSunDir, uHaze, uSunCol, uAmb, uRock, uSnow; uniform float uSunI, uHazeAmt, uHazeH, uSnowLine, uNight;
varying vec3 vWorld; varying vec3 vN;
${GLSL_NOISE}
void main() {
  vec3 n = normalize(vN);
  if (dot(n, normalize(vWorld - cameraPosition)) > 0.0) n = -n;
  float h = vWorld.y;
  // rock: faint sedimentary bedding + broad weathering, shaded mainly by the range's own relief
  float band = 0.91 + 0.13 * sin(h * 0.062 + vWorld.x * 0.0021 + vWorld.z * 0.0027 + vnoise(vWorld.xz * 0.0012) * 5.0);
  vec3 rock = uRock * band * (0.86 + 0.28 * vnoise(vWorld.xz * 0.0031 + 3.0));
  // snow above the snow line, sliding off the steepest faces, ragged edge
  float sl = uSnowLine + (vnoise(vWorld.xz * 0.0018) - 0.5) * 180.0 + (vnoise(vWorld.xz * 0.007) - 0.5) * 60.0;
  float snowM = smoothstep(sl, sl + 120.0, h) * (1.0 - smoothstep(0.34, 0.80, 1.0 - n.y) * 0.55);
  vec3 alb = mix(rock, uSnow, snowM);
  float ndl = max(dot(n, uSunDir), 0.0);
  float rim = max(dot(normalize(vec3(n.x * 0.55, 0.35, n.z * 0.55) + uSunDir * 0.25), uSunDir), 0.0);
  vec3 lit = alb * (uAmb * (0.55 + 0.45 * (0.5 + 0.5 * n.y)) + uSunCol * uSunI * (ndl * 0.94 + rim * 0.16));
  // aerial perspective: 100% haze at the foot, settling to uHazeAmt at the summits
  float haze = 1.0 - (1.0 - uHazeAmt) * smoothstep(0.0, uHazeH, h);
  vec3 col = mix(lit, uHaze, clamp(haze, 0.0, 1.0));
  gl_FragColor = vec4(col, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}`,
      });
      const m = new THREE.Mesh(geo, mat); m.frustumCulled = false; m.renderOrder = 0; m.matrixAutoUpdate = true;
      m.userData.mat = mat; ranges.push(m);
      return m;
    }
    const backdrop = new THREE.Group(); backdrop.name = 'backdrop';
    backdrop.add(makeRange({ R: 2380, W: 1000, h: 620, base: -90, rad: 2.15, seed: 3.7, hazeAmt: 0.23, hazeH: 270, snowLine: 360 }));
    backdrop.add(makeRange({ R: 3480, W: 1500, h: 1080, base: -110, rad: 2.55, seed: 11.3, hazeAmt: 0.34, hazeH: 470, snowLine: 690 }));
    scene.add(backdrop);

    const sun = new THREE.DirectionalLight(0xffffff, 3);
    sun.castShadow = q.shadows;
    sun.shadow.mapSize.set(2048, 2048);
    const sc = sun.shadow.camera; sc.left = -55; sc.right = 55; sc.top = 55; sc.bottom = -55; sc.near = 1; sc.far = 500;
    sun.shadow.bias = -0.0004; sun.shadow.normalBias = 0.05;
    scene.add(sun); scene.add(sun.target);
    const hemi = new THREE.HemisphereLight(0x9ec5ff, 0x4a4032, 0.6);
    scene.add(hemi);
    scene.fog = new THREE.Fog(0xb8c8d8, 300, 1650);

    const PRESETS = {
      day: { elev: 39, az: 38, sun: [1.0, 0.935, 0.80], sunI: 3.7, zen: [0.050, 0.195, 0.55], hor: [0.52, 0.70, 0.93], gnd: [0.22, 0.25, 0.28], hemiI: 0.42, hs: 0xa4c4ff, hg: 0x4a4234, fog: [0.55, 0.69, 0.88], night: 0, cloud: 0.55, env: 0.62, exposure: 1.0 },
      sunset: { elev: 8, az: 296, sun: [1.0, 0.53, 0.25], sunI: 3.3, zen: [0.042, 0.080, 0.29], hor: [1.0, 0.52, 0.24], gnd: [0.20, 0.14, 0.11], hemiI: 0.30, hs: 0xffa668, hg: 0x3a2820, fog: [0.63, 0.43, 0.32], night: 0, cloud: 0.60, env: 0.64, exposure: 1.0 },
      night: { elev: 40, az: 220, sun: [0.62, 0.72, 1.0], sunI: 0.58, zen: [0.004, 0.008, 0.026], hor: [0.020, 0.034, 0.072], gnd: [0.010, 0.012, 0.018], hemiI: 0.30, hs: 0x4a60a0, hg: 0x10141c, fog: [0.022, 0.032, 0.064], night: 1, cloud: 0.40, env: 0.20, exposure: 1.25 },
    };
    let preset = 'day';
    const sunDir = new THREE.Vector3();
    function setTime(name, renderer) {
      const p = PRESETS[name] || PRESETS.day; preset = name;
      const el = p.elev * Math.PI / 180, az = p.az * Math.PI / 180;
      sunDir.set(Math.cos(el) * Math.sin(az), Math.sin(el), Math.cos(el) * Math.cos(az)).normalize();
      skyUniforms.uSunDir.value.copy(sunDir);
      skyUniforms.uZenith.value.setRGB(...p.zen); skyUniforms.uHorizon.value.setRGB(...p.hor); skyUniforms.uGround.value.setRGB(...p.gnd);
      skyUniforms.uSunCol.value.setRGB(...p.sun); skyUniforms.uCloud.value = p.cloud; skyUniforms.uNight.value = p.night;
      sun.color.setRGB(...p.sun); sun.intensity = p.sunI;
      hemi.color.setHex(p.hs); hemi.groundColor.setHex(p.hg); hemi.intensity = p.hemiI;
      scene.fog.color.setRGB(...p.fog);
      if (DUNEMAP && !p.night) {
        hemi.groundColor.setHex(name === 'sunset' ? 0x7a4a2a : 0x8a6a42);
        scene.fog.color.lerp(new THREE.Color(0.8, 0.7, 0.56), 0.3);
        skyUniforms.uHorizon.value.lerp(new THREE.Color(0.9, 0.82, 0.7), 0.3);
        skyUniforms.uCloud.value = p.cloud * 0.35;
      }
      // water: deep teal by day, picking up the sunset glow, near-black under the moon with the sky mirrored in it
      water.material.color.setRGB(...(p.night ? [0.010, 0.017, 0.032] : name === 'sunset' ? [0.085, 0.062, 0.068] : [0.030, 0.090, 0.115]));
      water.material.envMapIntensity = p.night ? 0.55 : name === 'sunset' ? 1.05 : 1.25;
      // distant ranges: lit by the same sun, hazed into the fog colour (the far ring paler than the near)
      bdShared.uHaze.value.copy(scene.fog.color);
      bdShared.uSunCol.value.setRGB(...p.sun);
      bdShared.uSunI.value = p.night ? 0.55 : name === 'sunset' ? 1.22 : 1.02;
      bdShared.uAmb.value.setRGB(...(p.night ? [0.060, 0.085, 0.160] : name === 'sunset' ? [0.28, 0.20, 0.27] : [0.24, 0.32, 0.46]));
      const nightT = p.night ? 1 : 0;
      for (const rg of ranges) {
        rg.userData.mat.uniforms.uRock.value.setRGB(...(nightT ? [0.14, 0.17, 0.26] : [0.22, 0.22, 0.245]));
        rg.userData.mat.uniforms.uSnow.value.setRGB(...(nightT ? [0.55, 0.64, 0.82] : [0.80, 0.84, 0.92]));
      }
      // All Road street lights come on at dusk
      terrUniforms.uLamp.value = p.night ? 1 : name === 'sunset' ? 0.3 : 0;
      lampLensMat.emissiveIntensity = p.night ? 6 : name === 'sunset' ? 2 : 0;
      // the stadium at night: the floodlights take over from the moon (cool white, from high up, with shadows)
      if (arena) {
        arena.floodM.emissiveIntensity = p.night ? 9 : name === 'sunset' ? 3 : 1.2;
        if (p.night) { sun.color.setRGB(0.93, 0.96, 1.0); sun.intensity = 2.4; hemi.color.setHex(0x8fa0c0); hemi.groundColor.setHex(0x3a3028); hemi.intensity = 0.45; }
        else if (name === 'sunset') { sun.intensity += 0.4; hemi.intensity += 0.1; }
      }
      if (renderer) {
        renderer.toneMappingExposure = p.exposure;
        const pm = new THREE.PMREMGenerator(renderer);
        const envScene = new THREE.Scene();
        const s2 = new THREE.Mesh(new THREE.SphereGeometry(100, 32, 16), skyMat);
        envScene.add(s2);
        const g2 = new THREE.Mesh(new THREE.PlaneGeometry(400, 400), new THREE.MeshBasicMaterial({ color: new THREE.Color(...p.gnd).multiplyScalar(0.6) }));
        g2.rotation.x = -Math.PI / 2; g2.position.y = -2; envScene.add(g2);
        if (scene.environment) scene.environment.dispose();
        scene.environment = pm.fromScene(envScene, 0.02).texture;
        scene.environmentIntensity = p.env;
        pm.dispose();
      }
      return p;
    }
    const _tv = new THREE.Vector3();
    // ---------------------------------------------------------------- the BMX track (Unicycle Racing): the track's own fine
    // mesh - red clay, packed darker down the middle where everyone rides, tyre lines, white chalk down both edges - laid
    // on worldgen's exact surface (what the tyre rolls on); the start gate on the hill (eight numbered lanes, a plate that
    // drops at GO), START over it, flags round the hill's top
    const gate = { mesh: null, a: 0, want: 0 };
    function uniVenue(tg, dark) {
      const T = W.track, hw = T.W / 2, ex = 1.4, half = hw + ex, nl = Math.max(12, Math.round(2 * half / 0.35)), ds = 0.5, ns = Math.ceil(T.L / ds);
      const c = document.createElement('canvas'); c.width = 256; c.height = 512; const g = c.getContext('2d');
      g.fillStyle = '#a4502e'; g.fillRect(0, 0, 256, 512);
      for (let i = 0; i < 2600; i++) { const v = Math.random(); g.fillStyle = v < 0.5 ? 'rgba(80,30,14,0.18)' : 'rgba(214,140,96,0.16)'; g.fillRect(Math.random() * 256, Math.random() * 512, 2 + Math.random() * 5, 2 + Math.random() * 5); }
      const u0 = ex / (2 * half) * 256, u1 = 256 - u0;
      // (packed darker down the middle; tyre lines wandering along it)
      const grd = g.createLinearGradient(u0, 0, u1, 0); grd.addColorStop(0, 'rgba(60,20,8,0)'); grd.addColorStop(0.5, 'rgba(60,20,8,0.28)'); grd.addColorStop(1, 'rgba(60,20,8,0)');
      g.fillStyle = grd; g.fillRect(u0, 0, u1 - u0, 512);
      g.strokeStyle = 'rgba(55,18,8,0.35)'; g.lineWidth = 1.5;
      for (let k = 0; k < 9; k++) { g.beginPath(); let x = u0 + 10 + Math.random() * (u1 - u0 - 20); g.moveTo(x, 0); for (let y = 0; y <= 512; y += 32) { x += (Math.random() - 0.5) * 3; g.lineTo(x, y); } g.stroke(); }
      // (the mounds either side of the edges: drier, lighter clay)
      g.fillStyle = 'rgba(200,120,80,0.22)'; g.fillRect(0, 0, u0, 512); g.fillRect(u1, 0, 256 - u1, 512);
      // (white chalk down both edges, worn in places)
      for (const u of [u0, u1]) for (let y = 0; y < 512; y += 4) { g.fillStyle = 'rgba(240,236,226,' + (0.55 + Math.random() * 0.4).toFixed(2) + ')'; g.fillRect(u - 1.6, y, 3.2, 4); }
      const tex = new THREE.CanvasTexture(c); tex.colorSpace = THREE.SRGBColorSpace; tex.wrapT = THREE.RepeatWrapping; tex.anisotropy = 8;
      const pos = new Float32Array((ns + 1) * (nl + 1) * 3), uv = new Float32Array((ns + 1) * (nl + 1) * 2), idx = [], p = {};
      for (let i = 0; i <= ns; i++) {
        W.trackPoint(Math.min(T.L, i * ds), p);
        for (let j = 0; j <= nl; j++) {
          const lat = -half + 2 * half * j / nl, x = p.x - p.tz * lat, z = p.z + p.tx * lat, k = i * (nl + 1) + j;
          pos[k * 3] = x; pos[k * 3 + 1] = W.uniHeight(x, z) + 0.012; pos[k * 3 + 2] = z;
          uv[k * 2] = j / nl; uv[k * 2 + 1] = i * ds / 8;
        }
      }
      for (let i = 0; i < ns; i++) for (let j = 0; j < nl; j++) { const a = i * (nl + 1) + j, b = a + 1, cc = a + nl + 1, d = cc + 1; idx.push(a, cc, b, b, cc, d); }
      const geo = new THREE.BufferGeometry(); geo.setAttribute('position', new THREE.BufferAttribute(pos, 3)); geo.setAttribute('uv', new THREE.BufferAttribute(uv, 2)); geo.setIndex(idx); geo.computeVertexNormals();
      if (geo.attributes.normal.getY(Math.floor(nl / 2)) < 0) { for (let k = 0; k < idx.length; k += 3) { const t = idx[k + 1]; idx[k + 1] = idx[k + 2]; idx[k + 2] = t; } geo.setIndex(idx); geo.computeVertexNormals(); }
      const track = new THREE.Mesh(geo, new THREE.MeshStandardMaterial({ map: tex, roughness: 0.95 })); track.receiveShadow = true; tg.add(track);
      // the start gate: two posts, the plate across the track hinged at its foot (eight lanes, numbered), START over it
      W.trackPoint(0, p);
      const gy = W.uniHeight(p.x, p.z), rot = Math.atan2(-p.tx, -p.tz), gg = new THREE.Group(); gg.position.set(p.x, gy, p.z); gg.rotation.y = rot; tg.add(gg);
      const lc = document.createElement('canvas'); lc.width = 512; lc.height = 64; const lg = lc.getContext('2d');
      const lcol = ['#d22', '#26c', '#eb2', '#2a2', '#e70', '#a3c', '#2bb', '#eee'];
      for (let k = 0; k < 8; k++) { lg.fillStyle = lcol[k]; lg.fillRect(k * 64, 0, 64, 64); lg.fillStyle = k === 2 || k === 7 ? '#111' : '#fff'; lg.font = 'bold 44px Arial'; lg.textAlign = 'center'; lg.textBaseline = 'middle'; lg.fillText(String(k + 1), k * 64 + 32, 34); }
      const lt = new THREE.CanvasTexture(lc); lt.colorSpace = THREE.SRGBColorSpace;
      const plate = new THREE.Mesh(new THREE.BoxGeometry(T.W - 0.2, 0.6, 0.05).translate(0, 0.3, 0), [dark, dark, dark, dark, new THREE.MeshStandardMaterial({ map: lt, roughness: 0.6 }), new THREE.MeshStandardMaterial({ map: lt, roughness: 0.6 })]);
      plate.rotation.order = 'YXZ'; plate.castShadow = true; gg.add(plate); gate.mesh = plate;
      for (const sx of [-1, 1]) { const post = new THREE.Mesh(new THREE.BoxGeometry(0.12, 2.6, 0.12), dark); post.position.set(sx * (hw + 0.35), 1.3, 0.2); post.castShadow = true; gg.add(post); }
      const bc = document.createElement('canvas'); bc.width = 1024; bc.height = 96; const bg = bc.getContext('2d');
      bg.fillStyle = '#c4161c'; bg.fillRect(0, 0, 1024, 96); bg.fillStyle = '#fff'; bg.font = 'italic 900 54px Impact, "Arial Black", Arial'; bg.textAlign = 'center'; bg.textBaseline = 'middle'; bg.fillText('START  ·  UNICYCLE RACING  ·  FINISH', 512, 50);
      const bt = new THREE.CanvasTexture(bc); bt.colorSpace = THREE.SRGBColorSpace; const bm = new THREE.MeshStandardMaterial({ map: bt, roughness: 0.7 });
      const bar = new THREE.Mesh(new THREE.BoxGeometry(T.W + 0.9, 0.7, 0.08), [dark, dark, dark, dark, bm, bm]); bar.position.set(0, 2.45, 0.2); bar.castShadow = true; gg.add(bar);
      // (the start line, chalked across)
      const sl = new THREE.Mesh(new THREE.PlaneGeometry(T.W, 0.14), new THREE.MeshStandardMaterial({ color: 0xf0ece2, roughness: 0.8, polygonOffset: true, polygonOffsetFactor: -3, polygonOffsetUnits: -3 }));
      sl.rotation.x = -Math.PI / 2; sl.position.set(0, 0.03, -0.12); gg.add(sl);
      // (flags round the top of the hill)
      const fm = [0xd22020, 0xf2c200, 0x2050c8, 0x20a040].map((cl) => new THREE.MeshStandardMaterial({ color: cl, roughness: 0.7, side: THREE.DoubleSide }));
      for (let k = 0; k < 6; k++) {
        W.trackPoint(-2 - k * 3.2, p);
        for (const sx of [-1, 1]) {
          const x = p.x - p.tz * sx * (hw + 1.0), z = p.z + p.tx * sx * (hw + 1.0), y = W.uniHeight(x, z);
          const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.03, 0.03, 4.2, 6), dark); pole.position.set(x, y + 2.1, z); tg.add(pole);
          const fl = new THREE.Mesh(new THREE.PlaneGeometry(0.9, 0.6), fm[(k + (sx > 0 ? 1 : 0)) % 4]); fl.position.set(x + 0.46, y + 3.85, z); tg.add(fl);
        }
      }
    }
    // (the gate: 0 up, 1 down - it swings over in a third of a second)
    function uniGate(open) { gate.want = open ? 1 : 0; if (!open) gate.a = 0; }
    function frame(dt, camera, focus) {
      skyUniforms.uTime.value += dt;
      if (gate.mesh && gate.a !== gate.want) { gate.a = gate.want > gate.a ? Math.min(1, gate.a + dt * 3) : 0; gate.mesh.rotation.x = -gate.a * gate.a * 1.45; }
      sky.position.copy(camera.position);
      backdrop.position.set(camera.position.x, 0, camera.position.z);
      water.position.x = Math.round(camera.position.x / 50) * 50; water.position.z = Math.round(camera.position.z / 50) * 50;
      waterNormal.offset.x += dt * 0.01; waterNormal.offset.y += dt * 0.006;
      // shadow camera follows the car, snapped to texels
      const texel = (sc.right - sc.left) / sun.shadow.mapSize.x;
      _tv.copy(focus);
      _tv.x = Math.round(_tv.x / texel) * texel; _tv.z = Math.round(_tv.z / texel) * texel;
      sun.target.position.copy(_tv);
      sun.position.copy(_tv).addScaledVector(sunDir, 200);
    }
    function setQuality(o) {
      Object.assign(q, o);
      sun.castShadow = q.shadows;
      scene.fog.far = Math.max(600, q.viewDist - 30);
      scene.fog.near = Math.min(420, q.viewDist * 0.25);
    }
    setQuality({});

    // ---------------------------------------------------------------- drag strip decor (built once near the start)
    let drag = null;
    if (W.map === 'drag' || W.map === 'dirtdrag') {
      const dg = new THREE.Group(); scene.add(dg);
      const dark = new THREE.MeshStandardMaterial({ color: 0x1a1a1c, roughness: 0.6, metalness: 0.4 });
      const concrete = new THREE.MeshStandardMaterial({ color: 0x8d8b86, roughness: 0.95 });
      // Christmas tree between the lanes, 6 m past the start line, facing the cars
      const tree = new THREE.Group(); tree.position.set(0, 0, -6); dg.add(tree);
      const tm = (geo, mat, x, y, z) => { const m = new THREE.Mesh(geo, mat); m.position.set(x, y, z); m.castShadow = true; tree.add(m); return m; };
      tm(new THREE.CylinderGeometry(0.09, 0.12, 1.6, 10), dark, 0, 0.8, 0);
      tm(new THREE.BoxGeometry(0.62, 2.1, 0.22), dark, 0, 2.6, 0);
      const bulb = (col) => new THREE.MeshStandardMaterial({ color: 0x151515, emissive: col, emissiveIntensity: 0, roughness: 0.3 });
      const L = { pre: [], stage: [], amber: [], green: [], red: [] };
      for (const sx of [-1, 1]) {
        const x = sx * 0.16;
        const add = (key, y, r, col) => { const mat = bulb(col); const m = tm(new THREE.CylinderGeometry(r, r, 0.06, 20), mat, x, y, 0.12); m.rotation.x = Math.PI / 2; L[key].push({ mat, side: sx }); };
        add('pre', 3.5, 0.045, 0xfff2c0); add('pre', 3.5, 0.045, 0xfff2c0);
        add('stage', 3.36, 0.045, 0xfff2c0);
        add('amber', 3.12, 0.085, 0xffa400); add('amber', 2.9, 0.085, 0xffa400); add('amber', 2.68, 0.085, 0xffa400);
        add('green', 2.42, 0.085, 0x20ff40); add('red', 2.16, 0.085, 0xff1a10);
      }
      // scoreboard at the finish line (right side), faces the approaching cars
      const sbC = document.createElement('canvas'); sbC.width = 512; sbC.height = 256;
      const sbT = new THREE.CanvasTexture(sbC); sbT.colorSpace = THREE.SRGBColorSpace;
      const sb = new THREE.Group(); sb.position.set(16, 0, -402.336); dg.add(sb);
      const sbPost = new THREE.Mesh(new THREE.BoxGeometry(0.4, 6, 0.4), dark); sbPost.position.y = 3; sb.add(sbPost);
      const sbFace = new THREE.Mesh(new THREE.PlaneGeometry(7, 3.5), new THREE.MeshBasicMaterial({ map: sbT, toneMapped: false })); sbFace.position.set(0, 6.8, 0.25); sb.add(sbFace);
      const sbBox = new THREE.Mesh(new THREE.BoxGeometry(7.3, 3.8, 0.4), dark); sbBox.position.set(0, 6.8, 0); sb.add(sbBox);
      function drawBoard(et, mph, rt) {
        const g = sbC.getContext('2d');
        g.fillStyle = '#050505'; g.fillRect(0, 0, 512, 256);
        g.font = 'bold 30px Arial'; g.fillStyle = '#888'; g.textAlign = 'left'; g.fillText('ET', 24, 70); g.fillText('MPH', 24, 170);
        g.font = 'bold 86px "Courier New", monospace'; g.fillStyle = '#ffb000'; g.textAlign = 'right';
        g.fillText(et !== undefined ? et.toFixed(3) : '-.---', 490, 92);
        g.fillText(mph !== undefined ? mph.toFixed(2) : '---.--', 490, 196);
        g.font = 'bold 26px Arial'; g.fillStyle = '#e33'; g.textAlign = 'left'; g.fillText(rt !== undefined ? 'R/T ' + rt.toFixed(3) : '', 24, 236);
        sbT.needsUpdate = true;
      }
      drawBoard();
      // grandstands (left side) and the start tower
      const crowdC = document.createElement('canvas'); crowdC.width = 256; crowdC.height = 64;
      { const g = crowdC.getContext('2d'); g.fillStyle = '#555'; g.fillRect(0, 0, 256, 64); const cols = ['#c33', '#36c', '#eee', '#222', '#eb3', '#3a3', '#a5c', '#f80'];
        for (let i = 0; i < 700; i++) { g.fillStyle = cols[i % cols.length]; g.fillRect(Math.random() * 256, Math.random() * 64, 3, 5); } }
      const crowdT = new THREE.CanvasTexture(crowdC); crowdT.colorSpace = THREE.SRGBColorSpace; crowdT.wrapS = THREE.RepeatWrapping; crowdT.repeat.set(12, 1);
      const crowdM = new THREE.MeshStandardMaterial({ map: crowdT, roughness: 0.95 });
      for (let k = 0; k < 7; k++) {
        const step = new THREE.Mesh(new THREE.BoxGeometry(3.2, 0.6 + k * 0.6, 150), k % 2 ? concrete : concrete);
        step.position.set(-17 - k * 1.6, (0.6 + k * 0.6) / 2, -45); step.castShadow = true; step.receiveShadow = true; dg.add(step);
        const people = new THREE.Mesh(new THREE.PlaneGeometry(150, 0.55), crowdM);
        people.rotation.y = Math.PI / 2; people.position.set(-15.45 - k * 1.6, 0.6 + k * 0.6 + 0.25, -45); dg.add(people);
      }
      const roof = new THREE.Mesh(new THREE.BoxGeometry(14, 0.3, 152), dark); roof.position.set(-23.5, 8.2, -45); roof.castShadow = true; dg.add(roof);
      for (let k = 0; k < 6; k++) { const col = new THREE.Mesh(new THREE.BoxGeometry(0.3, 8.2, 0.3), dark); col.position.set(-29.5, 4.1, -115 + k * 28); dg.add(col); }
      const tower = new THREE.Mesh(new THREE.BoxGeometry(5, 9, 5), concrete); tower.position.set(-14.5, 4.5, 6); tower.castShadow = true; dg.add(tower);
      const towerGlass = new THREE.Mesh(new THREE.BoxGeometry(5.2, 1.6, 5.2), new THREE.MeshStandardMaterial({ color: 0x223344, roughness: 0.1, metalness: 0.5 })); towerGlass.position.set(-14.5, 8.2, 6); dg.add(towerGlass);
      drag = {
        // state: { pre: bool, stage: bool, amber: bool, green: bool, red: bool } for the lane side (+1 right / -1 left)
        setTree(side, st) {
          for (const k of Object.keys(L)) for (const b of L[k]) if (b.side === side) b.mat.emissiveIntensity = st[k] ? (k === 'pre' || k === 'stage' ? 3 : 5) : 0;
        },
        setBoard: drawBoard,
      };
    }

    // ---------------------------------------------------------------- mower track (built once): straw bales round both
    // edges of the oval, the start / finish arch over the front straight, bleachers beyond it
    if (W.map === 'mowtrack') {
      const M = W.MOWT, mg = new THREE.Group(); scene.add(mg);
      const strawC = document.createElement('canvas'); strawC.width = 128; strawC.height = 64;
      { const g = strawC.getContext('2d'); g.fillStyle = '#c29a45'; g.fillRect(0, 0, 128, 64);
        for (let i = 0; i < 420; i++) { g.strokeStyle = Math.random() < 0.5 ? 'rgba(236,205,120,0.7)' : 'rgba(120,88,34,0.5)'; g.lineWidth = 1; const x = Math.random() * 128, y = Math.random() * 64; g.beginPath(); g.moveTo(x, y); g.lineTo(x + 6 + Math.random() * 14, y + (Math.random() - 0.5) * 3); g.stroke(); }
        g.fillStyle = 'rgba(40,30,20,0.8)'; g.fillRect(34, 0, 3, 64); g.fillRect(90, 0, 3, 64); }
      const strawT = new THREE.CanvasTexture(strawC); strawT.colorSpace = THREE.SRGBColorSpace;
      const baleMat = new THREE.MeshStandardMaterial({ map: strawT, roughness: 0.95 });
      const bales = W.mowtrackBales();
      const im = new THREE.InstancedMesh(new THREE.BoxGeometry(1.18, 0.46, 0.48), baleMat, bales.length);
      im.castShadow = true; im.receiveShadow = true;
      const m4 = new THREE.Matrix4(), q = new THREE.Quaternion(), e = new THREE.Euler(), pv = new THREE.Vector3(), one = new THREE.Vector3(1, 1, 1);
      bales.forEach((b, i) => {
        const j = W.hash01(i, 7, 91) - 0.5;
        e.set(0, b.rot + Math.PI / 2 + j * 0.08, 0); q.setFromEuler(e); pv.set(b.x, 0.23, b.z); m4.compose(pv, q, one); im.setMatrixAt(i, m4);
      });
      mg.add(im);
      // start / finish arch: two legs either side of the front straight and a checkered banner across
      const dark = new THREE.MeshStandardMaterial({ color: 0x1b1c1f, roughness: 0.5, metalness: 0.5 });
      const xa = M.R - M.W / 2 - 1.3, xb = M.R + M.W / 2 + 1.3;
      for (const x of [xa, xb]) { const leg = new THREE.Mesh(new THREE.CylinderGeometry(0.12, 0.14, 4.4, 12), dark); leg.position.set(x, 2.2, 0); leg.castShadow = true; mg.add(leg); }
      const banC = document.createElement('canvas'); banC.width = 1024; banC.height = 96;
      { const g = banC.getContext('2d'); for (let k = 0; k < 64; k++) for (let r = 0; r < 2; r++) { g.fillStyle = (k + r) % 2 ? '#111' : '#f4f4f0'; g.fillRect(k * 16, r * 16, 16, 16); g.fillRect(k * 16, 64 + r * 16, 16, 16); }
        g.fillStyle = '#f4f4f0'; g.fillRect(0, 32, 1024, 32); g.fillStyle = '#111'; g.font = 'italic 900 30px Impact, "Arial Black", Arial'; g.textAlign = 'center'; g.textBaseline = 'middle';
        g.fillText('START  ·  FINISH  ·  HELLCAT DRIVE MOWER TRACK', 512, 49); }
      const banT = new THREE.CanvasTexture(banC); banT.colorSpace = THREE.SRGBColorSpace;
      const banner = new THREE.Mesh(new THREE.BoxGeometry(xb - xa + 0.4, 0.8, 0.06), [dark, dark, dark, dark, new THREE.MeshStandardMaterial({ map: banT, roughness: 0.7 }), new THREE.MeshStandardMaterial({ map: banT, roughness: 0.7 })]);
      banner.position.set((xa + xb) / 2, 4.0, 0); banner.castShadow = true; mg.add(banner);
      // bleachers beyond the outside of the front straight, climbing away from the track, a crowd on every row
      const ST = M.STANDS, concrete = new THREE.MeshStandardMaterial({ color: 0x8e8c87, roughness: 0.95 });
      const crowdC = document.createElement('canvas'); crowdC.width = 256; crowdC.height = 64;
      { const g = crowdC.getContext('2d'); g.fillStyle = '#6a6a6a'; g.fillRect(0, 0, 256, 64); const cols = ['#c33', '#36c', '#eee', '#222', '#eb3', '#3a3', '#a5c', '#f80'];
        for (let i = 0; i < 520; i++) { g.fillStyle = cols[i % cols.length]; g.fillRect(Math.random() * 256, 10 + Math.random() * 50, 3, 6); } }
      const crowdT = new THREE.CanvasTexture(crowdC); crowdT.colorSpace = THREE.SRGBColorSpace; crowdT.wrapS = THREE.RepeatWrapping; crowdT.repeat.set(6, 1);
      const crowdM = new THREE.MeshStandardMaterial({ map: crowdT, roughness: 0.95 });
      const len = ST.z1 - ST.z0, n = 5, dx = ST.d / n;
      for (let k = 0; k < n; k++) {
        const h = 0.45 * (k + 1), step = new THREE.Mesh(new THREE.BoxGeometry(dx, h, len), concrete);
        step.position.set(ST.x + dx * (k + 0.5), h / 2, (ST.z0 + ST.z1) / 2); step.castShadow = true; step.receiveShadow = true; mg.add(step);
        const people = new THREE.Mesh(new THREE.PlaneGeometry(len, 0.55), crowdM);
        people.rotation.y = -Math.PI / 2; people.position.set(ST.x + dx * (k + 0.5) - 0.05, h + 0.27, (ST.z0 + ST.z1) / 2); mg.add(people);
      }
      // a rail along the front of the stands
      const rail = new THREE.Mesh(new THREE.BoxGeometry(0.06, 0.06, len), dark); rail.position.set(ST.x - 0.2, 1.0, (ST.z0 + ST.z1) / 2); mg.add(rail);
      for (let k = 0; k <= 8; k++) { const post = new THREE.Mesh(new THREE.BoxGeometry(0.06, 1.0, 0.06), dark); post.position.set(ST.x - 0.2, 0.5, ST.z0 + k * len / 8); mg.add(post); }
    }

    // ---------------------------------------------------------------- the tracks (built once): straw bales, the start /
    // finish arch with a checkered line across the road under it, the mower course's bleachers
    if (TRK) {
      const TP = W.trackProps(), tg = new THREE.Group(); scene.add(tg);
      const gh = (x, z) => W.terrainHeight(x, z);
      const strawC = document.createElement('canvas'); strawC.width = 128; strawC.height = 64;
      { const g = strawC.getContext('2d'); g.fillStyle = '#c29a45'; g.fillRect(0, 0, 128, 64);
        for (let i = 0; i < 420; i++) { g.strokeStyle = Math.random() < 0.5 ? 'rgba(236,205,120,0.7)' : 'rgba(120,88,34,0.5)'; g.lineWidth = 1; const x = Math.random() * 128, y = Math.random() * 64; g.beginPath(); g.moveTo(x, y); g.lineTo(x + 6 + Math.random() * 14, y + (Math.random() - 0.5) * 3); g.stroke(); }
        g.fillStyle = 'rgba(40,30,20,0.8)'; g.fillRect(34, 0, 3, 64); g.fillRect(90, 0, 3, 64); }
      const strawT = new THREE.CanvasTexture(strawC); strawT.colorSpace = THREE.SRGBColorSpace;
      if (TP.bales.length) {
        const im = new THREE.InstancedMesh(new THREE.BoxGeometry(1.18, 0.46, 0.48), new THREE.MeshStandardMaterial({ map: strawT, roughness: 0.95 }), TP.bales.length);
        im.castShadow = true; im.receiveShadow = true;
        const m4 = new THREE.Matrix4(), qq = new THREE.Quaternion(), e = new THREE.Euler(), pv = new THREE.Vector3(), one = new THREE.Vector3(1, 1, 1);
        TP.bales.forEach((b, i) => {
          const j = W.hash01(i, 7, 91) - 0.5;
          e.set(0, b.rot + Math.PI / 2 + j * 0.08, 0); qq.setFromEuler(e); pv.set(b.x, gh(b.x, b.z) + 0.22, b.z); m4.compose(pv, qq, one); im.setMatrixAt(i, m4);
        });
        tg.add(im);
      }
      // the arch: two legs either side of the road and a banner across; a checkered line on the road beneath it
      const A = TP.arch, dark = new THREE.MeshStandardMaterial({ color: 0x1b1c1f, roughness: 0.5, metalness: 0.5 });
      const ay = gh(A.x, A.z), rotA = Math.atan2(-A.tx, -A.tz), UNIT = TRK.kind === 'uni';
      if (UNIT) uniVenue(tg, dark);
      if (!UNIT) for (const [lx, lz] of A.legs) { const leg = new THREE.Mesh(new THREE.CylinderGeometry(0.12, 0.14, 5.4, 12), dark); leg.position.set(lx, gh(lx, lz) + 2.2, lz); leg.castShadow = true; tg.add(leg); }
      const name = W.map === 'rally' ? 'RALLY STAGE' : W.map === 'rallywind' ? 'WINDY RALLY STAGE' : W.map === 'offroad' ? 'OFFROAD RACE · ' + TRK.B.name.toUpperCase() : 'WINDY MOWER TRACK';
      const banC = document.createElement('canvas'); banC.width = 1024; banC.height = 96;
      { const g = banC.getContext('2d'); for (let k = 0; k < 64; k++) for (let r = 0; r < 2; r++) { g.fillStyle = (k + r) % 2 ? '#111' : '#f4f4f0'; g.fillRect(k * 16, r * 16, 16, 16); g.fillRect(k * 16, 64 + r * 16, 16, 16); }
        g.fillStyle = '#f4f4f0'; g.fillRect(0, 32, 1024, 32); g.fillStyle = '#111'; g.font = 'italic 900 30px Impact, "Arial Black", Arial'; g.textAlign = 'center'; g.textBaseline = 'middle';
        g.fillText('START  ·  FINISH  ·  HELLCAT DRIVE ' + name, 512, 49); }
      const banT = new THREE.CanvasTexture(banC); banT.colorSpace = THREE.SRGBColorSpace;
      const banM = new THREE.MeshStandardMaterial({ map: banT, roughness: 0.7 });
      const banner = new THREE.Mesh(new THREE.BoxGeometry(A.w + 0.4, 0.8, 0.06), [dark, dark, dark, dark, banM, banM]);
      banner.position.set(A.x, ay + 4.5, A.z); banner.rotation.y = rotA; banner.castShadow = true; if (!UNIT) tg.add(banner);
      // (an offroad course: white marker stakes with an orange top down both edges; across the dunes, tall whip flags)
      if (TP.stakes && TP.stakes.length) {
        const dun = TRK.biome === 'dunes', m4 = new THREE.Matrix4(), qq = new THREE.Quaternion(), pv = new THREE.Vector3(), one = new THREE.Vector3(1, 1, 1), up = new THREE.Vector3(0, 1, 0);
        const parts = dun
          ? [[new THREE.CylinderGeometry(0.012, 0.016, 3.6, 5).translate(0, 1.8, 0), new THREE.MeshStandardMaterial({ color: 0x2a2a2a, roughness: 0.6 })],
            [(() => { const sh = new THREE.Shape(); sh.moveTo(0, 0); sh.lineTo(0.75, -0.17); sh.lineTo(0, -0.42); sh.closePath(); return new THREE.ShapeGeometry(sh).translate(0.012, 3.58, 0); })(), new THREE.MeshStandardMaterial({ color: 0xff5a10, roughness: 0.7, side: THREE.DoubleSide, emissive: 0x401000 })]]
          : [[new THREE.BoxGeometry(0.05, 1.0, 0.05).translate(0, 0.42, 0), new THREE.MeshStandardMaterial({ color: 0xe8e6df, roughness: 0.8 })],
            [new THREE.BoxGeometry(0.058, 0.17, 0.058).translate(0, 0.86, 0), new THREE.MeshStandardMaterial({ color: 0xff5a10, roughness: 0.6, emissive: 0x2a0a00 })]];
        for (const [geo, mat] of parts) {
          const im = new THREE.InstancedMesh(geo, mat, TP.stakes.length); im.castShadow = true;
          TP.stakes.forEach((st, i) => { qq.setFromAxisAngle(up, W.hash01(i, 3, 17) * Math.PI * 2); pv.set(st.x, gh(st.x, st.z), st.z); m4.compose(pv, qq, one); im.setMatrixAt(i, m4); });
          tg.add(im);
        }
      }
      const chkC = document.createElement('canvas'); chkC.width = 256; chkC.height = 16;
      { const g = chkC.getContext('2d'); for (let k = 0; k < 32; k++) for (let r = 0; r < 2; r++) { g.fillStyle = (k + r) % 2 ? '#141414' : '#ecebe6'; g.fillRect(k * 8, r * 8, 8, 8); } }
      const chkT = new THREE.CanvasTexture(chkC); chkT.colorSpace = THREE.SRGBColorSpace;
      const line = new THREE.Mesh(new THREE.PlaneGeometry(TRK.W + 0.2, 0.5), new THREE.MeshStandardMaterial({ map: chkT, roughness: 0.8, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 }));
      line.rotation.set(-Math.PI / 2, 0, rotA, 'YXZ'); line.position.set(A.x, ay + 0.03, A.z); line.receiveShadow = true; if (!UNIT) tg.add(line);
      if (TP.stands) {
        // bleachers back from the outside of the start straight, climbing away from it, a crowd on every row
        const ST = TP.stands, concrete = new THREE.MeshStandardMaterial({ color: 0x8e8c87, roughness: 0.95 });
        const crowdC = document.createElement('canvas'); crowdC.width = 256; crowdC.height = 64;
        { const g = crowdC.getContext('2d'); g.fillStyle = '#6a6a6a'; g.fillRect(0, 0, 256, 64); const cols = ['#c33', '#36c', '#eee', '#222', '#eb3', '#3a3', '#a5c', '#f80'];
          for (let i = 0; i < 520; i++) { g.fillStyle = cols[i % cols.length]; g.fillRect(Math.random() * 256, 10 + Math.random() * 50, 3, 6); } }
        const crowdT = new THREE.CanvasTexture(crowdC); crowdT.colorSpace = THREE.SRGBColorSpace; crowdT.wrapS = THREE.RepeatWrapping; crowdT.repeat.set(5, 1);
        const crowdM = new THREE.MeshStandardMaterial({ map: crowdT, roughness: 0.95 });
        // (side -1: the BMX track's stands on the left of its start straight - climbing away the other way)
        const len = ST.z1 - ST.z0, n = 5, dx = ST.d / n, sd = ST.side || 1, ux = (u) => (sd > 0 ? ST.x + u : ST.x + ST.d - u);
        for (let k = 0; k < n; k++) {
          const h = 0.45 * (k + 1), step = new THREE.Mesh(new THREE.BoxGeometry(dx, h, len), concrete);
          step.position.set(ux(dx * (k + 0.5)), h / 2, (ST.z0 + ST.z1) / 2); step.castShadow = true; step.receiveShadow = true; tg.add(step);
          const people = new THREE.Mesh(new THREE.PlaneGeometry(len, 0.55), crowdM);
          people.rotation.y = -sd * Math.PI / 2; people.position.set(ux(dx * (k + 0.5)) - 0.05 * sd, h + 0.27, (ST.z0 + ST.z1) / 2); tg.add(people);
        }
        const rail = new THREE.Mesh(new THREE.BoxGeometry(0.06, 0.06, len), dark); rail.position.set(ux(-0.2), 1.0, (ST.z0 + ST.z1) / 2); tg.add(rail);
        for (let k = 0; k <= 8; k++) { const post = new THREE.Mesh(new THREE.BoxGeometry(0.06, 1.0, 0.06), dark); post.position.set(ux(-0.2), 0.5, ST.z0 + k * len / 8); tg.add(post); }
      }
    }

    // ---------------------------------------------------------------- monster truck arena (built once)
    let arena = null;
    if (W.map === 'arena') {
      const A = W.ARENA, ag = new THREE.Group(); scene.add(ag);
      const sst = (a, b, x) => { let t = (x - a) / (b - a); t = t < 0 ? 0 : t > 1 ? 1 : t; return t * t * (3 - 2 * t); };
      // the dirt jumps: meshed from worldgen's own height function (what the tyres feel) and painted by the terrain
      // shader, so they're the same clay as the floor they rise out of
      const dirtMat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 1, metalness: 0, polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -4 });
      dirtMat.onBeforeCompile = terrainMat.onBeforeCompile;
      const hgt = (x, z) => W.arenaHeight(x, z, true);
      function patch(x0, x1, z0, z1, step) {
        const nx = Math.max(2, Math.ceil((x1 - x0) / step)), nz = Math.max(2, Math.ceil((z1 - z0) / step)), N = (nx + 1) * (nz + 1), e = 0.05;
        const pos = new Float32Array(N * 3), nor = new Float32Array(N * 3), idx = [];
        for (let j = 0; j <= nz; j++) for (let i = 0; i <= nx; i++) {
          const k = j * (nx + 1) + i, x = x0 + (x1 - x0) * i / nx, z = z0 + (z1 - z0) * j / nz;
          const h = hgt(x, z), dx = (hgt(x + e, z) - hgt(x - e, z)) / (2 * e), dz = (hgt(x, z + e) - hgt(x, z - e)) / (2 * e), il = 1 / Math.sqrt(dx * dx + 1 + dz * dz);
          pos[k * 3] = x; pos[k * 3 + 1] = h + 0.004; pos[k * 3 + 2] = z;
          nor[k * 3] = -dx * il; nor[k * 3 + 1] = il; nor[k * 3 + 2] = -dz * il;
        }
        for (let j = 0; j < nz; j++) for (let i = 0; i < nx; i++) { const a = j * (nx + 1) + i, b = a + 1, c = a + nx + 1, d = c + 1; idx.push(a, c, b, b, c, d); }
        const g = new THREE.BufferGeometry();
        g.setAttribute('position', new THREE.BufferAttribute(pos, 3)); g.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
        g.setAttribute('aData', new THREE.BufferAttribute(new Float32Array(N * 2), 2)); g.setIndex(idx);
        g.computeBoundingSphere();
        const m = new THREE.Mesh(g, dirtMat); m.receiveShadow = true; m.castShadow = true; ag.add(m);
      }
      for (const ob of W.ARENA_OBS) patch(ob.minX - 0.5, ob.maxX + 0.5, ob.minZ - 0.5, ob.maxZ + 0.5, 0.3);
      for (const sx of [-1, 1]) for (const sz of [-1, 1]) {
        const xa = sx * (A.HW - A.CR - 0.5), xb = sx * (A.HW + 1), za = sz * (A.HL - A.CR - 0.5), zb = sz * (A.HL + 1);
        patch(Math.min(xa, xb), Math.max(xa, xb), Math.min(za, zb), Math.max(za, zb), 0.4);
      }

      // junk cars on the crush lane: a heightfield body - exactly the surface the tyres ride on, dents and all - rebuilt
      // whenever the physics dents it: crumpled (jagged wrinkles grow with the dent), the sides splay out as it
      // flattens, the paint scraped to bare metal and printed with dirt where the tyres went, its own tyres squashed
      const cars = [];
      const CL = W.CAR_L, CW = W.CAR_W, wheelMat = new THREE.MeshStandardMaterial({ color: 0x131313, roughness: 0.9 });
      const JUNK = ['#6e1a17', '#1f3a5e', '#cfcabd', '#35573a', '#a8956c', '#262628', '#80868c', '#9c4a22', '#4a2b4f', '#b0a14e'];
      for (const c of W.ARENA_CARS) {
        const as = [-CL], bs = [];
        for (let i = 0; i <= 46; i++) as.push(-CL + 2 * CL * i / 46);
        as.push(CL);
        for (let j = 0; j <= 18; j++) bs.push(-CW + 2 * CW * j / 18);
        const na = as.length, nb = bs.length, N = na * nb;
        const pos = new Float32Array(N * 3), col = new Float32Array(N * 3), col0 = new Float32Array(N * 3), crum = new Float32Array(N), scr = new Float32Array(N);
        const cc = new THREE.Color(JUNK[Math.floor(c.hue * JUNK.length) % JUNK.length]).multiplyScalar(0.85 + 0.25 * c.shape);
        const cab0 = -0.75 + 0.15 * c.shape, cab1 = 1.35;
        for (let i = 0; i < na; i++) for (let j = 0; j < nb; j++) {
          const k = i * nb + j, a = as[i], b = Math.abs(bs[j]), aa = Math.abs(a), x = c.x + a * c.flip, z = c.z + bs[j];
          const y = i === 0 || i === na - 1 ? 0 : W.arenaCarHeight(c, x, z);
          const hb = (0.5 + 0.42 * (1 - sst(1.85, CL, aa))) * (1 - sst(0.76, CW, b));
          let r = cc.r, g = cc.g, bl = cc.b;
          const cabin = y > hb + 0.08 && a > cab0 && a < cab1;
          const roof = a > cab0 + 0.6 && a < cab1 - 0.55 && b < 0.5;
          if (cabin && !roof) { r = 0.05; g = 0.06; bl = 0.07; }
          if (aa > 2.12) { r = 0.08; g = 0.08; bl = 0.08; }
          const rust = W.hash01(Math.floor((a + 3) * 2.5), Math.floor((bs[j] + 2) * 2.5), 77 + cars.length) > 0.86 ? 0.55 : 1;
          if (rust < 1 && !(cabin && !roof)) { r = r * 0.35 + 0.1; g = g * 0.35 + 0.045; bl = bl * 0.3 + 0.015; }   // rust
          col0[k * 3] = r; col0[k * 3 + 1] = g; col0[k * 3 + 2] = bl;
          crum[k] = W.hash01(i * 13 + cars.length * 101, j * 7, 919) * 2 - 1;          // this vertex's wrinkle
          scr[k] = W.hash01(i * 5, j * 11 + cars.length * 37, 921);                       // scrape pattern
        }
        const idx = [];
        for (let i = 0; i < na - 1; i++) for (let j = 0; j < nb - 1; j++) {
          const a = i * nb + j, b = a + 1, c2 = a + nb, d = c2 + 1;
          if (c.flip < 0) idx.push(a, c2, b, b, c2, d); else idx.push(a, b, c2, b, d, c2);   // (winding faces up either way)
        }
        const g = new THREE.BufferGeometry();
        g.setAttribute('position', new THREE.BufferAttribute(pos, 3)); g.setAttribute('color', new THREE.BufferAttribute(col, 3)); g.setIndex(idx);
        const m = new THREE.Mesh(g, new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.55, metalness: 0.35, side: THREE.DoubleSide }));
        m.position.set(c.x, 0.002, c.z); m.castShadow = true; m.receiveShadow = true;
        ag.add(m);
        const wh = [];
        for (const wa of [-1.45, 1.45]) for (const wb of [-0.74, 0.74]) {
          const w = new THREE.Mesh(new THREE.CylinderGeometry(0.31, 0.31, 0.2, 18), wheelMat); w.rotation.x = Math.PI / 2;
          w.position.set(c.x + wa * c.flip, 0.31, c.z + wb); w.castShadow = true; ag.add(w); wh.push({ w, x: c.x + wa * c.flip, z: c.z + wb });
        }
        const car = { c, m, wh, ver: -1 };
        car.refresh = () => {
          for (let i = 0; i < na; i++) for (let j = 0; j < nb; j++) {
            const k = i * nb + j, a = as[i], x = c.x + a * c.flip, z = c.z + bs[j];
            const edge = i === 0 || i === na - 1;
            const d = edge ? 0 : W.arenaCarDent(c, x, z), dn = Math.min(1, d / 0.3);
            let y = edge ? 0 : W.arenaCarHeight(c, x, z);
            if (!edge && y > 0.02) y = Math.max(0.01, y + crum[k] * 0.05 * dn);
            pos[k * 3] = a * c.flip; pos[k * 3 + 1] = y; pos[k * 3 + 2] = bs[j] * (1 + 0.09 * dn);
            // bare metal where the paint's scraped off, dirt from the tyres over the worst of it
            let r = col0[k * 3], gg = col0[k * 3 + 1], bl = col0[k * 3 + 2];
            if (scr[k] < 0.16 * dn) { r = r * 0.4 + 0.16; gg = gg * 0.4 + 0.16; bl = bl * 0.4 + 0.17; }
            const dirt = 0.45 * Math.min(1, d / 0.45);
            col[k * 3] = r + (0.1 - r) * dirt; col[k * 3 + 1] = gg + (0.062 - gg) * dirt; col[k * 3 + 2] = bl + (0.035 - bl) * dirt;
          }
          g.attributes.position.needsUpdate = true; g.attributes.color.needsUpdate = true;
          g.computeVertexNormals(); g.computeBoundingSphere();
          for (const t of wh) { const sq = 1 - 0.55 * Math.min(1, W.arenaCarDent(c, t.x, t.z) / 0.3); t.w.scale.z = sq; t.w.position.y = 0.31 * sq; }
          car.ver = c.ver;
        };
        car.refresh();
        cars.push(car);
      }
      // glass: shards burst out of a caving cabin, bounce and lie glittering in the dirt; a few flakes of rust and paint
      const SHN = 260, shGeo = new THREE.TetrahedronGeometry(0.03);
      shGeo.scale(1.6, 0.35, 1);
      const shMat = new THREE.MeshStandardMaterial({ color: 0xd6eef5, roughness: 0.05, metalness: 0.6, emissive: 0x223038, transparent: true, opacity: 0.85 });
      const shards = new THREE.InstancedMesh(shGeo, shMat, SHN); shards.count = 0; shards.frustumCulled = false; ag.add(shards);
      const SH = { n: 0, p: new Float32Array(SHN * 3), v: new Float32Array(SHN * 3), r: new Float32Array(SHN * 3), w: new Float32Array(SHN * 3), life: new Float32Array(SHN), rest: new Uint8Array(SHN) };
      const _sm = new THREE.Matrix4(), _sq = new THREE.Quaternion(), _se = new THREE.Euler(), _sp = new THREE.Vector3(), _ss = new THREE.Vector3(1, 1, 1);
      function burst(x, y, z, n) {
        for (let k = 0; k < n; k++) {
          const i = SH.n < SHN ? SH.n++ : Math.floor(Math.random() * SHN), a = Math.random() * 6.283, sp = 1 + Math.random() * 3.5;
          SH.p[i * 3] = x + (Math.random() - 0.5) * 1.2; SH.p[i * 3 + 1] = y + Math.random() * 0.3; SH.p[i * 3 + 2] = z + (Math.random() - 0.5) * 1.2;
          SH.v[i * 3] = Math.cos(a) * sp; SH.v[i * 3 + 1] = 1.5 + Math.random() * 3.5; SH.v[i * 3 + 2] = Math.sin(a) * sp;
          for (let q = 0; q < 3; q++) { SH.r[i * 3 + q] = Math.random() * 6.3; SH.w[i * 3 + q] = (Math.random() - 0.5) * 30; }
          SH.life[i] = 25 + Math.random() * 10; SH.rest[i] = 0;
        }
      }
      function shardsUpdate(dt) {
        let any = false;
        for (let i = 0; i < SH.n; i++) {
          if (SH.life[i] <= 0) { _sm.makeScale(0, 0, 0); shards.setMatrixAt(i, _sm); continue; }
          SH.life[i] -= dt; any = true;
          if (!SH.rest[i]) {
            SH.v[i * 3 + 1] -= 9.81 * dt;
            for (let q = 0; q < 3; q++) { SH.p[i * 3 + q] += SH.v[i * 3 + q] * dt; SH.r[i * 3 + q] += SH.w[i * 3 + q] * dt; }
            const gy = W.arenaHeight(SH.p[i * 3], SH.p[i * 3 + 2]) + 0.01;
            if (SH.p[i * 3 + 1] < gy) {
              SH.p[i * 3 + 1] = gy;
              if (SH.v[i * 3 + 1] < -1.2) { SH.v[i * 3 + 1] *= -0.25; SH.v[i * 3] *= 0.5; SH.v[i * 3 + 2] *= 0.5; for (let q = 0; q < 3; q++) SH.w[i * 3 + q] *= 0.4; }
              else { SH.rest[i] = 1; SH.r[i * 3] = (Math.random() - 0.5) * 0.3; SH.r[i * 3 + 2] = (Math.random() - 0.5) * 0.3; }   // lies flat
            }
          }
          const fade = Math.min(1, SH.life[i] / 3);
          _se.set(SH.r[i * 3], SH.r[i * 3 + 1], SH.r[i * 3 + 2]); _sq.setFromEuler(_se);
          _sp.set(SH.p[i * 3], SH.p[i * 3 + 1], SH.p[i * 3 + 2]); _ss.setScalar(fade * (0.7 + 0.6 * ((i * 0.618) % 1)));
          _sm.compose(_sp, _sq, _ss); shards.setMatrixAt(i, _sm);
        }
        shards.count = SH.n; shards.instanceMatrix.needsUpdate = any || shards.count > 0;
      }

      // ---- the stadium: concrete wall with banners, debris fence, the seating bowl, roof ring with floodlights, two
      // video boards over the ends
      const perim = [];
      {
        const sx = A.HW - A.CR, sz = A.HL - A.CR, pts = [];
        const run = (ax, az, bx, bz) => { const n = Math.ceil(Math.hypot(bx - ax, bz - az) / 2); for (let k = 0; k < n; k++) pts.push([ax + (bx - ax) * k / n, az + (bz - az) * k / n]); };
        const arc = (cx, cz, a0) => { for (let k = 0; k < 16; k++) { const a = a0 + k * Math.PI / 32; pts.push([cx + Math.cos(a) * A.CR, cz + Math.sin(a) * A.CR]); } };
        run(A.HW, -sz, A.HW, sz); arc(sx, sz, 0); run(sx, A.HL, -sx, A.HL); arc(-sx, sz, Math.PI / 2);
        run(-A.HW, sz, -A.HW, -sz); arc(-sx, -sz, Math.PI); run(-sx, -A.HL, sx, -A.HL); arc(sx, -sz, 1.5 * Math.PI);
        pts.push(pts[0]);
        let sAcc = 0;
        for (let i = 0; i < pts.length; i++) {
          const [x, z] = pts[i], [xn, zn] = pts[(i + 1) % (pts.length - 1)], [xp, zp] = pts[(i - 1 + pts.length - 1) % (pts.length - 1)];
          let tx = xn - xp, tz = zn - zp; const tl = Math.hypot(tx, tz) || 1; tx /= tl; tz /= tl;
          let nx = tz, nz = -tx; if (nx * x + nz * z < 0) { nx = -nx; nz = -nz; }
          if (i) sAcc += Math.hypot(x - pts[i - 1][0], z - pts[i - 1][1]);
          perim.push({ x, z, nx, nz, s: sAcc, g: hgt(x - nx * 0.05, z - nz * 0.05) });
        }
      }
      // strip mesh along the perimeter from a list of (offset out from the wall line, height) rows
      function ring(rows, mat, uScale, vOf) {
        const n = perim.length, R = rows.length, pos = new Float32Array(n * R * 3), uv = new Float32Array(n * R * 2), idx = [];
        for (let i = 0; i < n; i++) for (let r = 0; r < R; r++) {
          const p = perim[i], [d, h] = rows[r], k = i * R + r;
          pos[k * 3] = p.x + p.nx * d; pos[k * 3 + 1] = typeof h === 'function' ? h(p) : h; pos[k * 3 + 2] = p.z + p.nz * d;
          uv[k * 2] = p.s / uScale; uv[k * 2 + 1] = vOf ? vOf(r, rows[r]) : r / (R - 1);
        }
        for (let i = 0; i < n - 1; i++) for (let r = 0; r < R - 1; r++) { const a = i * R + r, b = a + 1, c = a + R, d = c + 1; idx.push(a, c, b, b, c, d); }
        const g = new THREE.BufferGeometry();
        g.setAttribute('position', new THREE.BufferAttribute(pos, 3)); g.setAttribute('uv', new THREE.BufferAttribute(uv, 2)); g.setIndex(idx); g.computeVertexNormals();
        const m = new THREE.Mesh(g, mat); m.receiveShadow = true; ag.add(m); return m;
      }
      const bannerTex = (() => {
        const c = document.createElement('canvas'); c.width = 2048; c.height = 128; const g = c.getContext('2d');
        const panels = [['#0b0b0c', '#a6ff1c', 'HELLCAT DRIVE'], ['#b3121a', '#ffffff', 'MONSTER TRUCK FREESTYLE'], ['#f2c200', '#0b0b0c', 'KEEP IT PINNED'],
          ['#1e6fc4', '#ffffff', 'WRECKONING'], ['#0b0b0c', '#f2570f', '540 BLOWN · METHANOL'], ['#e6e6e3', '#b3121a', 'BIG AIR · CAR CRUSH']];
        const pw = c.width / panels.length;
        panels.forEach(([bg, fg, t], i) => { g.fillStyle = bg; g.fillRect(i * pw, 0, pw, 128); g.fillStyle = fg; g.font = 'italic 900 56px Impact, "Arial Black", Arial'; g.textAlign = 'center'; g.textBaseline = 'middle'; g.fillText(t, i * pw + pw / 2, 66, pw - 30); });
        const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace; t.wrapS = THREE.RepeatWrapping; t.anisotropy = 8; return t;
      })();
      const concreteM = new THREE.MeshStandardMaterial({ color: 0x8e8c87, roughness: 0.92 });
      const darkM = new THREE.MeshStandardMaterial({ color: 0x1c1d20, roughness: 0.7, metalness: 0.3 });
      // wall: banner face on the inside (1.3 m tall above the dirt - banked corners included), concrete cap, outside face
      ring([[0, (p) => p.g - 0.2], [0, (p) => p.g + 1.3]], new THREE.MeshStandardMaterial({ map: bannerTex, roughness: 0.6 }), 36, (r) => r ? 0.96 : 0.04);
      ring([[0, (p) => p.g + 1.3], [0.55, (p) => p.g + 1.3]], concreteM, 10);
      ring([[0.55, (p) => p.g + 1.3], [0.55, -0.2]], concreteM, 10);
      // debris fence: posts and a see-through net up to 5 m over the wall
      const netTex = (() => {
        const c = document.createElement('canvas'); c.width = 64; c.height = 64; const g = c.getContext('2d');
        g.strokeStyle = 'rgba(40,42,46,0.9)'; g.lineWidth = 3; g.beginPath(); g.moveTo(0, 0); g.lineTo(64, 64); g.moveTo(64, 0); g.lineTo(0, 64); g.stroke();
        const t = new THREE.CanvasTexture(c); t.wrapS = t.wrapT = THREE.RepeatWrapping; return t;
      })();
      const net = ring([[0.3, (p) => p.g + 1.3], [0.3, (p) => p.g + 6.3]], new THREE.MeshStandardMaterial({ map: netTex, transparent: true, alphaTest: 0.3, side: THREE.DoubleSide, roughness: 0.8 }), 0.25, (r) => r * 20);
      net.castShadow = false;
      const postG = new THREE.CylinderGeometry(0.05, 0.05, 5.2, 6), postM = new THREE.MeshStandardMaterial({ color: 0x2a2c30, roughness: 0.5, metalness: 0.6 });
      for (let i = 0; i < perim.length - 1; i += 3) { const p = perim[i], m = new THREE.Mesh(postG, postM); m.position.set(p.x + p.nx * 0.3, p.g + 3.8, p.z + p.nz * 0.3); ag.add(m); }
      ring([[0.3, (p) => p.g + 6.3], [0.34, (p) => p.g + 6.3]], postM, 10);
      // the seating bowl: a crowd on steep tiers from 4 m back and 4 m up to 52 m back and 34 m up, a back wall, the roof ring
      const crowdTex = (() => {
        const c = document.createElement('canvas'); c.width = 512; c.height = 512; const g = c.getContext('2d');
        g.fillStyle = '#26282d'; g.fillRect(0, 0, 512, 512);
        for (let row = 0; row < 16; row++) {
          const y = row * 32; g.fillStyle = '#3c3e44'; g.fillRect(0, y + 25, 512, 7);
          for (let x = 0; x < 512; x += 9) {
            if ((x % 170) < 14 || Math.random() < 0.18) continue;              // aisles, empty seats
            const hue = Math.random() < 0.3 ? 20 + Math.random() * 30 : Math.random() * 360, lt = 22 + Math.random() * 38;
            g.fillStyle = `hsl(${hue | 0}, ${(18 + Math.random() * 40) | 0}%, ${lt | 0}%)`; g.fillRect(x + Math.random() * 2, y + 9 + Math.random() * 3, 6, 14);
            g.fillStyle = `hsl(28, 35%, ${(40 + Math.random() * 25) | 0}%)`; g.fillRect(x + 1.5, y + 3 + Math.random() * 3, 4, 5);
          }
        }
        const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace; t.wrapS = t.wrapT = THREE.RepeatWrapping; t.anisotropy = 8; return t;
      })();
      ring([[2.2, -0.2], [2.2, 4.2]], darkM, 10);                                          // front of the stands
      ring([[2.2, 4.2], [4.2, 4.2]], concreteM, 10);                                        // front walkway
      ring([[4.2, 4.2], [52, 34]], new THREE.MeshStandardMaterial({ map: crowdTex, roughness: 0.95 }), 24, (r) => r * 4);
      ring([[52, 34], [52, 40]], darkM, 10);
      const roof = ring([[40, 41.5], [60, 41.5]], darkM, 10); roof.material = new THREE.MeshStandardMaterial({ color: 0x2a2b2f, roughness: 0.6, metalness: 0.4, side: THREE.DoubleSide });
      ring([[40, 40.3], [40, 41.6]], darkM, 10);
      // floodlight banks under the roof's edge
      const floodM = new THREE.MeshStandardMaterial({ color: 0xdddddd, emissive: 0xf4f8ff, emissiveIntensity: 1.5, roughness: 0.3 });
      const floodG = new THREE.BoxGeometry(6, 1.2, 0.4);
      for (let i = 0; i < perim.length - 1; i += 9) {
        const p = perim[i], m = new THREE.Mesh(floodG, floodM);
        m.position.set(p.x + p.nx * 40.5, 40.4, p.z + p.nz * 40.5); m.lookAt(p.x - p.nx * 30, 0, p.z - p.nz * 30); ag.add(m);
      }
      // video boards hanging over each end
      const scrC = document.createElement('canvas'); scrC.width = 1024; scrC.height = 576;
      const scrT = new THREE.CanvasTexture(scrC); scrT.colorSpace = THREE.SRGBColorSpace;
      const scrM = new THREE.MeshBasicMaterial({ map: scrT, toneMapped: false });
      for (const sz of [-1, 1]) {
        const b = new THREE.Group(); b.position.set(0, 27, sz * (A.HL + 26)); b.rotation.y = sz > 0 ? Math.PI : 0; ag.add(b);
        const box = new THREE.Mesh(new THREE.BoxGeometry(22, 13, 1.4), darkM); b.add(box);
        const face = new THREE.Mesh(new THREE.PlaneGeometry(20.5, 11.5), scrM); face.position.z = 0.72; b.add(face);
        for (const sx of [-1, 1]) { const cab = new THREE.Mesh(new THREE.CylinderGeometry(0.04, 0.04, 14, 5), darkM); cab.position.set(sx * 9, 13.5, -0.4); b.add(cab); }   // hung on cables
      }
      function drawScreen(o) {
        const g = scrC.getContext('2d'), w = scrC.width, h = scrC.height;
        g.fillStyle = '#050608'; g.fillRect(0, 0, w, h);
        g.fillStyle = '#0d1a05'; for (let y = 0; y < h; y += 6) g.fillRect(0, y, w, 2);
        g.textAlign = 'center'; g.textBaseline = 'middle';
        g.fillStyle = '#a6ff1c'; g.font = 'italic 900 70px Impact, "Arial Black", Arial'; g.fillText(o.title || 'MONSTER TRUCK FREESTYLE', w / 2, 80, w - 60);
        g.fillStyle = o.color || '#ffffff'; g.font = 'italic 900 150px Impact, "Arial Black", Arial'; g.fillText(o.big || '', w / 2, 270, w - 60);
        g.fillStyle = '#f2c200'; g.font = 'bold 56px Arial'; g.fillText(o.sub || '', w / 2, 430, w - 60);
        g.fillStyle = '#888'; g.font = 'bold 34px Arial'; g.fillText(o.foot || '', w / 2, 520, w - 60);
        scrT.needsUpdate = true;
      }
      drawScreen({ big: 'WELCOME', sub: 'BIG AIR · CAR CRUSH · TABLETOP · STEP-UP · WHOOPS' });
      arena = {
        update(dt) {
          for (const k of cars) if (k.ver !== k.c.ver) k.refresh();
          shardsUpdate(dt || 0);
        },
        burst,
        setScreen: drawScreen, floodM,
      };
    }

    return { group, terrainMat, update, drag, arena, processJobs, pending, readyAround, frame, setTime, setQuality, rebuildAll, sunDir, sun, hemi, sky, water, backdrop, get preset() { return preset; }, chunks, uniGate };
  }

  root.HCWorldRender = { create };
})(typeof self !== 'undefined' ? self : this);
