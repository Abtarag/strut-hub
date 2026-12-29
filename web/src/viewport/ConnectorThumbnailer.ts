import * as THREE from 'three';
import { parseBinaryStlToGeometry } from '../stlParser';
import type { ConnectorSpec, FrameParams } from '../types';

function toSceneVec(v: [number, number, number]): THREE.Vector3 {
  return new THREE.Vector3(v[0], v[2], -v[1]);
}

function orientBeam(dir: THREE.Vector3, refUpRaw: [number, number, number]): THREE.Quaternion {
  const yAxis = dir.clone().normalize();
  const ref = toSceneVec(refUpRaw);
  const proj = ref.clone().addScaledVector(yAxis, -ref.dot(yAxis));
  const zAxis =
    proj.lengthSq() > 1e-6
      ? proj.normalize()
      : Math.abs(yAxis.y) < 0.9
        ? new THREE.Vector3(0, 1, 0).cross(yAxis).normalize()
        : new THREE.Vector3(1, 0, 0).cross(yAxis).normalize();
  const xAxis = new THREE.Vector3().crossVectors(yAxis, zAxis).normalize();
  const basis = new THREE.Matrix4().makeBasis(xAxis, yAxis, zAxis);
  return new THREE.Quaternion().setFromRotationMatrix(basis);
}

/**
 * Single shared offscreen WebGL studio renderer for crisp 3D connector thumbnails.
 * Uses only ONE WebGL context and snapshots directly to cached PNG data URLs,
 * supporting both instant parametric previews (<2ms) and exact Rust WASM binary STLs.
 */
export class ConnectorThumbnailer {
  private renderer: THREE.WebGLRenderer | null = null;
  private scene: THREE.Scene;
  private camera: THREE.PerspectiveCamera;
  private root: THREE.Group;
  private matMain: THREE.MeshStandardMaterial;
  private matBore: THREE.MeshStandardMaterial;
  private previewCache = new Map<string, string>();
  private stlThumbCache = new Map<string, { dataUrl: string; sizeMm: [number, number, number] }>();

  private readonly width = 320;
  private readonly height = 240;

  constructor() {
    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(0xf4f2ec);

    this.camera = new THREE.PerspectiveCamera(36, this.width / this.height, 0.5, 4000);

    const hemi = new THREE.HemisphereLight(0xfffdf9, 0x9aa3b2, 0.78);
    this.scene.add(hemi);

    const key = new THREE.DirectionalLight(0xffffff, 1.32);
    key.position.set(160, 210, 130);
    this.scene.add(key);

    const rim = new THREE.DirectionalLight(0xd9e8ff, 0.65);
    rim.position.set(-180, 90, -140);
    this.scene.add(rim);

    const bottomFill = new THREE.DirectionalLight(0xfff1e0, 0.35);
    bottomFill.position.set(0, -120, 80);
    this.scene.add(bottomFill);

    this.root = new THREE.Group();
    this.scene.add(this.root);

    this.matMain = new THREE.MeshStandardMaterial({
      color: 0xd46331,
      roughness: 0.48,
      metalness: 0.04,
      flatShading: false,
    });

    this.matBore = new THREE.MeshStandardMaterial({
      color: 0x6b2f14,
      roughness: 0.85,
      metalness: 0.0,
    });
  }

  private ensureRenderer(): THREE.WebGLRenderer | null {
    if (this.renderer) return this.renderer;
    try {
      const r = new THREE.WebGLRenderer({
        antialias: true,
        preserveDrawingBuffer: true,
        powerPreference: 'default',
      });
      r.setPixelRatio(1);
      r.setSize(this.width, this.height, false);
      r.toneMapping = THREE.ACESFilmicToneMapping;
      r.toneMappingExposure = 1.05;
      this.renderer = r;
      return r;
    } catch {
      return null;
    }
  }

  private clearRoot(): void {
    while (this.root.children.length > 0) {
      const child = this.root.children.pop()!;
      child.traverse((obj) => {
        if ((obj as THREE.Mesh).isMesh) {
          (obj as THREE.Mesh).geometry.dispose();
        }
      });
    }
  }

  private frameAndSnap(): string {
    const renderer = this.ensureRenderer();
    if (!renderer) return '';

    this.root.updateMatrixWorld(true);
    const box = new THREE.Box3().setFromObject(this.root);
    if (box.isEmpty()) return '';

    const center = box.getCenter(new THREE.Vector3());
    const size = box.getSize(new THREE.Vector3());
    const radius = Math.max(size.length() * 0.5, 10);
    const fovRad = (this.camera.fov * Math.PI) / 180;
    const dist = (radius / Math.sin(fovRad * 0.5)) * 1.12;

    this.camera.position.set(
      center.x + dist * 0.66,
      center.y + dist * 0.48,
      center.z + dist * 0.66,
    );
    this.camera.lookAt(center);
    this.camera.updateProjectionMatrix();

    renderer.render(this.scene, this.camera);
    return renderer.domElement.toDataURL('image/png');
  }

  /**
   * Instant parametric 3D thumbnail (<2ms) showing real branch angles, socket/plug style,
   * and round/square profile before full Rust WASM STLs are meshed.
   */
  renderPreviewThumbnail(conn: ConnectorSpec, params: FrameParams, cacheKey: string): string {
    const hit = this.previewCache.get(cacheKey);
    if (hit) return hit;

    this.clearRoot();

    const grp = new THREE.Group();
    const isSquare = params.tube_profile === 'square';
    const isMale = params.joint_style === 'male_plug';
    const outerR = isMale
      ? Math.max(params.pipe_od_mm * 0.5, 3)
      : params.pipe_od_mm * 0.5 + params.wall_thickness_mm;
    const pegR = Math.max((params.pipe_id_mm - params.fit_clearance_mm) * 0.5, 2);
    const boreR = Math.max(params.pipe_od_mm * 0.5 + params.fit_clearance_mm * 0.5, 2);

    const nodes =
      conn.bridge_nodes.length > 0 ? conn.bridge_nodes : [[0, 0, 0] as [number, number, number]];

    for (const n of nodes) {
      const coreGeo = new THREE.SphereGeometry(outerR * 1.12, 20, 14);
      const core = new THREE.Mesh(coreGeo, this.matMain);
      core.position.copy(toSceneVec(n));
      grp.add(core);
    }

    const upVec = new THREE.Vector3(0, 1, 0);
    for (const [ia, ib] of conn.bridge_segments) {
      if (ia < nodes.length && ib < nodes.length) {
        const a = toSceneVec(nodes[ia]);
        const b = toSceneVec(nodes[ib]);
        const dv = new THREE.Vector3().subVectors(b, a);
        const dlen = dv.length();
        if (dlen > 0.1) {
          const beamGeo = new THREE.CylinderGeometry(outerR * 0.94, outerR * 0.94, dlen, 16);
          const beam = new THREE.Mesh(beamGeo, this.matMain);
          beam.position.copy(a).addScaledVector(dv, 0.5);
          beam.quaternion.setFromUnitVectors(upVec, dv.normalize());
          grp.add(beam);
        }
      }
    }

    for (const br of conn.branches) {
      const bOrig = toSceneVec(br.origin_offset);
      const bDir = toSceneVec(br.dir).normalize();
      const quat = orientBeam(bDir, br.label_dir);

      if (isMale) {
        const collarLen = Math.max(br.stop_offset_mm, 3);
        const collarGeo = isSquare
          ? new THREE.BoxGeometry(outerR * 2, collarLen, outerR * 2)
          : new THREE.CylinderGeometry(outerR, outerR, collarLen, 20);
        const collar = new THREE.Mesh(collarGeo, this.matMain);
        collar.position.copy(bOrig).addScaledVector(bDir, collarLen * 0.5);
        collar.quaternion.copy(quat);
        grp.add(collar);

        const pegLen = Math.max(br.sleeve_tip_mm - br.stop_offset_mm, 6);
        const pegGeo = isSquare
          ? new THREE.BoxGeometry(pegR * 2, pegLen, pegR * 2)
          : new THREE.CylinderGeometry(pegR * 0.96, pegR, pegLen, 20);
        const peg = new THREE.Mesh(pegGeo, this.matMain);
        peg.position.copy(bOrig).addScaledVector(bDir, br.stop_offset_mm + pegLen * 0.5);
        peg.quaternion.copy(quat);
        grp.add(peg);
      } else {
        const len = Math.max(br.sleeve_tip_mm, 6);
        const sleeveGeo = isSquare
          ? new THREE.BoxGeometry(outerR * 2, len, outerR * 2)
          : new THREE.CylinderGeometry(outerR, outerR, len, 20);
        const sleeve = new THREE.Mesh(sleeveGeo, this.matMain);
        sleeve.position.copy(bOrig).addScaledVector(bDir, len * 0.5);
        sleeve.quaternion.copy(quat);
        grp.add(sleeve);

        // Dark socket opening cap at the tip so female sockets read unmistakably as hollow
        const boreGeo = isSquare
          ? new THREE.BoxGeometry(boreR * 1.92, 0.8, boreR * 1.92)
          : new THREE.CylinderGeometry(boreR * 0.96, boreR * 0.96, 0.8, 18);
        const bore = new THREE.Mesh(boreGeo, this.matBore);
        bore.position.copy(bOrig).addScaledVector(bDir, len + 0.1);
        bore.quaternion.copy(quat);
        grp.add(bore);
      }
    }

    // Orient upright along outward_normal (natural 3D-print orientation)
    const outDir = toSceneVec(conn.outward_normal);
    if (outDir.lengthSq() > 1e-6) {
      outDir.normalize();
      if (outDir.dot(upVec) < -0.999) {
        grp.quaternion.setFromAxisAngle(new THREE.Vector3(1, 0, 0), Math.PI);
      } else {
        grp.quaternion.setFromUnitVectors(outDir, upVec);
      }
    }

    this.root.add(grp);
    const dataUrl = this.frameAndSnap();
    this.clearRoot();

    if (dataUrl) {
      this.previewCache.set(cacheKey, dataUrl);
    }
    return dataUrl;
  }

  /**
   * Renders the exact watertight binary STL generated by Rust WASM with raking studio lighting.
   */
  renderStlThumbnail(
    stlBytes: Uint8Array,
    cacheKey: string,
  ): { dataUrl: string; sizeMm: [number, number, number] } {
    const hit = this.stlThumbCache.get(cacheKey);
    if (hit) return hit;

    this.clearRoot();

    const { geometry, sizeMm } = parseBinaryStlToGeometry(stlBytes);
    const mesh = new THREE.Mesh(geometry, this.matMain);
    const box = new THREE.Box3().setFromObject(mesh);
    const center = box.getCenter(new THREE.Vector3());
    mesh.position.set(-center.x, -box.min.y, -center.z);
    this.root.add(mesh);

    const dataUrl = this.frameAndSnap();
    this.clearRoot();

    const result = { dataUrl, sizeMm };
    if (dataUrl) {
      this.stlThumbCache.set(cacheKey, result);
    }
    return result;
  }

  getCachedStlThumbnail(
    cacheKey: string,
  ): { dataUrl: string; sizeMm: [number, number, number] } | undefined {
    return this.stlThumbCache.get(cacheKey);
  }

  clearCache(): void {
    this.previewCache.clear();
    this.stlThumbCache.clear();
  }

  dispose(): void {
    this.clearRoot();
    this.matMain.dispose();
    this.matBore.dispose();
    this.renderer?.dispose();
    this.renderer = null;
  }
}
