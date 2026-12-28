import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import type { FrameParams, PreparedGraph, SolvedFrame } from '../types';

export interface AssemblySelectionCallbacks {
  onSelectConnector: (connectorIdx: number) => void;
  onSelectEdge: (edgeIdx: number) => void;
  onRestoreVertex?: (rawVertexIdx: number) => void;
}

const COLOR_STRUT_OK = 0x3b6c9c;
const COLOR_STRUT_CLOSING = 0x0e8388; // Teal for Open-C drop-in closing struts
const COLOR_STRUT_WARN = 0xc9831e;
const COLOR_STRUT_ERR = 0xc63232;
const COLOR_STRUT_SELECTED = 0xd4551f;

const COLOR_HUB_OK = 0x343a44;
const COLOR_HUB_BRIDGE = 0x4f4678; // Distinct anodized slate-indigo for merged bridge hubs
const COLOR_HUB_WARN = 0xb57214;
const COLOR_HUB_ERR = 0xc22e2e;
const COLOR_HUB_SELECTED = 0xd4551f;

function toScene(v: [number, number, number]): THREE.Vector3 {
  return new THREE.Vector3(v[0], v[2], -v[1]);
}

export class AssemblyViewport {
  private container: HTMLElement;
  private renderer: THREE.WebGLRenderer;
  private scene: THREE.Scene;
  private camera: THREE.PerspectiveCamera;
  private controls: OrbitControls;
  private resizeObserver: ResizeObserver;
  private animId = 0;

  private rootGroup = new THREE.Group();
  private ghostGroup = new THREE.Group();
  private labelGroup = new THREE.Group();
  private stabilityGroup = new THREE.Group();
  private removedGroup = new THREE.Group();
  private gridHelper: THREE.GridHelper | null = null;

  private strutMeshes: THREE.Mesh[] = [];
  private connectorGroups: THREE.Group[] = [];
  private labelSprites: THREE.Sprite[] = [];
  private pickables: THREE.Object3D[] = [];
  private removedPickables: THREE.Object3D[] = [];

  private raycaster = new THREE.Raycaster();
  private pointer = new THREE.Vector2();
  private pointerDownPos = { x: 0, y: 0 };

  private callbacks: AssemblySelectionCallbacks;
  private currentFrame: SolvedFrame | null = null;
  private selectedConnectorIdx = 0;
  private selectedEdgeIdx: number | null = null;
  private assemblyStepFilter: number | null = null; // null = show full frame

  private showGhostMesh = true;
  private showLabels = true;
  private showXray = false;
  private showStability = false;
  private editMode = false;

  constructor(container: HTMLElement, callbacks: AssemblySelectionCallbacks) {
    this.container = container;
    this.callbacks = callbacks;

    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(0xf1efe9);

    const w = Math.max(container.clientWidth, 1);
    const h = Math.max(container.clientHeight, 1);
    this.camera = new THREE.PerspectiveCamera(42, w / h, 1, 50000);
    this.camera.position.set(1600, 1100, 1600);

    this.renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.setSize(w, h);
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.05;
    container.appendChild(this.renderer.domElement);

    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.08;
    this.controls.maxDistance = 25000;
    this.controls.autoRotate = true;
    this.controls.autoRotateSpeed = 0.85;

    const hemi = new THREE.HemisphereLight(0xffffff, 0xd8d3c8, 1.05);
    this.scene.add(hemi);

    const key = new THREE.DirectionalLight(0xfffdf8, 1.15);
    key.position.set(1400, 2200, 1200);
    this.scene.add(key);

    const rim = new THREE.DirectionalLight(0xdce8f8, 0.55);
    rim.position.set(-1400, 900, -1300);
    this.scene.add(rim);

    this.scene.add(this.ghostGroup);
    this.scene.add(this.stabilityGroup);
    this.scene.add(this.rootGroup);
    this.scene.add(this.removedGroup);
    this.scene.add(this.labelGroup);

    this.renderer.domElement.addEventListener('pointerdown', this.onPointerDown);
    this.renderer.domElement.addEventListener('pointerup', this.onPointerUp);

    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(container);

    this.animate();
  }

  setAutoRotate(enabled: boolean): void {
    this.controls.autoRotate = enabled;
  }

  private resize(): void {
    const w = Math.max(this.container.clientWidth, 1);
    const h = Math.max(this.container.clientHeight, 1);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(w, h);
  }

  private animate = (): void => {
    this.animId = requestAnimationFrame(this.animate);
    this.controls.update();
    this.renderer.render(this.scene, this.camera);
  };

  private onPointerDown = (e: PointerEvent): void => {
    this.controls.autoRotate = false;
    this.pointerDownPos = { x: e.clientX, y: e.clientY };
  };

  private onPointerUp = (e: PointerEvent): void => {
    const dx = e.clientX - this.pointerDownPos.x;
    const dy = e.clientY - this.pointerDownPos.y;
    if (dx * dx + dy * dy > 25) return;

    const rect = this.renderer.domElement.getBoundingClientRect();
    this.pointer.x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
    this.pointer.y = -((e.clientY - rect.top) / rect.height) * 2 + 1;

    this.raycaster.setFromCamera(this.pointer, this.camera);
    const targets = this.editMode
      ? [...this.pickables, ...this.removedPickables]
      : this.pickables;
    const hits = this.raycaster.intersectObjects(targets, false);
    if (hits.length === 0) return;

    const hitData = hits[0].object.userData;
    if (hitData.kind === 'removed_vertex') {
      this.callbacks.onRestoreVertex?.(hitData.vertexIndex as number);
    } else if (hitData.kind === 'connector') {
      this.setSelection(hitData.index as number, null);
      this.callbacks.onSelectConnector(hitData.index as number);
    } else if (hitData.kind === 'edge') {
      this.setSelection(this.selectedConnectorIdx, hitData.index as number);
      this.callbacks.onSelectEdge(hitData.index as number);
    }
  };

  setEditMode(enabled: boolean): void {
    this.editMode = enabled;
    this.removedGroup.visible = enabled;
    this.renderer.domElement.style.cursor = enabled ? 'crosshair' : 'grab';
  }

  setDisplayOptions(opts: {
    ghost?: boolean;
    labels?: boolean;
    xray?: boolean;
    stability?: boolean;
  }): void {
    if (opts.ghost !== undefined) {
      this.showGhostMesh = opts.ghost;
      this.ghostGroup.visible = this.showGhostMesh;
    }
    if (opts.labels !== undefined) {
      this.showLabels = opts.labels;
      this.labelGroup.visible = this.showLabels;
    }
    if (opts.stability !== undefined) {
      this.showStability = opts.stability;
      this.stabilityGroup.visible = this.showStability;
    }
    if (opts.xray !== undefined) {
      this.showXray = opts.xray;
      this.applyHighlightColors();
    }
  }

  setAssemblyStep(step: number | null): void {
    this.assemblyStepFilter = step;
    this.applyHighlightColors();
  }

  updateFrame(
    graph: PreparedGraph,
    frame: SolvedFrame,
    params: FrameParams,
    refitCamera: boolean,
  ): void {
    this.currentFrame = frame;
    this.clearSceneGroups();

    const isSquare = params.tube_profile === 'square';
    const isMale = params.joint_style === 'male_plug';
    const pipeR = params.pipe_od_mm * 0.5;
    const ribRelief = !isMale && params.crush_rib_count > 0 ? params.crush_rib_height_mm : 0;
    const sleeveR = isMale
      ? pipeR
      : (params.pipe_od_mm + params.fit_clearance_mm) * 0.5 + ribRelief + params.wall_thickness_mm;

    // 1. Calibrated ground drafting grid
    const maxDim = Math.max(...frame.summary.physical_size_mm, 500);
    const gridSpan = Math.ceil((maxDim * 1.9) / 200) * 200;
    const divisions = Math.min(40, Math.max(10, Math.round(gridSpan / 100)));
    this.gridHelper = new THREE.GridHelper(gridSpan, divisions, 0xcac6bc, 0xe0ddd5);
    this.gridHelper.position.y = -0.5;
    this.scene.add(this.gridHelper);

    // 2. Translucent ghost original surface (opening up faces touching removed hubs!)
    const excludedSet = new Set(params.excluded_vertices ?? []);
    if (graph.vertices.length > 0) {
      let bminX = Infinity, bminY = Infinity, bminZ = Infinity;
      let bmaxX = -Infinity, bmaxY = -Infinity, bmaxZ = -Infinity;
      for (const v of graph.vertices) {
        if (v[0] < bminX) bminX = v[0];
        if (v[1] < bminY) bminY = v[1];
        if (v[2] < bminZ) bminZ = v[2];
        if (v[0] > bmaxX) bmaxX = v[0];
        if (v[1] > bmaxY) bmaxY = v[1];
        if (v[2] > bmaxZ) bmaxZ = v[2];
      }
      const rawMax = Math.max(bmaxX - bminX, bmaxY - bminY, bmaxZ - bminZ, 1e-5);
      const scale = Math.max(params.target_size_mm, 20) / rawMax;
      const cx = (bminX + bmaxX) * 0.5;
      const cy = (bminY + bmaxY) * 0.5;

      if (graph.triangles.length > 0) {
        const activeTris = graph.triangles.filter(
          (tri) => !excludedSet.has(tri[0]) && !excludedSet.has(tri[1]) && !excludedSet.has(tri[2]),
        );
        if (activeTris.length > 0) {
          const posArr = new Float32Array(activeTris.length * 9);
          for (let i = 0; i < activeTris.length; i++) {
            const tri = activeTris[i];
            for (let k = 0; k < 3; k++) {
              const rv = graph.vertices[tri[k]];
              const sx = (rv[0] - cx) * scale;
              const sy = (rv[1] - cy) * scale;
              const sz = (rv[2] - bminZ) * scale;
              const pt = toScene([sx, sy, sz]);
              posArr[i * 9 + k * 3] = pt.x;
              posArr[i * 9 + k * 3 + 1] = pt.y;
              posArr[i * 9 + k * 3 + 2] = pt.z;
            }
          }
          const ghostGeo = new THREE.BufferGeometry();
          ghostGeo.setAttribute('position', new THREE.BufferAttribute(posArr, 3));
          ghostGeo.computeVertexNormals();
          const ghostMat = new THREE.MeshStandardMaterial({
            color: 0xffffff,
            roughness: 0.9,
            metalness: 0.0,
            transparent: true,
            opacity: 0.25,
            side: THREE.DoubleSide,
            depthWrite: false,
          });
          this.ghostGroup.add(new THREE.Mesh(ghostGeo, ghostMat));
        }
        this.ghostGroup.visible = this.showGhostMesh;
      }

      // Render clickable ghosted restore markers at removed vertex locations (visible in Edit Mode)
      if (excludedSet.size > 0) {
        const markerGeo = new THREE.SphereGeometry(Math.max(sleeveR * 1.45, maxDim * 0.018), 16, 12);
        const markerMat = new THREE.MeshBasicMaterial({
          color: 0xc22e2e,
          transparent: true,
          opacity: 0.34,
          wireframe: true,
        });
        for (const vi of excludedSet) {
          const rv = graph.vertices[vi];
          if (!rv) continue;
          const pt = toScene([(rv[0] - cx) * scale, (rv[1] - cy) * scale, (rv[2] - bminZ) * scale]);
          const orb = new THREE.Mesh(markerGeo, markerMat.clone());
          orb.position.copy(pt);
          orb.userData = { kind: 'removed_vertex', vertexIndex: vi };
          this.removedGroup.add(orb);
          this.removedPickables.push(orb);
        }
      }
      this.removedGroup.visible = this.editMode;
    }

    // 3. Build Ground Support Polygon & Center-of-Mass Plumb-Line Overlay
    this.buildStabilityOverlay(frame, maxDim);
    this.stabilityGroup.visible = this.showStability;

    const unitRound = new THREE.CylinderGeometry(1, 1, 1, 16, 1, false);
    const unitSquare = new THREE.BoxGeometry(2, 1, 2); // half-width 1 in X/Z -> matches cylinder radius 1!
    const unitStrutGeo = isSquare ? unitSquare : unitRound;
    const unitSphere = new THREE.SphereGeometry(1, 16, 12);
    const upVec = new THREE.Vector3(0, 1, 0);

    // Build an exact right-handed orientation whose local +Y matches `axisDir`
    // and local +X aligns with `faceHint` projected perpendicular to `axisDir`.
    const orientBeam = (axisDir: THREE.Vector3, faceHint?: [number, number, number]): THREE.Quaternion => {
      if (!isSquare || !faceHint) {
        return new THREE.Quaternion().setFromUnitVectors(upVec, axisDir);
      }
      const y = axisDir.clone().normalize();
      const hint = toScene(faceHint);
      const x = hint.sub(y.clone().multiplyScalar(hint.dot(y)));
      if (x.lengthSq() < 1e-6) {
        return new THREE.Quaternion().setFromUnitVectors(upVec, y);
      }
      x.normalize();
      const z = new THREE.Vector3().crossVectors(x, y).normalize();
      const m = new THREE.Matrix4().makeBasis(x, y, z);
      return new THREE.Quaternion().setFromRotationMatrix(m);
    };

    // 4. Render compensated cut tubes (struts)
    for (const edge of frame.edges) {
      const cA = frame.connectors[edge.from_connector_idx];
      const cB = frame.connectors[edge.to_connector_idx];
      const brA = cA.branches.find((b) => b.edge_index === edge.index);
      const brB = cB.branches.find((b) => b.edge_index === edge.index);

      const pA = toScene(cA.position).add(brA ? toScene(brA.origin_offset) : new THREE.Vector3());
      const pB = toScene(cB.position).add(brB ? toScene(brB.origin_offset) : new THREE.Vector3());

      const dir = new THREE.Vector3().subVectors(pB, pA);
      const totalLen = dir.length();
      if (totalLen < 1e-4) continue;
      const unitDir = dir.clone().divideScalar(totalLen);

      const startPt = pA.clone().addScaledVector(unitDir, edge.from_offset_mm);
      const endPt = pB.clone().addScaledVector(unitDir, -edge.to_offset_mm);
      const cutLen = Math.max(edge.cut_length_mm, 4.0);
      const midPt =
        edge.cut_length_mm > 2.0
          ? new THREE.Vector3().addVectors(startPt, endPt).multiplyScalar(0.5)
          : new THREE.Vector3().addVectors(pA, pB).multiplyScalar(0.5);

      const mat = new THREE.MeshStandardMaterial({
        color: COLOR_STRUT_OK,
        roughness: 0.42,
        metalness: 0.12,
      });
      const mesh = new THREE.Mesh(unitStrutGeo, mat);
      mesh.position.copy(midPt);
      mesh.quaternion.copy(orientBeam(unitDir, edge.edge_normal));
      mesh.scale.set(pipeR, Math.max(cutLen, 6), pipeR);
      mesh.userData = { kind: 'edge', index: edge.index };

      this.rootGroup.add(mesh);
      this.strutMeshes.push(mesh);
      this.pickables.push(mesh);
    }

    // 5. Render vertex connectors (including multi-node merged bridge hubs & male/female sleeves)
    const badgeScale = Math.max(maxDim * 0.045, sleeveR * 3.2);
    for (const conn of frame.connectors) {
      const grp = new THREE.Group();
      const pos = toScene(conn.position);
      grp.position.copy(pos);

      const hubMat = new THREE.MeshStandardMaterial({
        color: COLOR_HUB_OK,
        roughness: 0.52,
        metalness: 0.08,
      });

      const nodes = conn.bridge_nodes.length > 0 ? conn.bridge_nodes : [[0, 0, 0] as [number, number, number]];
      for (const n of nodes) {
        const core = new THREE.Mesh(unitSphere, hubMat);
        core.position.copy(toScene(n));
        core.scale.setScalar(sleeveR * 1.07);
        core.userData = { kind: 'connector', index: conn.index };
        grp.add(core);
        this.pickables.push(core);
      }

      // Render solid bridge beams connecting fused bridge nodes
      for (const [ia, ib] of conn.bridge_segments) {
        if (ia < nodes.length && ib < nodes.length) {
          const a = toScene(nodes[ia]);
          const b = toScene(nodes[ib]);
          const dv = new THREE.Vector3().subVectors(b, a);
          const dlen = dv.length();
          if (dlen > 0.1) {
            const beam = new THREE.Mesh(unitRound, hubMat);
            beam.position.copy(a).addScaledVector(dv, 0.5);
            beam.quaternion.setFromUnitVectors(upVec, dv.normalize());
            beam.scale.set(sleeveR * 0.95, dlen, sleeveR * 0.95);
            beam.userData = { kind: 'connector', index: conn.index };
            grp.add(beam);
            this.pickables.push(beam);
          }
        }
      }

      for (const br of conn.branches) {
        const bOrig = toScene(br.origin_offset);
        const bDir = toScene(br.dir).normalize();
        const shownLen = isMale ? br.stop_offset_mm : br.sleeve_tip_mm;
        const sleeve = new THREE.Mesh(unitStrutGeo, hubMat);
        sleeve.position.copy(bOrig).addScaledVector(bDir, shownLen * 0.5);
        sleeve.quaternion.copy(orientBeam(bDir, br.label_dir));
        sleeve.scale.set(sleeveR, Math.max(shownLen, 2.0), sleeveR);
        sleeve.userData = { kind: 'connector', index: conn.index };
        grp.add(sleeve);
        this.pickables.push(sleeve);
      }

      grp.userData = { kind: 'connector', index: conn.index, material: hubMat };
      this.rootGroup.add(grp);
      this.connectorGroups.push(grp);

      // Floating ID sprite
      const isBridge = conn.bridge_nodes.length > 1;
      const badgeLabel = params.template_mode
        ? `${conn.id}·${conn.template_id}`
        : isBridge
          ? `${conn.id}⚡`
          : conn.id;
      const sprite = this.createBadgeSprite(badgeLabel, false);
      const outDir = toScene(conn.outward_normal).normalize();
      sprite.position.copy(pos).addScaledVector(outDir, sleeveR * 2.4 + badgeScale * 0.35);
      sprite.scale.set(params.template_mode ? badgeScale * 1.25 : badgeScale, badgeScale * 0.54, 1);
      sprite.userData = { kind: 'connector', index: conn.index, id: badgeLabel };
      this.labelGroup.add(sprite);
      this.labelSprites.push(sprite);
    }

    this.labelGroup.visible = this.showLabels;
    this.selectedConnectorIdx = Math.min(this.selectedConnectorIdx, Math.max(0, frame.connectors.length - 1));
    this.applyHighlightColors();

    if (refitCamera) {
      this.fitCamera();
    }
  }

  private buildStabilityOverlay(frame: SolvedFrame, maxDim: number): void {
    const stab = frame.stability;
    const colorHex = stab.is_stable ? 0x237447 : 0xc22e2e;

    // 1. Ground support polygon on Y = 1.5 mm
    if (stab.support_polygon_xy.length >= 3) {
      const shape = new THREE.Shape();
      stab.support_polygon_xy.forEach(([x, y], idx) => {
        // Shape sits in XY then rotates -90 deg on X -> (x, y) maps to (x, 0, -y) matching toScene!
        if (idx === 0) shape.moveTo(x, y);
        else shape.lineTo(x, y);
      });
      shape.closePath();

      const fillGeo = new THREE.ShapeGeometry(shape);
      fillGeo.rotateX(-Math.PI / 2);
      const fillMat = new THREE.MeshBasicMaterial({
        color: colorHex,
        transparent: true,
        opacity: 0.16,
        side: THREE.DoubleSide,
        depthWrite: false,
      });
      const fillMesh = new THREE.Mesh(fillGeo, fillMat);
      fillMesh.position.y = 1.5;
      this.stabilityGroup.add(fillMesh);

      const ringPts = stab.support_polygon_xy.map(([x, y]) => new THREE.Vector3(x, 2.5, -y));
      ringPts.push(ringPts[0].clone());
      const outlineGeo = new THREE.BufferGeometry().setFromPoints(ringPts);
      const outlineMat = new THREE.LineBasicMaterial({ color: colorHex });
      this.stabilityGroup.add(new THREE.Line(outlineGeo, outlineMat));
    }

    // 2. Center of Mass 3D orb + vertical plumb line + ground projection ring
    const comPt = toScene(stab.center_of_mass_mm);
    const groundPt = new THREE.Vector3(comPt.x, 3.0, comPt.z);
    const orbR = Math.max(maxDim * 0.022, 16);

    const orb = new THREE.Mesh(
      new THREE.SphereGeometry(orbR, 20, 16),
      new THREE.MeshStandardMaterial({ color: colorHex, roughness: 0.3, metalness: 0.1 }),
    );
    orb.position.copy(comPt);
    this.stabilityGroup.add(orb);

    const plumbGeo = new THREE.BufferGeometry().setFromPoints([comPt, groundPt]);
    const plumbMat = new THREE.LineDashedMaterial({
      color: colorHex,
      dashSize: orbR * 0.9,
      gapSize: orbR * 0.5,
    });
    const plumb = new THREE.Line(plumbGeo, plumbMat);
    plumb.computeLineDistances();
    this.stabilityGroup.add(plumb);

    const targetRing = new THREE.Mesh(
      new THREE.RingGeometry(orbR * 0.75, orbR * 1.35, 32),
      new THREE.MeshBasicMaterial({ color: colorHex, side: THREE.DoubleSide }),
    );
    targetRing.rotation.x = -Math.PI / 2;
    targetRing.position.copy(groundPt);
    this.stabilityGroup.add(targetRing);
  }

  setSelection(connectorIdx: number, edgeIdx: number | null): void {
    this.selectedConnectorIdx = connectorIdx;
    this.selectedEdgeIdx = edgeIdx;
    this.applyHighlightColors();
  }

  fitCamera(): void {
    const box = new THREE.Box3().setFromObject(this.rootGroup);
    if (box.isEmpty()) return;
    const center = box.getCenter(new THREE.Vector3());
    const size = box.getSize(new THREE.Vector3());
    const radius = Math.max(size.length() * 0.5, 100);

    const fovRad = (this.camera.fov * Math.PI) / 180;
    const dist = (radius / Math.sin(fovRad * 0.5)) * 1.12;
    this.controls.target.copy(center);
    this.camera.position.set(
      center.x + dist * 0.68,
      center.y + dist * 0.44,
      center.z + dist * 0.68,
    );
    this.camera.near = Math.max(0.5, dist * 0.002);
    this.camera.far = dist * 20;
    this.camera.updateProjectionMatrix();
    this.controls.update();
  }

  private applyHighlightColors(): void {
    if (!this.currentFrame) return;

    const stepMax = this.assemblyStepFilter;
    const activeConnsInStep = new Set<number>();
    let currentStepEdgeIdx: number | null = null;
    if (stepMax !== null) {
      for (const s of this.currentFrame.assembly_steps) {
        if (s.step <= stepMax) {
          const e = this.currentFrame.edges[s.edge_index];
          if (e) {
            activeConnsInStep.add(e.from_connector_idx);
            activeConnsInStep.add(e.to_connector_idx);
          }
          if (s.step === stepMax) {
            currentStepEdgeIdx = s.edge_index;
          }
        }
      }
    }

    const selectedEdge =
      this.selectedEdgeIdx !== null ? this.currentFrame.edges[this.selectedEdgeIdx] : null;

    this.strutMeshes.forEach((mesh, idx) => {
      const edge = this.currentFrame!.edges[idx];
      const mat = mesh.material as THREE.MeshStandardMaterial;

      if (stepMax !== null) {
        const isCurrent = idx === currentStepEdgeIdx;
        const isBuilt = edge.assembly_step <= stepMax;
        if (isCurrent) {
          mat.color.setHex(COLOR_STRUT_SELECTED);
          mat.transparent = false;
          mat.opacity = 1.0;
          mat.depthWrite = true;
        } else if (isBuilt) {
          mat.color.setHex(edge.uses_closing_socket ? COLOR_STRUT_CLOSING : COLOR_STRUT_OK);
          mat.transparent = false;
          mat.opacity = 1.0;
          mat.depthWrite = true;
        } else {
          mat.color.setHex(0xb8b4ab);
          mat.transparent = true;
          mat.opacity = 0.14;
          mat.depthWrite = false;
        }
        return;
      }

      if (this.selectedEdgeIdx === idx) {
        mat.color.setHex(COLOR_STRUT_SELECTED);
      } else if (edge.status === 'error') {
        mat.color.setHex(COLOR_STRUT_ERR);
      } else if (edge.status === 'warn') {
        mat.color.setHex(COLOR_STRUT_WARN);
      } else if (edge.uses_closing_socket) {
        mat.color.setHex(COLOR_STRUT_CLOSING);
      } else {
        mat.color.setHex(COLOR_STRUT_OK);
      }
      mat.opacity = 1.0;
      mat.transparent = false;
      mat.depthWrite = true;
    });

    this.connectorGroups.forEach((grp, idx) => {
      const conn = this.currentFrame!.connectors[idx];
      const mat = grp.userData.material as THREE.MeshStandardMaterial;
      const isSelected =
        idx === this.selectedConnectorIdx ||
        (selectedEdge !== null &&
          (selectedEdge.from_connector_idx === idx || selectedEdge.to_connector_idx === idx));

      if (stepMax !== null && !activeConnsInStep.has(idx)) {
        mat.color.setHex(0xb8b4ab);
        mat.transparent = true;
        mat.opacity = 0.12;
        mat.depthWrite = false;
        if (this.labelSprites[idx]) this.labelSprites[idx].visible = false;
        return;
      }

      if (this.labelSprites[idx]) this.labelSprites[idx].visible = true;

      if (isSelected) {
        mat.color.setHex(COLOR_HUB_SELECTED);
      } else if (conn.status === 'error') {
        mat.color.setHex(COLOR_HUB_ERR);
      } else if (conn.status === 'warn') {
        mat.color.setHex(COLOR_HUB_WARN);
      } else if (conn.bridge_nodes.length > 1) {
        mat.color.setHex(COLOR_HUB_BRIDGE);
      } else {
        mat.color.setHex(COLOR_HUB_OK);
      }

      mat.transparent = this.showXray;
      mat.opacity = this.showXray ? 0.45 : 1.0;
      mat.depthWrite = !this.showXray;

      const sprite = this.labelSprites[idx];
      if (sprite) {
        const wasActive = Boolean(sprite.userData.active);
        if (wasActive !== isSelected) {
          sprite.userData.active = isSelected;
          const oldMat = sprite.material as THREE.SpriteMaterial;
          oldMat.map?.dispose();
          oldMat.map = this.makeBadgeTexture((sprite.userData.id as string) || conn.id, isSelected);
          oldMat.needsUpdate = true;
        }
      }
    });
  }

  private createBadgeSprite(text: string, active: boolean): THREE.Sprite {
    const mat = new THREE.SpriteMaterial({
      map: this.makeBadgeTexture(text, active),
      transparent: true,
      depthTest: false,
    });
    const sprite = new THREE.Sprite(mat);
    sprite.renderOrder = 20;
    return sprite;
  }

  private makeBadgeTexture(text: string, active: boolean): THREE.CanvasTexture {
    const canvas = document.createElement('canvas');
    canvas.width = 160;
    canvas.height = 86;
    const ctx = canvas.getContext('2d')!;
    ctx.clearRect(0, 0, canvas.width, canvas.height);

    ctx.fillStyle = active ? '#d4551f' : 'rgba(25, 27, 31, 0.86)';
    ctx.beginPath();
    ctx.roundRect(10, 10, 140, 66, 16);
    ctx.fill();

    ctx.strokeStyle = active ? '#ffffff' : 'rgba(255, 255, 255, 0.45)';
    ctx.lineWidth = 4;
    ctx.stroke();

    ctx.fillStyle = '#ffffff';
    ctx.font = '600 34px "IBM Plex Mono", monospace';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(text, 80, 44);

    const tex = new THREE.CanvasTexture(canvas);
    tex.colorSpace = THREE.SRGBColorSpace;
    return tex;
  }

  private clearSceneGroups(): void {
    const disposeGroup = (group: THREE.Group) => {
      while (group.children.length > 0) {
        const obj = group.children.pop()!;
        obj.traverse((child) => {
          if (child instanceof THREE.Mesh || child instanceof THREE.Line) {
            child.geometry.dispose();
            if (Array.isArray(child.material)) {
              child.material.forEach((m) => m.dispose());
            } else {
              child.material.dispose();
            }
          } else if (child instanceof THREE.Sprite) {
            child.material.map?.dispose();
            child.material.dispose();
          }
        });
      }
    };

    disposeGroup(this.rootGroup);
    disposeGroup(this.ghostGroup);
    disposeGroup(this.labelGroup);
    disposeGroup(this.stabilityGroup);
    disposeGroup(this.removedGroup);

    if (this.gridHelper) {
      this.scene.remove(this.gridHelper);
      this.gridHelper.dispose();
      this.gridHelper = null;
    }

    this.strutMeshes = [];
    this.connectorGroups = [];
    this.labelSprites = [];
    this.pickables = [];
    this.removedPickables = [];
  }

  dispose(): void {
    cancelAnimationFrame(this.animId);
    this.resizeObserver.disconnect();
    this.renderer.domElement.removeEventListener('pointerdown', this.onPointerDown);
    this.renderer.domElement.removeEventListener('pointerup', this.onPointerUp);
    this.clearSceneGroups();
    this.renderer.dispose();
  }
}
