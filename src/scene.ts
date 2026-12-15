import * as THREE from 'three/webgpu';

/**
 * Game-like 3D backdrop: a "listening quest" star map.
 * Each sentence is a glowing node on a spiral path; the camera glides to the
 * active node, completed nodes turn gold, and the central core pulses with
 * the live audio level.
 *
 * Rendering: Three.js WebGPURenderer. It uses the WebGPU backend when the
 * browser supports it and transparently falls back to WebGL2 otherwise.
 * Lighting rig: hemisphere fill + shadow-casting key light + cyan/magenta
 * rim point lights + emissive materials + exponential fog.
 */
export class QuestScene {
  backend = '…';
  private renderer: THREE.WebGPURenderer;
  private scene = new THREE.Scene();
  private camera: THREE.PerspectiveCamera;
  private clock = new THREE.Clock();
  private core!: THREE.Group;
  private coreInner!: THREE.Mesh;
  private rings: THREE.Mesh[] = [];
  private nodeGroup = new THREE.Group();
  private nodes: THREE.Mesh[] = [];
  private nodePositions: THREE.Vector3[] = [];
  private active = -1;
  private completed = new Set<number>();
  private level = 0;
  private smoothLevel = 0;
  private playing = false;
  private mouse = new THREE.Vector2(0, 0);
  private camTarget = new THREE.Vector3(0, 2.2, 14);
  private lookTarget = new THREE.Vector3(0, 1.6, 0);
  private raf = 0;
  private disposed = false;
  private keyLight!: THREE.DirectionalLight;
  private rimA!: THREE.PointLight;
  private rimB!: THREE.PointLight;

  constructor(private canvas: HTMLCanvasElement) {
    this.renderer = new THREE.WebGPURenderer({ canvas, antialias: true, alpha: false });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.15;

    this.camera = new THREE.PerspectiveCamera(55, 1, 0.1, 220);
    this.camera.position.copy(this.camTarget);

    this.scene.background = new THREE.Color(0x070b1d);
    this.scene.fog = new THREE.FogExp2(0x0a1030, 0.016);

    this.buildLights();
    this.buildCore();
    this.buildEnvironment();
    this.scene.add(this.nodeGroup);

    window.addEventListener('resize', this.resize);
    window.addEventListener('pointermove', this.onPointer);
    this.resize();
  }

  async init(): Promise<string> {
    await this.renderer.init();
    const backend = (this.renderer as unknown as { backend?: { isWebGPUBackend?: boolean } }).backend;
    this.backend = backend?.isWebGPUBackend ? 'WebGPU' : 'WebGL2 fallback';
    this.loop();
    return this.backend;
  }

  private onPointer = (e: PointerEvent) => {
    this.mouse.set((e.clientX / window.innerWidth) * 2 - 1, (e.clientY / window.innerHeight) * 2 - 1);
  };

  private resize = () => {
    const w = window.innerWidth;
    const h = window.innerHeight;
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
  };

  private buildLights() {
    const hemi = new THREE.HemisphereLight(0x8fb7ff, 0x1a1033, 0.85);
    this.scene.add(hemi);

    this.keyLight = new THREE.DirectionalLight(0xfff2d9, 2.6);
    this.keyLight.position.set(8, 14, 6);
    this.keyLight.castShadow = true;
    this.keyLight.shadow.mapSize.set(2048, 2048);
    this.keyLight.shadow.camera.left = -22;
    this.keyLight.shadow.camera.right = 22;
    this.keyLight.shadow.camera.top = 22;
    this.keyLight.shadow.camera.bottom = -22;
    this.keyLight.shadow.bias = -0.0004;
    this.scene.add(this.keyLight);

    this.rimA = new THREE.PointLight(0x22d3ee, 130, 55, 1.8);
    this.rimA.position.set(-13, 6, -10);
    this.scene.add(this.rimA);

    this.rimB = new THREE.PointLight(0xe879f9, 105, 55, 1.8);
    this.rimB.position.set(13, 4, -11);
    this.scene.add(this.rimB);

    const coreLight = new THREE.PointLight(0x67e8f9, 60, 26, 1.6);
    coreLight.position.set(0, 4.4, -4.5);
    this.scene.add(coreLight);
  }

  private buildCore() {
    this.core = new THREE.Group();
    this.core.position.set(0, 4.4, -4.5);
    this.core.scale.setScalar(0.82);

    this.coreInner = new THREE.Mesh(
      new THREE.IcosahedronGeometry(1.05, 1),
      new THREE.MeshStandardMaterial({
        color: 0x083344, emissive: 0x06b6d4, emissiveIntensity: 1.9,
        roughness: 0.25, metalness: 0.35, flatShading: true,
      }),
    );
    this.coreInner.castShadow = true;
    this.core.add(this.coreInner);

    const shell = new THREE.Mesh(
      new THREE.IcosahedronGeometry(1.55, 1),
      new THREE.MeshStandardMaterial({
        color: 0x164e63, emissive: 0x0891b2, emissiveIntensity: 0.55,
        roughness: 0.4, metalness: 0.6, wireframe: true, transparent: true, opacity: 0.75,
      }),
    );
    this.core.add(shell);

    const ringSpecs: Array<[number, number, number, number]> = [
      [2.35, 0.035, 0x22d3ee, 1.15],
      [2.85, 0.025, 0xe879f9, 0.95],
      [3.35, 0.018, 0xfacc15, 0.7],
    ];
    ringSpecs.forEach(([radius, tube, color, tilt], i) => {
      const ring = new THREE.Mesh(
        new THREE.TorusGeometry(radius, tube, 12, 160),
        new THREE.MeshStandardMaterial({
          color, emissive: color, emissiveIntensity: 1.6,
          roughness: 0.3, metalness: 0.4,
        }),
      );
      ring.rotation.x = tilt;
      ring.rotation.y = i * 0.7;
      this.rings.push(ring);
      this.core.add(ring);
    });

    // Volumetric-looking light beam (additive cone, no post-processing needed)
    const beam = new THREE.Mesh(
      new THREE.ConeGeometry(2.6, 9, 48, 1, true),
      new THREE.MeshBasicMaterial({
        color: 0x22d3ee, transparent: true, opacity: 0.045,
        blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide,
      }),
    );
    beam.position.y = -4.2;
    this.core.add(beam);

    this.scene.add(this.core);
  }

  private buildEnvironment() {
    // Reflective-ish ground disc receiving shadows
    const ground = new THREE.Mesh(
      new THREE.CircleGeometry(30, 72),
      new THREE.MeshStandardMaterial({
        color: 0x0b1230, roughness: 0.32, metalness: 0.75,
        emissive: 0x101a45, emissiveIntensity: 0.35,
      }),
    );
    ground.rotation.x = -Math.PI / 2;
    ground.position.y = -2.6;
    ground.receiveShadow = true;
    this.scene.add(ground);

    const grid = new THREE.PolarGridHelper(30, 16, 10, 72, 0x2563eb, 0x1e3a8a);
    grid.position.y = -2.58;
    (grid.material as THREE.Material).transparent = true;
    (grid.material as THREE.Material).opacity = 0.28;
    this.scene.add(grid);

    // Floating low-poly islands
    const islandMat = new THREE.MeshStandardMaterial({
      color: 0x1e2a5a, roughness: 0.75, metalness: 0.25, flatShading: true,
      emissive: 0x0f1c4d, emissiveIntensity: 0.4,
    });
    const crystalMat = new THREE.MeshStandardMaterial({
      color: 0x155e75, emissive: 0x06b6d4, emissiveIntensity: 0.9,
      roughness: 0.2, metalness: 0.3, flatShading: true,
    });
    for (let i = 0; i < 26; i++) {
      const angle = (i / 26) * Math.PI * 2 + (i % 5) * 0.13;
      const radius = 15 + (i % 4) * 4.2;
      const island = new THREE.Group();
      const rock = new THREE.Mesh(new THREE.ConeGeometry(0.8 + (i % 3) * 0.4, 2.0, 6), islandMat);
      rock.rotation.x = Math.PI;
      rock.castShadow = true;
      rock.receiveShadow = true;
      island.add(rock);
      if (i % 3 === 0) {
        const crystal = new THREE.Mesh(new THREE.OctahedronGeometry(0.42), crystalMat);
        crystal.position.y = 0.85;
        crystal.castShadow = true;
        island.add(crystal);
      }
      island.position.set(
        Math.cos(angle) * radius,
        -1.4 + (i % 6) * 0.85,
        -Math.abs(Math.sin(angle)) * radius - 9,
      );
      island.userData.phase = i * 0.7;
      island.userData.baseY = island.position.y;
      this.scene.add(island);
      this.floaters.push(island);
    }

    // Star / dust particles
    const count = 1600;
    const positions = new Float32Array(count * 3);
    for (let i = 0; i < count; i++) {
      const r = 26 + Math.random() * 55;
      const theta = Math.random() * Math.PI * 2;
      const phi = Math.acos(2 * Math.random() - 1);
      positions[i * 3] = r * Math.sin(phi) * Math.cos(theta);
      positions[i * 3 + 1] = Math.abs(r * Math.cos(phi)) * 0.55 - 4;
      positions[i * 3 + 2] = r * Math.sin(phi) * Math.sin(theta) - 10;
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    const stars = new THREE.Points(geo, new THREE.PointsMaterial({
      color: 0xa5c8ff, size: 0.14, transparent: true, opacity: 0.85,
      blending: THREE.AdditiveBlending, depthWrite: false,
    }));
    this.scene.add(stars);
    this.stars = stars;
  }

  private floaters: THREE.Group[] = [];
  private stars!: THREE.Points;

  /** Build the sentence-node spiral for an episode. */
  setNodes(count: number, completed: Set<number>) {
    this.completed = new Set(completed);
    for (const n of this.nodes) {
      this.nodeGroup.remove(n);
      n.geometry.dispose();
      (n.material as THREE.Material).dispose();
    }
    this.nodes = [];
    this.nodePositions = [];
    this.active = -1;

    const geo = new THREE.OctahedronGeometry(0.15);
    for (let i = 0; i < count; i++) {
      const t = count <= 1 ? 0 : i / (count - 1);
      const pos = new THREE.Vector3(
        (t - 0.5) * 23,
        1.5 + Math.sin(t * Math.PI * 4) * 1.7 + t * 1.6,
        -5.5 - Math.sin(t * Math.PI) * 3.5,
      );
      const done = this.completed.has(i);
      const mesh = new THREE.Mesh(geo, new THREE.MeshStandardMaterial({
        color: done ? 0xfacc15 : 0x38bdf8,
        emissive: done ? 0xeab308 : 0x0284c7,
        emissiveIntensity: done ? 1.5 : 0.9,
        roughness: 0.25, metalness: 0.35, flatShading: true,
      }));
      mesh.position.copy(pos);
      mesh.castShadow = true;
      this.nodeGroup.add(mesh);
      this.nodes.push(mesh);
      this.nodePositions.push(pos);
    }

    // Path line through the nodes
    const old = this.nodeGroup.getObjectByName('path');
    if (old) this.nodeGroup.remove(old);
    if (count > 1) {
      const curve = new THREE.CatmullRomCurve3(this.nodePositions);
      const lineGeo = new THREE.BufferGeometry().setFromPoints(curve.getPoints(count * 6));
      const line = new THREE.Line(lineGeo, new THREE.LineBasicMaterial({
        color: 0x38bdf8, transparent: true, opacity: 0.4,
        blending: THREE.AdditiveBlending,
      }));
      line.name = 'path';
      this.nodeGroup.add(line);
    }
    this.camTarget.set(0, 3.4, 16.5);
    this.lookTarget.set(0, 2.0, -1);
  }

  setActive(index: number) {
    this.active = index;
    this.nodes.forEach((node, i) => {
      const mat = node.material as THREE.MeshStandardMaterial;
      const done = this.completed.has(i);
      if (i === index) {
        mat.color.set(0xffffff);
        mat.emissive.set(0x22d3ee);
        mat.emissiveIntensity = 2.6;
      } else if (done) {
        mat.color.set(0xfacc15);
        mat.emissive.set(0xeab308);
        mat.emissiveIntensity = 1.5;
      } else {
        mat.color.set(0x38bdf8);
        mat.emissive.set(0x0284c7);
        mat.emissiveIntensity = 0.9;
      }
    });
    const pos = this.nodePositions[index];
    if (pos) {
      // Glide to a viewpoint that keeps both core and active node in frame
      this.camTarget.set(pos.x * 0.18, 3.6, 16.5);
      this.lookTarget.set(pos.x * 0.34, 1.9, -2);
    }
  }

  markCompleted(index: number) {
    this.completed.add(index);
    if (index !== this.active) this.setActive(this.active);
  }

  setAudio(level: number, playing: boolean) {
    this.level = Math.min(1, level);
    this.playing = playing;
  }

  private loop = () => {
    if (this.disposed) return;
    this.raf = requestAnimationFrame(this.loop);
    const dt = Math.min(this.clock.getDelta(), 0.05);
    const t = this.clock.elapsedTime;

    this.smoothLevel += ((this.playing ? this.level : 0) - this.smoothLevel) * Math.min(1, dt * 10);
    const pulse = 0.82 * (1 + this.smoothLevel * 0.38 + Math.sin(t * 1.6) * 0.03);
    this.core.scale.setScalar(pulse);
    this.core.rotation.y += dt * (0.25 + this.smoothLevel * 1.4);
    this.core.position.y = 4.4 + Math.sin(t * 0.9) * 0.18;
    (this.coreInner.material as THREE.MeshStandardMaterial).emissiveIntensity =
      1.3 + this.smoothLevel * 2.4;
    this.rings.forEach((ring, i) => {
      ring.rotation.z += dt * (0.35 + i * 0.22) * (1 + this.smoothLevel * 2);
    });
    this.rimA.intensity = 125 + this.smoothLevel * 170 + Math.sin(t * 0.7) * 20;
    this.rimB.intensity = 100 + this.smoothLevel * 140 + Math.cos(t * 0.6) * 18;

    this.floaters.forEach((f) => {
      f.position.y = f.userData.baseY + Math.sin(t * 0.55 + f.userData.phase) * 0.32;
      f.rotation.y += dt * 0.08;
    });
    if (this.stars) this.stars.rotation.y += dt * 0.006;

    this.nodes.forEach((node, i) => {
      node.rotation.y += dt * (i === this.active ? 3.2 : 0.9);
      const target = i === this.active ? 1.9 + this.smoothLevel * 0.9 : 1;
      node.scale.setScalar(node.scale.x + (target - node.scale.x) * Math.min(1, dt * 8));
    });

    const parallaxX = this.mouse.x * 1.6;
    const parallaxY = -this.mouse.y * 0.9;
    const desired = new THREE.Vector3(
      this.camTarget.x + parallaxX,
      this.camTarget.y + parallaxY,
      this.camTarget.z,
    );
    this.camera.position.lerp(desired, Math.min(1, dt * 2.2));
    this.camera.lookAt(this.lookTarget);

    this.renderer.render(this.scene, this.camera);
  };

  dispose() {
    this.disposed = true;
    cancelAnimationFrame(this.raf);
    window.removeEventListener('resize', this.resize);
    window.removeEventListener('pointermove', this.onPointer);
    this.renderer.dispose();
  }
}
